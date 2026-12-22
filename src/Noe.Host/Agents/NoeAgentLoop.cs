using System.Collections.Concurrent;
using System.Text;

namespace Noe.Host.Agents;

/// <summary>Receives a run's live output. Implementations must not throw for viewer-side failures.</summary>
public interface INoeAgentObserver
{
    /// <summary>The run can be steered and stopped from now on. The first text can still take a while.</summary>
    ValueTask OnStartedAsync(CancellationToken ct) => ValueTask.CompletedTask;
    ValueTask OnTextDeltaAsync(string text, CancellationToken ct) => ValueTask.CompletedTask;
    ValueTask OnThinkingAsync(CancellationToken ct) => ValueTask.CompletedTask;
    /// <param name="command">The shell command this call runs, if it is one.</param>
    ValueTask OnToolStartedAsync(string tool, string? command, CancellationToken ct) => ValueTask.CompletedTask;
    /// <param name="note">One line about the outcome, if the tool has one.</param>
    ValueTask OnToolCompletedAsync(string tool, bool succeeded, string? note, CancellationToken ct) => ValueTask.CompletedTask;

    /// <summary>
    /// Output after the first <paramref name="length"/> characters of this turn's answer was never journaled and will
    /// be produced again. Viewers must drop it.
    /// </summary>
    ValueTask OnRewindAsync(int length, CancellationToken ct) => ValueTask.CompletedTask;

    /// <summary>A model call failed for a reason that usually passes. The run continues after <paramref name="delay"/>.</summary>
    ValueTask OnRetryingAsync(TimeSpan delay, CancellationToken ct) => ValueTask.CompletedTask;

    /// <summary>
    /// A message reached the turn after its last model call. True when it starts a turn of its own now. Otherwise the next
    /// turn reads it in the history.
    /// </summary>
    ValueTask<bool> OnUnreadAsync(string? message, bool stopped, CancellationToken ct) => new(false);

    /// <summary>One model call's final usage. Input includes cache reads and writes.</summary>
    ValueTask OnUsageAsync(string model, NoeAgentUsage usage, CancellationToken ct) => ValueTask.CompletedTask;
}

public sealed class NullAgentObserver : INoeAgentObserver
{
    public static readonly NullAgentObserver Instance = new();
}

/// <summary><paramref name="Input"/> is the uncached part only.</summary>
public readonly record struct NoeAgentUsage(long Input, long Output, long CacheRead, long CacheWrite, decimal CostUsd)
{
    /// <summary>Providers report input with the cached tokens included.</summary>
    public static NoeAgentUsage Of(NoeModelEvent.Usage u) =>
        new(Math.Max(0, u.InputTokens - u.CacheReadTokens - u.CacheWriteTokens), u.OutputTokens, u.CacheReadTokens, u.CacheWriteTokens, u.CostUsd);

    public static NoeAgentUsage operator +(NoeAgentUsage a, NoeAgentUsage b) =>
        new(a.Input + b.Input, a.Output + b.Output, a.CacheRead + b.CacheRead, a.CacheWrite + b.CacheWrite, a.CostUsd + b.CostUsd);

    public long TotalInput => Input + CacheRead + CacheWrite;
}

/// <summary><see cref="Suspended"/>: the host is stopping. The same run ID continues from the journal.</summary>
public enum NoeRunStatus { Completed, Cancelled, Failed, BudgetExceeded, Suspended }

public sealed record NoeRunOutcome(NoeRunStatus Status, string Output, NoeAgentUsage Usage, int ModelCalls,
    NoeModelErrorKind? Error = null, string? ErrorMessage = null, NoeModelException? Failure = null);

/// <summary>
/// Spending caps are optional. A turn that makes progress may take as many steps as it needs. Progress is a change it
/// has not made before in this turn, or a message from the user. <paramref name="MaxStepsWithoutProgress"/> stops a
/// runaway that only looks around, and <paramref name="MaxSteps"/> one that keeps changing things without an end.
/// </summary>
public sealed record NoeRunLimits(long? MaxOutputTokens = null, decimal? MaxCostUsd = null,
    int? MaxOutputTokensPerCall = null, int MaxStepsWithoutProgress = 200, int MaxSteps = 2_000)
{
    /// <summary>The limit this turn has reached, in words for the user, or null.</summary>
    internal string? Reached(NoeAgentUsage usage, int steps, int idleSteps) =>
        MaxOutputTokens is { } tokens && usage.Output > tokens ? $"its limit of {tokens:N0} output tokens"
        : MaxCostUsd is { } cost && usage.CostUsd > cost ? $"its cost limit of ${cost:0.##}"
        : steps >= MaxSteps ? $"the limit of {MaxSteps:N0} steps in one turn"
        : idleSteps >= MaxStepsWithoutProgress ? $"the limit of {MaxStepsWithoutProgress:N0} steps in a row without a new change"
        : null;
}

/// <summary>Everything one run needs. The engine builds it; tests can build it directly.</summary>
public sealed record NoeRunContext(
    NoeAgentSession Session,
    NoeModelEndpoint Endpoint,
    NoeModelCredential Credential,
    string SystemPrompt,
    NoeToolAuthority Authority,
    INoeAgentObserver Observer,
    NoeRunLimits Limits,
    ConcurrentQueue<NoeSteering>? Steering = null,
    string? PinnedMemory = null,
    string? ReasoningEffort = null,
    Action? AdoptReadyCompaction = null,
    IReadOnlyList<NoeTeamModelProvider>? AccountPool = null,
    Contracts.Ui.TeamLoadBalanceStrategy LoadBalanceStrategy = Contracts.Ui.TeamLoadBalanceStrategy.QuotaAware,
    bool Resumed = false,
    CancellationToken Suspend = default);

/// <summary>
/// The native agent loop: one stateless model call per step over the persisted history, tool calls executed
/// in order, steering folded in between steps. Every message is journaled before the next step starts.
/// </summary>
public sealed class NoeAgentLoop(INoeModelClient model, NoeAgentTools tools, NoeAgentSessionStore store,
    NoeAgentCompactor compactor, Providers.NoeAccountLoadBalancer? loadBalancer = null, ILogger<NoeAgentLoop>? logger = null)
{
    internal const string UnknownOutcome = "Noe restarted while this tool was running. It may or may not have finished. " +
        "Check the current state before you repeat it.";

    /// <summary>
    /// Pauses before a failed model call is repeated. Nothing of it was journaled at that point, so repeating is safe.
    /// The first pause also outlasts the moment in which a host restart has already stopped a provider CLI but not this
    /// process.
    /// </summary>
    internal IReadOnlyList<TimeSpan> RetryDelays { get; init; } =
        [TimeSpan.FromSeconds(3), TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(1)];

    /// <summary>A provider that asks for a longer pause than this fails the turn instead.</summary>
    private static readonly TimeSpan MaxRetryAfter = TimeSpan.FromMinutes(5);

    private bool CanRetry(NoeModelException e, int failures) => e.Kind switch
    {
        _ when e.RetryAfter > MaxRetryAfter => false,
        NoeModelErrorKind.Transient or NoeModelErrorKind.RateLimited => failures < RetryDelays.Count,
        // Unclassified, for example a CLI that tried its own tools. One more sample is usually enough.
        NoeModelErrorKind.Other => failures < Math.Min(1, RetryDelays.Count),
        _ => false,
    };

    /// <summary>
    /// Small models may poll one call forever although the earlier results are still in the conversation. Only a call that
    /// was refused before counts against the turn. A long turn may look at two old results in a row and still have work.
    /// </summary>
    private sealed class RepeatGuard
    {
        private const int MaxSameResults = 2;
        private const int MaxIgnored = 1;
        private readonly Dictionary<(string Name, string Arguments), (string Result, int Count, int Compactions)> _seen = [];
        private int _ignored;

        public bool Exhausted => _ignored > MaxIgnored;

        /// <summary>The first time this turn makes exactly this call.</summary>
        public bool IsNew(NoeContentPart.ToolCall call) => !_seen.ContainsKey((call.Name, call.ArgumentsJson));

        public NoeToolResult Check(NoeContentPart.ToolCall call, NoeToolResult result, int compactions)
        {
            var key = (call.Name, call.ArgumentsJson);
            var same = _seen.TryGetValue(key, out var seen) && seen.Result == result.Content && seen.Compactions == compactions
                ? seen.Count + 1 : 1;
            _seen[key] = (result.Content, same, compactions);
            if (same <= MaxSameResults)
            {
                _ignored = 0;
                return result;
            }
            if (same > MaxSameResults + 1) _ignored++;
            if (Exhausted)
                return result with
                {
                    Content = "You keep making calls whose results you have, so this turn ends now. Write your last message without tools: " +
                        "what is done, what is still open, and that a message such as “continue” goes on from here.\n\n" + result.Content
                };
            return result with
            {
                Content = "This is the same result as before. Do not make this call again in this turn. Use the result, go on with other work or reply. " +
                    "If you wait for another bot or worker, finish the turn: its answer starts a new one.\n\n" + result.Content
            };
        }
    }

    public async Task<NoeRunOutcome> RunAsync(NoeRunContext run, IReadOnlyList<NoeChatMessage> input, CancellationToken ct)
    {
        var session = run.Session;
        if (input.Count > 0) store.Append(session, input);
        var specs = NoeAgentTools.ForAuthority(run.Authority);
        var total = default(NoeAgentUsage);
        var calls = 0;
        var progress = new Progress();
        var compactAgainAt = 0;
        var overflowRetried = false;
        var emptyRetried = false;
        var repeats = new RepeatGuard();
        var lastText = new StringBuilder();
        try
        {
            if (run.Resumed)
            {
                await run.Observer.OnRewindAsync(session.RunTextLength, ct);
                await RunCallsAsync(run, OpenCalls(session), ct, repeats, progress);
            }
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                run.Suspend.ThrowIfCancellationRequested();
                if (DrainSteering(run, session)) progress.Mark(calls);
                run.AdoptReadyCompaction?.Invoke();
                // Do not wait for the provider to refuse a full window in the middle of a long turn.
                if (calls > 0 && session.Messages.Count >= compactAgainAt && compactor.ShouldCompact(session, run.Endpoint.ModelId))
                {
                    compactAgainAt = session.Messages.Count + 20;
                    total += await CompactEarlyAsync(run, ct);
                    if (session.LastInputTokens is null) compactAgainAt = 0;
                }

                // A CLI model that keeps repeating a step answers from what it has. Without tools it can do nothing else.
                var answerOnly = repeats.Exhausted;
                var step = await StepWithRetryAsync(run, answerOnly ? [] : specs, ct);
                calls++;
                total += step.Usage;
                if (step.Overflow)
                {
                    if (overflowRetried)
                        return new(NoeRunStatus.Failed, "", total, calls, NoeModelErrorKind.ContextOverflow,
                            "The conversation is too long for this model even after compaction.");
                    overflowRetried = true;
                    var generation = session.Compactions;
                    run.AdoptReadyCompaction?.Invoke();
                    if (session.Compactions == generation)
                        total += await compactor.CompactAsync(run, ct);
                    if (session.Compactions == generation)
                        return new(NoeRunStatus.Failed, lastText.ToString(), total, calls, NoeModelErrorKind.ContextOverflow,
                            "The latest turn exceeds this model’s context window.");
                    continue;
                }
                // A long turn can fill the window many times. Only an overflow right after a compaction is final.
                overflowRetried = false;

                NoeChatMessage? answer = null;
                if (step.Text.Length > 0 || step.Calls.Count > 0)
                {
                    lastText.Clear().Append(step.Text);
                    answer = Assistant(step.Text, step.Calls);
                }

                var reached = run.Limits.Reached(total, calls, calls - progress.LastStep);
                if (step.Calls.Count == 0 && run.Steering is not { IsEmpty: false })
                {
                    // A model sometimes ends a call without saying anything. Ask once more before finishing.
                    if (answer is null && !emptyRetried)
                    {
                        emptyRetried = true;
                        continue;
                    }
                    var output = lastText.ToString();
                    store.MarkCompleted(session, output, answer, step.Usage.TotalInput);
                    return new(NoeRunStatus.Completed, output, total, calls);
                }

                if (answer is not null) store.Append(session, answer);
                store.RecordRun(session, session.LastRunId ?? "", step.Usage.TotalInput);
                if (reached is not null)
                {
                    CloseCalls(session, step.Calls, "Not run: the turn reached a limit.");
                    return new(NoeRunStatus.BudgetExceeded, lastText.ToString(), total, calls, ErrorMessage:
                        string.Create(System.Globalization.CultureInfo.InvariantCulture, $"This turn stopped because it reached {reached}. ") +
                        string.Create(System.Globalization.CultureInfo.InvariantCulture, $"It used {calls:N0} steps, {total.TotalInput:N0} input tokens ({total.CacheRead:N0} cached) and {total.Output:N0} output tokens. ") +
                        "Its work so far is kept. Send a message such as “continue” to go on from here.");
                }

                await RunCallsAsync(run, step.Calls.Select(c => new NoeContentPart.ToolCall(c.Id, c.Name, c.ArgumentsJson)), ct, repeats, progress);
                if (progress.Changed) progress.Mark(calls);
                // The user steered this turn meanwhile, so it goes on with its tools.
                if (answerOnly && step.Calls.Count == 0) repeats = new();
                // Not every HTTP provider accepts a history with tool calls when no tool is offered.
                if (repeats.Exhausted && (answerOnly || Servers.ServerCredentials.CliOf(run.Endpoint) is null))
                {
                    const string output = "I ended this turn because the same step kept giving the same result.";
                    await run.Observer.OnTextDeltaAsync(output, ct);
                    store.MarkCompleted(session, output, Assistant(output, []), step.Usage.TotalInput);
                    return new(NoeRunStatus.Completed, output, total, calls);
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            CloseOpenCalls(session, "Cancelled before this tool finished.");
            return new(NoeRunStatus.Cancelled, lastText.ToString(), total, calls);
        }
        catch (OperationCanceledException) when (run.Suspend.IsCancellationRequested)
        {
            // Leave the journal as it is. The next process runs the open calls and asks the model again.
            return new(NoeRunStatus.Suspended, lastText.ToString(), total, calls);
        }
        catch (NoeModelException e)
        {
            CloseOpenCalls(session, "The model turn failed.");
            return new(NoeRunStatus.Failed, lastText.ToString(), total, calls, e.Kind, e.Message, e);
        }
    }

    /// <summary>The step of a run that last got somewhere.</summary>
    private sealed class Progress
    {
        public bool Changed { get; set; }
        public int LastStep { get; private set; }
        public void Mark(int step) => (LastStep, Changed) = (step, false);
    }

    /// <summary>A failed summary only means that the turn goes on with its full history.</summary>
    private async Task<NoeAgentUsage> CompactEarlyAsync(NoeRunContext run, CancellationToken ct)
    {
        using var live = CancellationTokenSource.CreateLinkedTokenSource(ct, run.Suspend);
        try { return await compactor.CompactAsync(run, live.Token); }
        catch (NoeModelException) { return default; }
    }

    private bool DrainSteering(NoeRunContext run, NoeAgentSession session)
    {
        if (run.Steering is null) return false;
        var steer = new List<NoeSteering>();
        while (run.Steering.TryDequeue(out var item))
            if (!string.IsNullOrWhiteSpace(item.Text)) steer.Add(item);
        // Consecutive user messages are legal in the stored history; clients merge them when the wire requires it.
        if (steer.Count > 0) store.AppendSteering(session, steer);
        return steer.Count > 0;
    }

    /// <summary>
    /// Run calls in order and journal each result before the next one starts. A suspension cuts off a call that can be
    /// repeated, lets one with side effects finish, and leaves the rest for the resumed run.
    /// </summary>
    private async Task RunCallsAsync(NoeRunContext run, IEnumerable<NoeContentPart.ToolCall> calls, CancellationToken ct, RepeatGuard repeats,
        Progress progress)
    {
        using var live = CancellationTokenSource.CreateLinkedTokenSource(ct, run.Suspend);
        foreach (var call in calls)
        {
            ct.ThrowIfCancellationRequested();
            run.Suspend.ThrowIfCancellationRequested();
            NoeToolResult result;
            string? command = null;
            if (run.Session.StartedCalls.Contains(call.Id)) result = new(UnknownOutcome, true);
            else
            {
                var repeatable = tools.IsRepeatable(run.Authority, call.Name, call.ArgumentsJson);
                if (!repeatable) store.MarkCallStarted(run.Session, call.Id);
                command = await tools.CommandAsync(run.Authority, call.Name, call.ArgumentsJson, ct);
                await run.Observer.OnToolStartedAsync(call.Name, command, ct);
                result = await tools.ExecuteAsync(run.Authority, call.Name, call.ArgumentsJson, repeatable ? live.Token : ct, call.Id);
                progress.Changed |= (!repeatable || command is not null) && !result.IsError && repeats.IsNew(call);
                result = repeats.Check(call, result, run.Session.Compactions);
            }
            store.Append(run.Session, new NoeChatMessage(NoeChatRole.Tool,
                [new NoeContentPart.ToolResult(call.Id, result.Content, result.IsError)]));
            await run.Observer.OnToolCompletedAsync(call.Name, !result.IsError, result.Note, ct);
        }
    }

    /// <summary>Only the newest assistant message can have open calls during a live run.</summary>
    private static NoeContentPart.ToolCall[] OpenCalls(NoeAgentSession session)
    {
        var messages = session.Messages;
        var last = messages.FindLastIndex(m => m.Role == NoeChatRole.Assistant);
        if (last < 0) return [];
        var answered = messages.Skip(last + 1).SelectMany(m => m.Parts.OfType<NoeContentPart.ToolResult>())
            .Select(r => r.CallId).ToHashSet(StringComparer.Ordinal);
        return messages[last].Parts.OfType<NoeContentPart.ToolCall>().Where(c => !answered.Contains(c.Id)).ToArray();
    }

    private void CloseOpenCalls(NoeAgentSession session, string reason)
    {
        var open = OpenCalls(session)
            .Select(c => new NoeChatMessage(NoeChatRole.Tool, [new NoeContentPart.ToolResult(c.Id, reason, true)])).ToArray();
        if (open.Length > 0) store.Append(session, open);
    }

    private sealed record Step(string Text, List<NoeModelEvent.ToolCall> Calls, NoeAgentUsage Usage, bool Overflow);

    /// <summary>Nothing of a failed step is journaled, so the same request can be sent again.</summary>
    private async Task<Step> StepWithRetryAsync(NoeRunContext run, IReadOnlyList<NoeToolSpec> specs, CancellationToken ct)
    {
        using var live = CancellationTokenSource.CreateLinkedTokenSource(ct, run.Suspend);
        for (var failures = 0; ; failures++)
        {
            var text = new StringBuilder();
            try { return await StepAsync(run, specs, text, live.Token); }
            // A client may report the closed stream instead of the cancellation.
            catch (Exception e) when (live.IsCancellationRequested && e is (OperationCanceledException or NoeModelException))
            {
                // Keep what the viewer already saw so the next turn's history matches the transcript.
                if (ct.IsCancellationRequested && text.Length > 0)
                    store.Append(run.Session, NoeChatMessage.AssistantText(text + "\n\n[interrupted]"));
                throw new OperationCanceledException(live.Token);
            }
            catch (NoeModelException e)
            {
                if (!CanRetry(e, failures))
                {
                    if (text.Length > 0) store.Append(run.Session, NoeChatMessage.AssistantText(text + "\n\n[response interrupted]"));
                    throw;
                }
                // Spread the retries of turns that failed together.
                var delay = RetryDelays[failures] * (1 + Random.Shared.NextDouble() * 0.2);
                if (e.RetryAfter > delay) delay = e.RetryAfter.Value;
                if (text.Length > 0) await run.Observer.OnRewindAsync(run.Session.RunTextLength, live.Token);
                await run.Observer.OnRetryingAsync(delay, live.Token);
                await Task.Delay(delay, live.Token);
            }
        }
    }

    private async Task<Step> StepAsync(NoeRunContext run, IReadOnlyList<NoeToolSpec> specs, StringBuilder text, CancellationToken ct)
    {
        var systemPrompt = compactor.SystemPrompt(run);
        var messages = run.Session.Messages.ToArray();
        var pool = run.AccountPool;
        if (loadBalancer is null || pool is not { Count: > 0 })
            return await ExecuteStepOnceAsync(run, run.Endpoint, run.Credential, systemPrompt, messages, specs, text, failFastOnRateLimit: false, ct);

        var tried = new HashSet<string>(StringComparer.Ordinal);
        while (true)
        {
            using var lease = loadBalancer.Acquire(run.Session.Workspace, pool, run.LoadBalanceStrategy, run.Session.SessionId, tried);
            if (lease is null)
                throw new NoeModelException(NoeModelErrorKind.ModelUnavailable, "No provider account is available for this model.");

            var chosen = lease.Provider;
            tried.Add(chosen.EffectiveSubscriptionId);
            var hasFallback = tried.Count < pool.Count;
            var endpoint = chosen.Endpoint(run.Endpoint.ModelId);
            try
            {
                var step = await ExecuteStepOnceAsync(run, endpoint, chosen.Credential, systemPrompt, messages, specs,
                    text, failFastOnRateLimit: hasFallback, ct);
                loadBalancer.RecordSuccess(run.Session.Workspace, chosen, run.Session.SessionId);
                return step;
            }
            catch (NoeModelException e)
            {
                loadBalancer.RecordFailure(run.Session.Workspace, chosen, e);
                if (hasFallback && e.Data["noe_produced"] is not true &&
                    Providers.NoeAccountLoadBalancer.IsFailoverEligible(e.Kind))
                    continue;
                throw;
            }
        }
    }

    private async Task<Step> ExecuteStepOnceAsync(NoeRunContext run, NoeModelEndpoint endpoint, NoeModelCredential credential,
        string systemPrompt, NoeChatMessage[] messages, IReadOnlyList<NoeToolSpec> specs, StringBuilder text,
        bool failFastOnRateLimit, CancellationToken ct)
    {
        var request = new NoeModelRequest(endpoint, credential, systemPrompt, messages, specs,
            run.Limits.MaxOutputTokensPerCall,
            CacheKey: $"{run.Session.SessionId}:{endpoint.ProviderKey}:{endpoint.ModelId}",
            ReasoningEffort: run.ReasoningEffort,
            FailFastOnRateLimit: failFastOnRateLimit) { Thread = run.Session.Thread };
        var calls = new List<NoeModelEvent.ToolCall>();
        NoeAgentUsage usage = default;
        var thinking = false;
        var produced = false;
        try
        {
            await foreach (var item in model.StreamAsync(request, ct).WithCancellation(ct))
            {
                switch (item)
                {
                    case NoeModelEvent.TextDelta delta when delta.Text.Length > 0:
                        produced = true;
                        text.Append(delta.Text);
                        await run.Observer.OnTextDeltaAsync(delta.Text, ct);
                        break;
                    case NoeModelEvent.ReasoningDelta when !thinking:
                        thinking = produced = true;
                        await run.Observer.OnThinkingAsync(ct);
                        break;
                    case NoeModelEvent.ToolCall call:
                        produced = true;
                        calls.Add(call with { Id = string.IsNullOrEmpty(call.Id) ? "call_" + Guid.NewGuid().ToString("N")[..12] : call.Id });
                        break;
                    case NoeModelEvent.Usage u:
                        usage = NoeAgentUsage.Of(u);
                        break;
                }
            }
        }
        catch (NoeModelException e) when (e.Kind == NoeModelErrorKind.ContextOverflow && !produced)
        {
            return new("", [], usage, true);
        }
        catch (NoeModelException e) when (produced)
        {
            // The viewer has seen part of this answer, so another account must not simply go on with a new one.
            e.Data["noe_produced"] = true;
            LogFailure(e);
            throw;
        }
        catch (NoeModelException e) when (!ct.IsCancellationRequested)
        {
            LogFailure(e);
            throw;
        }
        finally
        {
            if (usage != default) await run.Observer.OnUsageAsync(endpoint.ModelId, usage, CancellationToken.None);
        }
        return new(text.ToString(), calls, usage, false);

        // The turn may still recover, so each failed call is reported on its own.
        void LogFailure(NoeModelException e) => logger?.LogWarning(
            "Model call failed: {Cause}. Message {Message}, thread {Thread}, provider {Provider}, model {Model}, server {Server}, exit code {ExitCode}: {Reason} {ErrorOutput}",
            e.Cause ?? e.Kind.ToString(), run.Session.LastRunId, run.Session.Thread, endpoint.ProviderKey, endpoint.ModelId, e.Server ?? "none",
            (object?)e.ExitCode ?? "none", Providers.NativeCliErrors.Summary(e.Message, credential.Value), Providers.NativeCliErrors.Summary(e.ErrorOutput, credential.Value));
    }

    private static NoeChatMessage Assistant(string text, IReadOnlyList<NoeModelEvent.ToolCall> calls)
    {
        var parts = new List<NoeContentPart>(calls.Count + 1);
        if (text.Length > 0) parts.Add(new NoeContentPart.Text(text));
        parts.AddRange(calls.Select(c => new NoeContentPart.ToolCall(c.Id, c.Name, c.ArgumentsJson)));
        return new(NoeChatRole.Assistant, parts);
    }

    private void CloseCalls(NoeAgentSession session, IReadOnlyList<NoeModelEvent.ToolCall> calls, string reason)
    {
        if (calls.Count == 0) return;
        store.Append(session, calls.Select(c => new NoeChatMessage(NoeChatRole.Tool,
            [new NoeContentPart.ToolResult(c.Id, reason, true)])));
    }

}
