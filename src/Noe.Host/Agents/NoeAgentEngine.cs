using System.Collections.Concurrent;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

/// <summary>One team subscription as the engine sees it. The credential never leaves the workspace.</summary>
public sealed record NoeTeamModelProvider(
    WorkspaceId Workspace,
    string ProviderKey,
    string ProviderType,
    Contracts.Ui.TeamSubscriptionKind Kind,
    string? ApiBaseUrl,
    string? DefaultModelId,
    IReadOnlyList<string> Models,
    NoeModelCredential Credential,
    bool Supported,
    string? SubscriptionId = null,
    string? AccountId = null,
    int Priority = 0,
    int Weight = 1,
    Contracts.Ui.TeamLoadBalanceStrategy LoadBalanceStrategy = Contracts.Ui.TeamLoadBalanceStrategy.QuotaAware,
    string? DisplayName = null)
{
    public string EffectiveSubscriptionId => string.IsNullOrEmpty(SubscriptionId) ? ProviderKey : SubscriptionId;
    public bool Allows(string model) => Models.Contains(model, StringComparer.Ordinal);
    public NoeModelEndpoint Endpoint(string model) => new(ProviderKey, ProviderType, Kind, ApiBaseUrl, model, Workspace, AccountId);
}

/// <summary>Secret-free readiness for one workspace. Cached after every resolution.</summary>
public sealed record NoeWorkspaceReadiness(WorkspaceId Workspace, IReadOnlyList<string> Providers,
    string? DefaultProvider, string? DefaultModel, bool SupportsAudioInput)
{
    public bool ChatReady => DefaultProvider is not null && DefaultModel is not null;
}

/// <summary><see cref="Suspended"/>: the host is stopping. Submit the same run ID again after the restart.</summary>
public enum NoeRunAdmission { Accepted, Busy, NotFound, Failed, Suspended }

public sealed record NoeRunRequest(
    WorkspaceId Workspace,
    ThreadId Thread,
    string RunId,
    IReadOnlyList<NoeChatMessage> Input,
    string WorkingDirectory,
    string? ProviderKey = null,
    string? ModelId = null,
    bool AllowWrites = false,
    Func<CancellationToken, Task>? RequireWriteAsync = null,
    INoeAgentObserver? Observer = null,
    NoeRunLimits? Limits = null,
    string? PinnedMemory = null,
    string? ReasoningEffort = null,
    IReadOnlyList<string>? WriteScope = null,
    LiveBotDelegation? Delegation = null,
    NoeToolContext? ToolContext = null,
    ProjectId? BotProject = null);

public sealed record NoeRunResult(NoeRunAdmission Admission, string RunId, string? SessionId, string? Code,
    NoeRunOutcome? Outcome = null, string? ProviderKey = null, string? ModelId = null)
{
    public bool Succeeded => Admission == NoeRunAdmission.Accepted && Outcome?.Status == NoeRunStatus.Completed;
}

/// <summary>The exact run a control command targets. A null run targets the idle session.</summary>
public sealed record NoeAgentTarget(string SessionId, string? RunId);

public sealed record NoeAgentThreadState(NoeAgentTarget Target, string ProviderKey, string ModelId, int Compactions);

/// <summary>
/// Noe's native agent runtime. Workspace scoped: providers, credentials, journals and scratch directories are
/// resolved per workspace and nothing is shared across workspaces. One run per thread at a time.
/// </summary>
public sealed class NoeAgentEngine(
    INoeTeamSubscriptionService teams,
    INoeModelClient model,
    NoeAgentSessionStore store,
    NoeAgentLoop loop,
    NoeAgentCompactor compactor,
    ILogger<NoeAgentEngine>? logger = null,
    Providers.NoeAccountLoadBalancer? loadBalancer = null)
{
    private readonly ILogger _logger = logger ?? NullLogger<NoeAgentEngine>.Instance;
    private readonly ConcurrentDictionary<(WorkspaceId Workspace, ThreadId Thread), ThreadSlot> _threads = new();
    private readonly ConcurrentDictionary<WorkspaceId, NoeWorkspaceReadiness> _readiness = new();
    private readonly ConcurrentDictionary<WorkspaceId, ConcurrentDictionary<string, Task>> _active = new();

    private readonly CancellationTokenSource _suspend = new();

    private static readonly string[] AudioPrefixes =
    [
        "gemini-2.5-", "gemini-3", "gpt-4o-audio", "gpt-4o-mini-audio", "gpt-4o-realtime",
        "gpt-4o-mini-realtime", "gpt-realtime", "gpt-audio",
    ];

    public NoeAgentSessionStore Store => store;

    /// <summary>
    /// Repository work must never run inside this server, so self-publishing stays off here. Only tests turn it on.
    /// </summary>
    internal bool PublishFromThisProcess { get; init; }

    private sealed class ThreadSlot
    {
        internal readonly SemaphoreSlim Gate = new(1, 1);
        internal NoeAgentSession? Session;
        internal ActiveRun? Run;
        internal BackgroundCompaction? Compaction;
    }

    private sealed record BackgroundCompaction(Task<NoeAgentCompactor.Prepared> Preparation,
        CancellationTokenSource Cancellation)
    {
        internal TaskCompletionSource<bool> Adoption { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private sealed class ActiveRun(string id, CancellationTokenSource cancel)
    {
        internal bool Closed;
        internal string Id { get; } = id;
        internal CancellationTokenSource Cancel { get; } = cancel;
        internal ConcurrentQueue<string> Steering { get; } = new();
        internal LiveBotDelegation? Delegation { get; init; }
        internal TaskCompletionSource Done { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    public static bool KnownAudio(string modelId)
    {
        var id = modelId[(modelId.LastIndexOf('/') + 1)..];
        return AudioPrefixes.Any(prefix => id.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
    }

    /// <summary>Decrypt this workspace's subscriptions. Call per run so a rotation applies to the next turn.</summary>
    public async Task<IReadOnlyList<NoeTeamModelProvider>> ResolveProvidersAsync(WorkspaceId workspace, CancellationToken ct)
    {
        var resolved = await teams.ResolveTeamProvidersAsync(workspace, ct);
        var providers = new List<NoeTeamModelProvider>(resolved.Count);
        foreach (var p in resolved)
        {
            // Fail closed on any binding that is not strictly this workspace's or carries an unexpanded reference.
            if (p.TeamId != workspace || p.DecryptedSecret?.Contains("${", StringComparison.Ordinal) == true)
                throw new InvalidOperationException("Invalid team provider binding.");
            var key = p.ProviderKey.Trim().ToLowerInvariant();
            var models = p.EnabledModelIds.Where(m => !string.IsNullOrWhiteSpace(m)).ToList();
            if (p.DefaultModelId is { Length: > 0 } fallback && !models.Contains(fallback)) models.Insert(0, fallback);
            var type = p.ProviderType == "xai" && p.Kind == Contracts.Ui.TeamSubscriptionKind.ApiKey ? "xai" : p.ProviderType;
            var probe = new NoeModelEndpoint(key, type, p.Kind, p.ApiBaseUrl, p.DefaultModelId ?? models.FirstOrDefault() ?? "", workspace, p.AccountId);
            providers.Add(new(workspace, key, type, p.Kind, p.ApiBaseUrl, p.DefaultModelId, models,
                new NoeModelCredential(p.DecryptedSecret), probe.ModelId.Length > 0 && model.Supports(probe),
                p.SubscriptionId, p.AccountId, p.Priority, p.Weight, p.LoadBalanceStrategy, p.DisplayName));
        }
        _readiness[workspace] = Readiness(workspace, providers);
        return providers;
    }

    private static NoeWorkspaceReadiness Readiness(WorkspaceId workspace, IReadOnlyList<NoeTeamModelProvider> providers)
    {
        var keys = providers.Select(p => p.ProviderKey).ToArray();
        foreach (var p in providers.Where(p => p.Supported))
        {
            var chosen = p.DefaultModelId ?? p.Models.FirstOrDefault();
            if (chosen is not null) return new(workspace, keys, p.ProviderKey, chosen, KnownAudio(chosen));
        }
        return new(workspace, keys, null, null, false);
    }

    public async Task<NoeWorkspaceReadiness> GetReadinessAsync(WorkspaceId workspace, CancellationToken ct)
    {
        await ResolveProvidersAsync(workspace, ct);
        return _readiness[workspace];
    }

    /// <summary>The last observed readiness. Never contacts the vault or a provider.</summary>
    public NoeWorkspaceReadiness? CurrentReadiness(WorkspaceId workspace) => _readiness.GetValueOrDefault(workspace);

    public bool? GetAudioSupport(WorkspaceId workspace, string provider, string modelId) =>
        _readiness.TryGetValue(workspace, out var ready) && ready.Providers.Contains(provider) ? KnownAudio(modelId) : null;

    /// <summary>
    /// Pick the provider and model: the turn's request, then the thread's pin, then the workspace default.
    /// History is provider-neutral, so a thread may switch models between turns.
    /// </summary>
    public static (NoeTeamModelProvider? Provider, string? Model, string? Error) Select(
        IReadOnlyList<NoeTeamModelProvider> providers, string? requestedProvider, string? requestedModel,
        NoeAgentSession? pinned)
    {
        var explicitKey = requestedProvider?.Trim().ToLowerInvariant() is { Length: > 0 } r ? r : null;
        var key = explicitKey ?? (requestedModel is null ? pinned?.ProviderKey : null);
        NoeTeamModelProvider? provider;
        if (key is not null)
        {
            provider = providers.FirstOrDefault(p => p.ProviderKey == key);
            if (provider is null)
            {
                // If an old pinned account was removed, fall back to a sibling account supporting the pinned model.
                if (explicitKey is null && pinned is not null)
                    provider = providers.FirstOrDefault(p => p.Supported && p.Allows(pinned.ModelId))
                        ?? providers.FirstOrDefault(p => p.Supported && (p.DefaultModelId ?? p.Models.FirstOrDefault()) is not null);
                if (provider is null) return (null, null, "provider_not_configured");
            }
        }
        else if (requestedModel is { Length: > 0 } wanted)
        {
            provider = providers.FirstOrDefault(p => p.Supported && p.Allows(wanted))
                ?? providers.FirstOrDefault(p => p.Allows(wanted));
            if (provider is null) return (null, null, "model_unavailable");
        }
        else provider = providers.FirstOrDefault(p => p.Supported && (p.DefaultModelId ?? p.Models.FirstOrDefault()) is not null);
        if (provider is null) return (null, null, "no_model_configured");
        if (!provider.Supported) return (provider, null, "provider_unsupported");

        var chosen = requestedModel?.Trim() is { Length: > 0 } m ? m
            : pinned is not null && pinned.ProviderKey == provider.ProviderKey && provider.Allows(pinned.ModelId) ? pinned.ModelId
            : provider.DefaultModelId ?? provider.Models.FirstOrDefault();
        if (chosen is null || !provider.Allows(chosen)) return (provider, null, "model_unavailable");
        return (provider, chosen, null);
    }

    public string SystemPrompt(string workingDirectory, bool allowWrites, bool hasNoeTools = false, bool hasBotFiles = false) => $"""
        You are Noe, a software engineering agent working inside one team workspace.
        Working directory: {workingDirectory}
        Tool paths are relative to the working directory and cannot leave it.
        {(hasBotFiles ? "Use @bot/ to access this project bot’s persistent plans and notes, for example @bot/plans/next.md. Workers in the same project share these files." : "")}
        Tools: read_file, list_files, search{(allowWrites ? ", write_file, edit_file, delete_file" : "")}{(hasNoeTools ? ", search_tool, explain_tool, execute_tool" : "")}. There is no shell.
        {(allowWrites ? "Read files before you edit them and keep edits minimal." : "This run is read-only.")}
        {(allowWrites ? "This is a build turn. A plan-mode or read-only notice in an earlier message applied to that turn only." : "")}
        {(hasNoeTools ? "Use search_tool to discover Noe operations, explain_tool for their inputs, and execute_tool to run them. For multi-step work, inspect workboard.list and record the missing steps with mission.plan if it is available: one numbered step for each distinct request, implementation, regression test and verification. When the user adds work, add the missing steps without duplicating existing ones. Update unassigned steps with mission.step.update as you work. Mark steps done only with observed evidence, or failed with the actual blocker. If delegation is available, work in parallel by default: split the request into independent steps and give each one to a worker through mission.plan. Workers start together, and a step that lists earlier steps in after starts by itself once they are done. Use after only for a real dependency. There is no limit on workers, so split work as far as it is truly independent. Give each worker different files, the expected outcome and how to verify it. Keep a step for yourself only when it is quick or needs this conversation. Never poll workers or other bots. Do your own work first, then call task_wait once if this turn needs their results. Otherwise finish the turn: results start a new turn here. When the work needs another project in this workspace, find it with projects.list and use bots.send if it is available." : "")}
        {(hasNoeTools ? "Project skills are saved procedures. Read one with skills.read before you follow or change it. When you find a procedure worth repeating, or a skill is wrong or incomplete, save it with skills.save." : "")}
        Never print secrets, tokens or credentials. Be concise and say what you changed.
        """;

    private static string PublishingPrompt(bool canPublish) => """
        This project publishes itself. You work in a private checkout of the latest main, so other threads do not see your edits until they are on main.
        Follow AGENTS.md in the project root where it applies to you. There is no build or test tool here: CI builds and tests every published commit, and a passing commit deploys automatically. Read the surrounding code and update the tests with care.
        """ + (canPublish ? """

        When a piece of work is complete, call repo_publish with a clear commit message, then repo_status with wait to follow CI and the deployment. If CI fails, fix the reported errors and publish again. Edits that are left when the turn succeeds are published for you.
        A deployment restarts Noe. An interrupted turn continues by itself afterwards. Never say that a change is live before repo_status shows it. Use @bot/ for plans and notes.
        """ : "");

    private static string? WithoutSecrets(string? text, string[] secrets) =>
        secrets.Where(s => s.Length > 0).Aggregate(text, (current, secret) => current?.Replace(secret, "[redacted]", StringComparison.Ordinal));

    /// <summary>The machine for repository work is configured but cannot be used.</summary>
    public const string RunnerUnavailable = "runner_unavailable";

    /// <summary>Run one turn to completion. Busy when the thread already has a run.</summary>
    public async Task<NoeRunResult> RunAsync(NoeRunRequest request, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrEmpty(request.RunId);
        var slot = _threads.GetOrAdd((request.Workspace, request.Thread), _ => new());
        if (!await slot.Gate.WaitAsync(0, ct)) return new(NoeRunAdmission.Busy, request.RunId, slot.Session?.SessionId, "session_busy");
        ActiveRun? run = null;
        ConcurrentDictionary<string, Task>? active = null;
        try
        {
            NoeRunResult Fail(string code, NoeRunAdmission admission = NoeRunAdmission.Failed) =>
                new(admission, request.RunId, slot.Session?.SessionId, code);

            if (_suspend.IsCancellationRequested) return Fail("suspended", NoeRunAdmission.Suspended);
            if (!Directory.Exists(request.WorkingDirectory)) return Fail("workspace_missing");
            var session = slot.Session is { } cached && cached.Workspace == request.Workspace
                ? cached : store.Load(request.Workspace, request.Thread);
            if (session is not null && !SamePath(session.WorkingDirectory, request.WorkingDirectory))
                return Fail("thread_workspace_mismatch");

            // A completed journal receipt stays valid even if its subscription has since changed.
            if (session is not null && session.LastRunId == request.RunId)
            {
                var output = session.CompletedOutput;
                if (output is null && session.LatestRunStart is null &&
                    session.Messages is [.., { Role: NoeChatRole.Assistant } last] &&
                    !last.Parts.Any(p => p is NoeContentPart.ToolCall))
                    output = string.Concat(last.Parts.OfType<NoeContentPart.Text>().Select(t => t.Value));
                if (output is not null)
                {
                    // Drop a publish status that a restart cut short. It is not part of the journal.
                    if (request.Observer is { } viewer && session.LatestRunStart is not null)
                        await viewer.OnRewindAsync(session.RunTextLength, ct);
                    if (await FinishPublishAsync(request, ct) is { } published) output += "\n\n" + published;
                    return new(NoeRunAdmission.Accepted, request.RunId, session.SessionId, null,
                        new(NoeRunStatus.Completed, output, default, 0), session.ProviderKey, session.ModelId);
                }
            }

            var providers = await ResolveProvidersAsync(request.Workspace, ct);
            var (provider, chosen, error) = Select(providers, request.ProviderKey, request.ModelId, session);
            if (error is not null) return Fail(error);

            session ??= store.Create(request.Workspace, request.Thread, provider!.ProviderKey, chosen!, request.WorkingDirectory);
            slot.Session = session;
            AdoptReadyCompaction(slot, session);
            // The outbox redelivers a run that a restart cut short. Continue it from the last journaled step.
            var resumed = session.LastRunId == request.RunId;
            var steering = session.PendingSteering.ToArray();
            session.PendingSteering.Clear();
            if (resumed)
            {
                NoeAgentSessionStore.ReopenCalls(session);
                // An older version could stop in the middle of an answer. Most models refuse a history that ends with one.
                if (steering.Length == 0 && session.Messages is [.., { Role: NoeChatRole.Assistant } cut] &&
                    !cut.Parts.Any(p => p is NoeContentPart.ToolCall))
                    store.Append(session, NoeChatMessage.UserText("Noe restarted during your answer. Continue this turn from where it stopped."));
            }
            else
            {
                if (steering.Length > 0) store.AppendSteering(session, steering);
                store.BeginRun(session, request.RunId, request.Input);
            }

            store.SetModel(session, provider!.ProviderKey, chosen!);
            run = new(request.RunId, CancellationTokenSource.CreateLinkedTokenSource(ct)) { Delegation = request.Delegation };
            if (resumed) foreach (var text in steering) run.Steering.Enqueue(text);
            var unread = run.Steering;
            request.Delegation?.AttachSteering(() => !unread.IsEmpty);
            active = _active.GetOrAdd(request.Workspace, _ => new());
            active[request.RunId] = run.Done.Task;
            slot.Run = run;

            var botProject = request.BotProject ?? request.ToolContext?.Project;
            var botRoot = botProject is { } project ? BotFilePaths.Resolve(
                Path.GetDirectoryName(store.Root)!, request.Workspace, project) : null;
            using var starting = CancellationTokenSource.CreateLinkedTokenSource(run.Cancel.Token, _suspend.Token);
            var secrets = providers.Select(p => p.Credential.Value).OfType<string>().ToArray();
            var (remote, deployment) = await OpenWorkAsync(request, secrets, resumed, starting.Token);
            await using var closeRemote = remote;
            await using var closeDeployment = deployment;
            if (remote is not null) remote.HasSteering = () => !unread.IsEmpty;
            if (deployment is not null) deployment.HasSteering = () => !unread.IsEmpty;
            // The session stays bound to the project checkout. Only this turn's files live in the thread's worktree.
            var directory = remote?.Directory ?? deployment?.WorkDirectory ?? request.WorkingDirectory;
            bool? publishes = remote is { TracksRepository: true } ? remote.CanPublish : deployment?.CanPublish;
            var authority = new NoeToolAuthority(directory, request.AllowWrites,
                request.RequireWriteAsync ?? (static _ => Task.CompletedTask),
                secrets, request.WriteScope, request.Delegation, request.ToolContext, botRoot) {
                    Deployment = deployment, Remote = remote, Thread = request.Thread, Workspace = request.Workspace
                };
            var accountPool = Providers.NoeAccountLoadBalancer.ResolvePool(providers, provider, chosen!);
            var context = new NoeRunContext(session, provider.Endpoint(chosen!), provider.Credential,
                SystemPrompt(directory, request.AllowWrites, request.ToolContext is not null, botRoot is not null)
                    + (publishes is { } canPublish ? "\n" + PublishingPrompt(canPublish) : ""), authority,
                request.Observer ?? NullAgentObserver.Instance, request.Limits ?? new(), run.Steering, request.PinnedMemory,
                request.ReasoningEffort, () => AdoptReadyCompaction(slot, session),
                accountPool, provider.LoadBalanceStrategy, resumed, _suspend.Token);
            if (resumed) _logger.LogInformation("Continuing run {RunId} after a restart", request.RunId);
            var outcome = await loop.RunAsync(context, [], run.Cancel.Token);
            if (outcome.Status == NoeRunStatus.Suspended)
                return new(NoeRunAdmission.Suspended, request.RunId, session.SessionId, "suspended", outcome, provider.ProviderKey, chosen);
            if (outcome.Status == NoeRunStatus.Completed && publishes == true &&
                await (remote?.PublishRemainingAsync(run.Cancel.Token) ?? deployment!.PublishRemainingAsync(secrets, run.Cancel.Token)) is { } status)
            {
                await context.Observer.OnTextDeltaAsync("\n\n" + status, run.Cancel.Token);
                outcome = outcome with { Output = outcome.Output + "\n\n" + status };
            }
            if (outcome.Status is NoeRunStatus.Completed or NoeRunStatus.BudgetExceeded)
                ScheduleCompaction(slot, context);
            if (outcome.Status == NoeRunStatus.Failed)
                _logger.LogWarning("Native agent run failed ({Kind}) for provider {Provider}: {Reason}", outcome.Error,
                    provider.ProviderKey, WithoutSecrets(outcome.ErrorMessage, secrets));
            return new(NoeRunAdmission.Accepted, request.RunId, session.SessionId, outcome.Status switch
            {
                NoeRunStatus.Completed => null,
                NoeRunStatus.Cancelled => "cancelled",
                NoeRunStatus.BudgetExceeded => "budget_exceeded",
                _ => outcome.Error?.ToString() ?? "failed",
            }, outcome, provider.ProviderKey, chosen);
        }
        catch (InvalidDataException)
        {
            return new(NoeRunAdmission.Failed, request.RunId, null, "journal_corrupt");
        }
        catch (AgentRunnerUnavailableException ex)
        {
            // Stopping this host can end the connection before the run hears about it.
            if (_suspend.IsCancellationRequested)
                return new(NoeRunAdmission.Suspended, request.RunId, slot.Session?.SessionId, "suspended");
            _logger.LogWarning(ex, "Native agent run {RunId} could not use the work machine", request.RunId);
            return new(NoeRunAdmission.Failed, request.RunId, slot.Session?.SessionId, RunnerUnavailable);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            // Stopped before the first model call, or while publishing.
            var cancelled = run?.Cancel.IsCancellationRequested == true;
            if (cancelled || !_suspend.IsCancellationRequested)
                return new(NoeRunAdmission.Accepted, request.RunId, slot.Session?.SessionId, "cancelled",
                    new(NoeRunStatus.Cancelled, "", default, 0));
            return new(NoeRunAdmission.Suspended, request.RunId, slot.Session?.SessionId, "suspended");
        }
        finally
        {
            if (run is not null)
            {
                // A steer that raced the run's last step becomes history for the next turn instead of vanishing.
                List<string> late = [];
                lock (run)
                {
                    run.Closed = true;
                    slot.Run = null;
                    while (run.Steering.TryDequeue(out var text)) late.Add(text);
                }
                // A suspended run finds its unread steering in the journal.
                if (late.Count > 0 && slot.Session is { } current && !_suspend.IsCancellationRequested)
                {
                    try { store.AppendSteering(current, late); }
                    catch (IOException e) { _logger.LogWarning(e, "Could not keep a late steer"); }
                }
                active?.TryRemove(run.Id, out _);
                run.Cancel.Dispose();
                run.Done.TrySetResult();
            }
            slot.Gate.Release();
            TrimCachedSessions(slot);
        }
    }

    /// <summary>
    /// Stop every run so that the next process can continue it: model streams end now, a running tool gets until
    /// <paramref name="grace"/> to finish, and new runs are refused.
    /// </summary>
    public async Task SuspendAsync(TimeSpan grace, CancellationToken ct = default)
    {
        await _suspend.CancelAsync();
        var running = _active.Values.SelectMany(runs => runs.Values).ToArray();
        if (running.Length == 0) return;
        try { await Task.WhenAll(running).WaitAsync(grace, ct); }
        catch (TimeoutException) { }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        var unfinished = running.Count(run => !run.IsCompleted);
        _logger.LogInformation("Suspended {Count} agent runs for the restart; {Unfinished} did not stop in time",
            running.Length - unfinished, unfinished);
    }

    /// <summary>
    /// Open the place where this run's repository work happens. A turn that continues after a restart gives the work
    /// machine a moment to come back.
    /// </summary>
    private async Task<(RemoteWorkspace? Remote, BotAutoDeploy? Deployment)> OpenWorkAsync(NoeRunRequest request, string[] secrets,
        bool resumed, CancellationToken ct)
    {
        var data = Path.GetDirectoryName(store.Root)!;
        var tools = request.ToolContext?.Workspace == request.Workspace ? request.ToolContext : null;
        if (!RemoteWorkspace.IsConfigured(data))
            return (null, PublishFromThisProcess && tools is not null
                ? await BotAutoDeploy.BeginAsync(data, tools, request.WorkingDirectory, ct) : null);
        for (var failures = 0; ; failures++)
        {
            try { return (await RemoteWorkspace.StartAsync(data, tools, request.WriteScope, secrets, ct), null); }
            catch (AgentRunnerUnavailableException) when (resumed && tools is not null && failures < Math.Min(3, loop.RetryDelays.Count))
            {
                await Task.Delay(loop.RetryDelays[failures], ct);
            }
        }
    }

    /// <summary>
    /// The answer is journaled before the remaining edits are published. Publish them if a restart came in between.
    /// Doing it twice is harmless, and a failure keeps the edits for the next turn.
    /// </summary>
    private async Task<string?> FinishPublishAsync(NoeRunRequest request, CancellationToken ct)
    {
        if (!request.AllowWrites || !PublishFromThisProcess && !RemoteWorkspace.IsConfigured(Path.GetDirectoryName(store.Root)!)) return null;
        using var live = CancellationTokenSource.CreateLinkedTokenSource(ct, _suspend.Token);
        try
        {
            var secrets = (await ResolveProvidersAsync(request.Workspace, live.Token)).Select(p => p.Credential.Value).OfType<string>().ToArray();
            var (remote, deployment) = await OpenWorkAsync(request, secrets, resumed: true, live.Token);
            await using var closeRemote = remote;
            await using var closeDeployment = deployment;
            var status = remote is not null ? await remote.PublishRemainingAsync(live.Token)
                : deployment is not null ? await deployment.PublishRemainingAsync(secrets, live.Token) : null;
            if (status is not null && request.Observer is { } observer) await observer.OnTextDeltaAsync("\n\n" + status, ct);
            return status;
        }
        catch (Exception ex) when (ex is AgentRunnerUnavailableException or InvalidOperationException)
        {
            _logger.LogWarning(ex, "Run {RunId} finished, but its remaining edits could not be published", request.RunId);
            return null;
        }
    }

    private static bool SamePath(string a, string b) =>
        string.Equals(Path.TrimEndingDirectorySeparator(Path.GetFullPath(a)),
            Path.TrimEndingDirectorySeparator(Path.GetFullPath(b)), StringComparison.Ordinal);

    // UI checks must work before the first token and between tool calls without loading the journal.
    public bool HasActiveRun(WorkspaceId workspace, ThreadId thread) =>
        _threads.TryGetValue((workspace, thread), out var slot) && Volatile.Read(ref slot.Run) is { Closed: false };

    public NoeAgentThreadState? GetState(WorkspaceId workspace, ThreadId thread)
    {
        var slot = _threads.GetValueOrDefault((workspace, thread));
        var session = slot?.Session is { } cached && cached.Workspace == workspace ? cached : null;
        if (session is null && store.Exists(workspace, thread))
        {
            try { session = store.Load(workspace, thread); }
            catch (InvalidDataException) { return null; }
        }
        if (session is null) return null;
        return new(new(session.SessionId, slot?.Run?.Id), session.ProviderKey, session.ModelId, session.Compactions);
    }

    /// <summary>Queue text for the exact running run. It is read before the run's next model call.</summary>
    public bool Steer(ThreadId thread, NoeAgentTarget target, string text)
    {
        if (string.IsNullOrWhiteSpace(text) || target.RunId is null) return false;
        if (FindSlot(thread, target.SessionId) is not { Run: { } run, Session: { } session } ||
            run.Id != target.RunId || session.SessionId != target.SessionId) return false;
        lock (run)
        {
            if (run.Closed) return false;
            try { store.QueueSteering(session, text); }
            catch (IOException e) { _logger.LogWarning(e, "Could not journal steering"); }
            run.Steering.Enqueue(text);
            run.Delegation?.Wake();
            return true;
        }
    }

    /// <summary>
    /// Steering that arrives while a restart has the run suspended. The journal keeps it, so the run reads it when it
    /// continues.
    /// </summary>
    public bool SteerSuspended(WorkspaceId workspace, ThreadId thread, NoeAgentTarget target, string text)
    {
        if (string.IsNullOrWhiteSpace(text) || target.RunId is null) return false;
        var slot = _threads.GetOrAdd((workspace, thread), _ => new());
        if (!slot.Gate.Wait(0)) return false;
        try
        {
            // A cached session in a running process belongs to a run that ended. Only a restart leaves one open.
            if (slot.Session is not null && !_suspend.IsCancellationRequested) return false;
            var session = slot.Session ?? store.Load(workspace, thread);
            if (session is null || session.SessionId != target.SessionId || session.LastRunId != target.RunId ||
                session.CompletedOutput is not null) return false;
            store.QueueSteering(session, text);
            session.PendingSteering.Add(text);
            slot.Session = session;
            return true;
        }
        catch (Exception e) when (e is IOException or InvalidDataException) { return false; }
        finally { slot.Gate.Release(); }
    }

    /// <summary>Cancel the exact running run and wait until its journal is consistent.</summary>
    public async Task<bool> InterruptAsync(ThreadId thread, NoeAgentTarget target, CancellationToken ct)
    {
        if (target.RunId is null || FindSlot(thread, target.SessionId) is not { Run: { } run, Session: { } session } ||
            run.Id != target.RunId || session.SessionId != target.SessionId) return false;
        try { await run.Cancel.CancelAsync(); }
        catch (ObjectDisposedException) { }
        await run.Done.Task.WaitAsync(ct);
        return true;
    }

    /// <summary>Compact an idle thread now, optionally only above the watermark.</summary>
    public async Task<bool> CompactAsync(WorkspaceId workspace, ThreadId thread, NoeAgentTarget? target, bool onlyIfNeeded,
        string? pinnedMemory, CancellationToken ct)
    {
        var slot = _threads.GetOrAdd((workspace, thread), _ => new());
        if (!await slot.Gate.WaitAsync(0, ct)) return false;
        NoeRunContext? context = null;
        NoeAgentCompactor.Snapshot? snapshot = null;
        Task<bool>? existing = null;
        try
        {
            var session = slot.Session ?? store.Load(workspace, thread);
            if (session is null || target is not null && (target.SessionId != session.SessionId || target.RunId is not null))
                return false;
            slot.Session = session;
            if (onlyIfNeeded && slot.Compaction is { } pending)
                existing = pending.Adoption.Task;
            else
            {
                if (onlyIfNeeded && !compactor.ShouldCompact(session, session.ModelId)) return false;
                var providers = await ResolveProvidersAsync(workspace, ct);
                var (provider, chosen, error) = Select(providers, session.ProviderKey, session.ModelId, session);
                if (error is not null) return false;
                var accountPool = Providers.NoeAccountLoadBalancer.ResolvePool(providers, provider!, chosen!);
                context = new(session, provider!.Endpoint(chosen!), provider.Credential,
                    SystemPrompt(session.WorkingDirectory, false), NoeToolAuthority.ReadOnly(session.WorkingDirectory),
                    NullAgentObserver.Instance, new(), PinnedMemory: pinnedMemory,
                    AccountPool: accountPool, LoadBalanceStrategy: provider.LoadBalanceStrategy);
                snapshot = compactor.Capture(context);
            }
        }
        finally { slot.Gate.Release(); }

        if (existing is not null) return await existing.WaitAsync(ct);
        if (context is null || snapshot is null) return false;
        try
        {
            using var live = CancellationTokenSource.CreateLinkedTokenSource(ct, _suspend.Token);
            var prepared = await compactor.PrepareAsync(context, snapshot, live.Token);
            await slot.Gate.WaitAsync(ct);
            try { return slot.Session == context.Session && compactor.TryAdopt(context.Session, prepared); }
            finally { slot.Gate.Release(); }
        }
        catch (NoeModelException e)
        {
            _logger.LogWarning("Native compaction failed ({Kind})", e.Kind);
            return false;
        }
    }

    private void ScheduleCompaction(ThreadSlot slot, NoeRunContext context)
    {
        if (slot.Compaction is not null || !compactor.ShouldCompact(context.Session, context.Endpoint.ModelId) ||
            compactor.Capture(context) is not { } snapshot)
            return;
        var cancellation = new CancellationTokenSource(TimeSpan.FromMinutes(2));
        var preparation = Task.Run(async () =>
        {
            var prepared = await compactor.PrepareAsync(context, snapshot, cancellation.Token);
            if (prepared.Usage != default)
                await context.Observer.OnUsageAsync(context.Endpoint.ModelId, prepared.Usage, cancellation.Token);
            return prepared;
        });
        var pending = new BackgroundCompaction(preparation, cancellation);
        slot.Compaction = pending;
        _ = AdoptWhenIdleAsync(slot, context.Session, pending);
    }

    private async Task AdoptWhenIdleAsync(ThreadSlot slot, NoeAgentSession session, BackgroundCompaction pending)
    {
        try
        {
            try { await pending.Preparation; }
            catch { /* Adoption observes and reports preparation failures. */ }
            await slot.Gate.WaitAsync();
            try
            {
                if (slot.Compaction == pending && slot.Session == session)
                    AdoptReadyCompaction(slot, session);
            }
            finally { slot.Gate.Release(); }
        }
        finally
        {
            pending.Adoption.TrySetResult(false);
            pending.Cancellation.Dispose();
        }
    }

    private void AdoptReadyCompaction(ThreadSlot slot, NoeAgentSession session)
    {
        if (slot.Compaction is not { Preparation.IsCompleted: true } pending) return;
        slot.Compaction = null;
        var adopted = false;
        try
        {
            if (!pending.Cancellation.IsCancellationRequested)
                adopted = compactor.TryAdopt(session, pending.Preparation.GetAwaiter().GetResult());
        }
        catch (Exception error)
        {
            _logger.LogWarning("Native background compaction failed ({Kind})", error.GetType().Name);
        }
        finally { pending.Adoption.TrySetResult(adopted); }
    }

    private ThreadSlot? FindSlot(ThreadId thread, string sessionId) =>
        _threads.FirstOrDefault(entry => entry.Key.Thread == thread &&
            entry.Value.Session?.SessionId == sessionId).Value;

    /// <summary>Forget cached sessions for an idle thread. Their journals stay for replay.</summary>
    public bool Detach(ThreadId thread, WorkspaceId? workspace = null)
    {
        foreach (var entry in _threads)
        {
            if (entry.Key.Thread != thread || workspace is { } owner && entry.Key.Workspace != owner) continue;
            var slot = entry.Value;
            if (!slot.Gate.Wait(0)) return false;
            try
            {
                slot.Compaction?.Cancellation.Cancel();
                slot.Compaction = null;
                slot.Session = null;
            }
            finally { slot.Gate.Release(); }
        }
        return true;
    }

    /// <summary>Keep at most <see cref="MaxCachedSessions"/> idle histories in memory; the rest reload from disk.</summary>
    public int MaxCachedSessions { get; init; } = 256;

    private void TrimCachedSessions(ThreadSlot keep)
    {
        var excess = _threads.Values.Count(s => s.Session is not null) - MaxCachedSessions;
        foreach (var slot in _threads.Values)
        {
            if (excess <= 0) return;
            if (slot == keep || slot.Session is null || !slot.Gate.Wait(0)) continue;
            if (slot.Compaction is null)
            {
                slot.Session = null;
                excess--;
            }
            slot.Gate.Release();
        }
    }

    /// <summary>
    /// A credential or subscription changed. Wait until every run that started with the old credentials has settled;
    /// new runs already resolve the new ones.
    /// </summary>
    public async Task InvalidateWorkspaceAsync(WorkspaceId workspace)
    {
        _readiness.TryRemove(workspace, out _);
        loadBalancer?.ClearWorkspace(workspace);
        if (_active.TryGetValue(workspace, out var runs)) await Task.WhenAll(runs.Values.ToArray());
        foreach (var entry in _threads)
        {
            if (entry.Key.Workspace != workspace || entry.Value.Compaction is not { } pending) continue;
            try { await pending.Cancellation.CancelAsync(); }
            catch (ObjectDisposedException) { }
        }
    }
}
