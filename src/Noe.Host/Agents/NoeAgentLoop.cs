using System.Collections.Concurrent;
using System.Text;

namespace Noe.Host.Agents;

/// <summary>Receives a run's live output. Implementations must not throw for viewer-side failures.</summary>
public interface INoeAgentObserver
{
    ValueTask OnTextDeltaAsync(string text, CancellationToken ct) => ValueTask.CompletedTask;
    ValueTask OnThinkingAsync(CancellationToken ct) => ValueTask.CompletedTask;
    ValueTask OnToolStartedAsync(string tool, CancellationToken ct) => ValueTask.CompletedTask;
    ValueTask OnToolCompletedAsync(string tool, bool succeeded, CancellationToken ct) => ValueTask.CompletedTask;

    /// <summary>One model call's final usage. Input includes cache reads and writes.</summary>
    ValueTask OnUsageAsync(string model, NoeAgentUsage usage, CancellationToken ct) => ValueTask.CompletedTask;
}

public sealed class NullAgentObserver : INoeAgentObserver
{
    public static readonly NullAgentObserver Instance = new();
}

public readonly record struct NoeAgentUsage(long Input, long Output, long CacheRead, long CacheWrite, decimal CostUsd)
{
    public static NoeAgentUsage operator +(NoeAgentUsage a, NoeAgentUsage b) =>
        new(a.Input + b.Input, a.Output + b.Output, a.CacheRead + b.CacheRead, a.CacheWrite + b.CacheWrite, a.CostUsd + b.CostUsd);

    public long TotalInput => Input + CacheRead + CacheWrite;
}

public enum NoeRunStatus { Completed, Cancelled, Failed, BudgetExceeded }

public sealed record NoeRunOutcome(NoeRunStatus Status, string Output, NoeAgentUsage Usage, int ModelCalls,
    NoeModelErrorKind? Error = null, string? ErrorMessage = null);

/// <summary>Optional spending caps. A run has no step cap: it ends when the model stops calling tools or someone stops it.</summary>
public sealed record NoeRunLimits(long? MaxOutputTokens = null, decimal? MaxCostUsd = null,
    int? MaxOutputTokensPerCall = null);

/// <summary>Everything one run needs. The engine builds it; tests can build it directly.</summary>
public sealed record NoeRunContext(
    NoeAgentSession Session,
    NoeModelEndpoint Endpoint,
    NoeModelCredential Credential,
    string SystemPrompt,
    NoeToolAuthority Authority,
    INoeAgentObserver Observer,
    NoeRunLimits Limits,
    ConcurrentQueue<string>? Steering = null,
    string? PinnedMemory = null,
    string? ReasoningEffort = null,
    Action? AdoptReadyCompaction = null,
    IReadOnlyList<NoeTeamModelProvider>? AccountPool = null,
    Contracts.Ui.TeamLoadBalanceStrategy LoadBalanceStrategy = Contracts.Ui.TeamLoadBalanceStrategy.QuotaAware);

/// <summary>
/// The native agent loop: one stateless model call per step over the persisted history, tool calls executed
/// in order, steering folded in between steps. Every message is journaled before the next step starts.
/// </summary>
public sealed class NoeAgentLoop(INoeModelClient model, NoeAgentTools tools, NoeAgentSessionStore store,
    NoeAgentCompactor compactor, Providers.NoeAccountLoadBalancer? loadBalancer = null)
{
    /// <summary>
    /// Pauses before a failed model call is repeated. Nothing has run yet at that point, so repeating is safe. The first
    /// pause also outlasts the moment in which a host restart has already stopped a provider CLI but not this process.
    /// </summary>
    internal IReadOnlyList<TimeSpan> RetryDelays { get; init; } =
        [TimeSpan.FromSeconds(3), TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(30)];

    private bool CanRetry(NoeModelException e, int failures) => e.Kind switch
    {
        NoeModelErrorKind.Transient => failures < RetryDelays.Count,
        // Unclassified, for example a CLI that tried its own tools. One more sample is usually enough.
        NoeModelErrorKind.Other => failures < Math.Min(1, RetryDelays.Count),
        _ => false,
    };

    public async Task<NoeRunOutcome> RunAsync(NoeRunContext run, IReadOnlyList<NoeChatMessage> input, CancellationToken ct)
    {
        var session = run.Session;
        if (input.Count > 0) store.Append(session, input);
        var specs = NoeAgentTools.ForAuthority(run.Authority);
        var total = default(NoeAgentUsage);
        var calls = 0;
        var overflowRetried = false;
        var failures = 0;
        var lastText = new StringBuilder();
        try
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                DrainSteering(run, session);
                run.AdoptReadyCompaction?.Invoke();

                Step step;
                try { step = await StepAsync(run, specs, failures, ct); }
                catch (NoeModelException e) when (CanRetry(e, failures))
                {
                    calls++;
                    var delay = RetryDelays[failures++];
                    if (e.RetryAfter is { } wanted && wanted > delay) delay = wanted < TimeSpan.FromMinutes(1) ? wanted : TimeSpan.FromMinutes(1);
                    await Task.Delay(delay, ct);
                    continue;
                }
                failures = 0;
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

                var overBudget = run.Limits.MaxOutputTokens is { } maxTokens && total.Output > maxTokens ||
                    run.Limits.MaxCostUsd is { } maxCost && total.CostUsd > maxCost;
                if (!overBudget && step.Calls.Count == 0 && run.Steering is not { IsEmpty: false })
                {
                    var output = lastText.ToString();
                    store.MarkCompleted(session, output, answer, step.Usage.TotalInput);
                    return new(NoeRunStatus.Completed, output, total, calls);
                }

                if (answer is not null) store.Append(session, answer);
                store.RecordRun(session, session.LastRunId ?? "", step.Usage.TotalInput);
                if (overBudget)
                {
                    CloseCalls(session, step.Calls, "Not run: the turn budget was exceeded.");
                    return new(NoeRunStatus.BudgetExceeded, lastText.ToString(), total, calls, ErrorMessage: "Turn budget exceeded.");
                }

                foreach (var call in step.Calls)
                {
                    ct.ThrowIfCancellationRequested();
                    await run.Observer.OnToolStartedAsync(call.Name, ct);
                    var result = await tools.ExecuteAsync(run.Authority, call.Name, call.ArgumentsJson, ct);
                    store.Append(session, new NoeChatMessage(NoeChatRole.Tool,
                        [new NoeContentPart.ToolResult(call.Id, result.Content, result.IsError)]));
                    await run.Observer.OnToolCompletedAsync(call.Name, !result.IsError, ct);
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            CloseOpenCalls(session, "Cancelled before this tool finished.");
            return new(NoeRunStatus.Cancelled, lastText.ToString(), total, calls);
        }
        catch (NoeModelException e)
        {
            CloseOpenCalls(session, "The model turn failed.");
            return new(NoeRunStatus.Failed, lastText.ToString(), total, calls, e.Kind, e.Message);
        }
    }

    private void DrainSteering(NoeRunContext run, NoeAgentSession session)
    {
        if (run.Steering is null) return;
        var steer = new List<NoeChatMessage>();
        while (run.Steering.TryDequeue(out var text))
            if (!string.IsNullOrWhiteSpace(text)) steer.Add(NoeChatMessage.UserText(text));
        // Consecutive user messages are legal in the stored history; clients merge them when the wire requires it.
        if (steer.Count > 0) store.Append(session, steer);
    }

    /// <summary>Only the newest assistant message can have open calls during a live run.</summary>
    private void CloseOpenCalls(NoeAgentSession session, string reason)
    {
        var messages = session.Messages;
        var last = messages.FindLastIndex(m => m.Role == NoeChatRole.Assistant);
        if (last < 0) return;
        var answered = messages.Skip(last + 1).SelectMany(m => m.Parts.OfType<NoeContentPart.ToolResult>())
            .Select(r => r.CallId).ToHashSet(StringComparer.Ordinal);
        var open = messages[last].Parts.OfType<NoeContentPart.ToolCall>().Where(c => !answered.Contains(c.Id))
            .Select(c => new NoeChatMessage(NoeChatRole.Tool, [new NoeContentPart.ToolResult(c.Id, reason, true)])).ToArray();
        if (open.Length > 0) store.Append(session, open);
    }

    private sealed record Step(string Text, List<NoeModelEvent.ToolCall> Calls, NoeAgentUsage Usage, bool Overflow);

    private async Task<Step> StepAsync(NoeRunContext run, IReadOnlyList<NoeToolSpec> specs, int failures, CancellationToken ct)
    {
        var systemPrompt = compactor.SystemPrompt(run);
        var messages = run.Session.Messages.ToArray();
        var pool = run.AccountPool;
        if (loadBalancer is null || pool is not { Count: > 0 })
            return await ExecuteStepOnceAsync(run, run.Endpoint, run.Credential, systemPrompt, messages, specs, failures, failFastOnRateLimit: false, ct);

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
                    failures, failFastOnRateLimit: hasFallback, ct, suppressFailureNotice: hasFallback);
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
        string systemPrompt, NoeChatMessage[] messages, IReadOnlyList<NoeToolSpec> specs, int failures,
        bool failFastOnRateLimit, CancellationToken ct, bool suppressFailureNotice = false)
    {
        var request = new NoeModelRequest(endpoint, credential, systemPrompt, messages, specs,
            run.Limits.MaxOutputTokensPerCall,
            CacheKey: $"{run.Session.SessionId}:{endpoint.ProviderKey}:{endpoint.ModelId}",
            ReasoningEffort: run.ReasoningEffort,
            FailFastOnRateLimit: failFastOnRateLimit) { Thread = run.Session.Thread };
        var text = new StringBuilder();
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
                        usage = new(u.InputTokens, u.OutputTokens, u.CacheReadTokens, u.CacheWriteTokens, u.CostUsd);
                        break;
                }
            }
        }
        catch (NoeModelException e) when (e.Kind == NoeModelErrorKind.ContextOverflow && !produced)
        {
            return new("", [], usage, true);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Keep what the viewer already saw so the next turn's history matches the transcript.
            if (text.Length > 0) store.Append(run.Session, NoeChatMessage.AssistantText(text + "\n\n[interrupted]"));
            throw;
        }
        catch (NoeModelException e)
        {
            if (produced) e.Data["noe_produced"] = true;
            if (!suppressFailureNotice || produced)
            {
                if (text.Length > 0 && CanRetry(e, failures))
                    await run.Observer.OnTextDeltaAsync("\n\n[The connection was lost. Trying again.]\n\n", ct);
                else if (text.Length > 0)
                    store.Append(run.Session, NoeChatMessage.AssistantText(text + "\n\n[response interrupted]"));
            }
            throw;
        }
        finally
        {
            if (usage != default) await run.Observer.OnUsageAsync(endpoint.ModelId, usage, CancellationToken.None);
        }
        return new(text.ToString(), calls, usage, false);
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
