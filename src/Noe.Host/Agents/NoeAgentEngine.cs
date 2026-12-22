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
    NoeRunOutcome? Outcome = null, string? ProviderKey = null, string? ModelId = null, string? ProviderName = null)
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
    Providers.NoeAccountLoadBalancer? loadBalancer = null) : IDisposable
{
    private readonly ILogger _logger = logger ?? NullLogger<NoeAgentEngine>.Instance;
    private readonly ConcurrentDictionary<(WorkspaceId Workspace, ThreadId Thread), ThreadSlot> _threads = new();
    private readonly ConcurrentDictionary<string, ThreadSlot> _sessionsById = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<WorkspaceId, NoeWorkspaceReadiness> _readiness = new();
    private readonly ConcurrentDictionary<WorkspaceId, ConcurrentDictionary<string, Task>> _active = new();
    private long _accessSequence;
    private int _activeCompactions;

    private readonly CancellationTokenSource _suspend = new();

    private static readonly string[] AudioPrefixes =
    [
        "gemini-2.5-", "gemini-3", "gpt-4o-audio", "gpt-4o-mini-audio", "gpt-4o-realtime",
        "gpt-4o-mini-realtime", "gpt-realtime", "gpt-audio",
    ];

    public NoeAgentSessionStore Store => store;

    /// <summary>The connected servers.</summary>
    internal Servers.ServerPool? Servers { get; init; }

    /// <summary>Finds the project files on them.</summary>
    internal Servers.ProjectCheckouts? Checkouts { get; init; }

    /// <summary>What commands of a project can use by name.</summary>
    internal ProjectSecrets? ProjectSecrets { get; init; }

    private sealed class ThreadSlot
    {
        internal readonly SemaphoreSlim Gate = new(1, 1);
        internal NoeAgentSession? Session;
        internal ActiveRun? Run;
        internal BackgroundCompaction? Compaction;
        internal long LastUsed;
        internal int InFlight;
        internal bool Evicted;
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
        internal ConcurrentQueue<NoeSteering> Steering { get; } = new();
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
        var resolved = await teams.ResolveTeamProvidersAsync(workspace, ct).ConfigureAwait(false);
        var providers = new List<NoeTeamModelProvider>(resolved.Count);
        foreach (var p in resolved)
        {
            // Fail closed on any binding that is not strictly this workspace's or carries an unexpanded reference.
            if (p.TeamId != workspace || p.DecryptedSecret?.Contains("${", StringComparison.Ordinal) == true)
                throw new InvalidOperationException("Invalid team provider binding.");
            var key = p.ProviderKey.Trim().ToLowerInvariant();
            var models = p.EnabledModelIds.Where(m => !string.IsNullOrWhiteSpace(m)).ToList();
            if (p.DefaultModelId is { Length: > 0 } fallback && !models.Contains(fallback)) models.Insert(0, fallback);
            var type = p.ProviderType;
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
        await ResolveProvidersAsync(workspace, ct).ConfigureAwait(false);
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

    /// <summary>Limits of a turn that does not bring its own.</summary>
    public NoeRunLimits DefaultLimits { get; set; } = new();

    /// <param name="canDelegate">The run has workers and a mission. Named to a run without them, a small model searches for them step after step.</param>
    /// <param name="shell">What the run has to know about its shell. Null without one.</param>
    /// <param name="canAsk">The run belongs to a project's bot, so it can ask the user for decisions and secrets.</param>
    public string SystemPrompt(string workingDirectory, bool allowWrites, bool hasNoeTools = false, bool hasBotFiles = false, bool canDelegate = false, string? shell = null, bool canAsk = false) => $"""
        You are Noe, a software engineering agent working inside one team workspace.
        Working directory: {workingDirectory}
        Tool paths are relative to the working directory and cannot leave it.
        {(hasBotFiles ? "Use @bot/ to access this project bot’s persistent plans and notes, for example @bot/plans/next.md. Workers in the same project share these files." : "")}
        Tools: read_file, list_files, search{(allowWrites ? ", write_file, edit_file, delete_file" : "")}{(hasNoeTools ? ", search_tool, explain_tool, execute_tool" : "")}{(shell is null ? ". There is no shell." : ", run_command, command_status, command_stop.")}
        {shell}
        {(allowWrites ? "Read files before you edit them and keep edits minimal." : shell is null ? "This run is read-only." : "This is a planning turn. Do not change project files, commit, push or deploy. Use the shell to look around, build and test.")}
        {(allowWrites ? "This is a build turn. A plan-mode or read-only notice in an earlier message applied to that turn only." : "")}
        {(hasNoeTools ? "Use search_tool to discover Noe operations, explain_tool for their inputs, and execute_tool to run them." : "")}
        {(canDelegate ? "For multi-step work, inspect workboard.list and record the missing steps with mission.plan if it is available: one numbered step for each distinct request, implementation, regression test and verification. When the user adds work, add the missing steps without duplicating existing ones. Update unassigned steps with mission.step.update as you work. Mark steps done only with observed evidence, or failed with the actual blocker. Even though you can read and write files directly, when delegation is available prefer delegating work to workers instead of doing it yourself. Work in parallel by default: split the request into independent steps and give each one to a worker through mission.plan (or delegate_task for a single task). Workers start together, and a step that lists earlier steps in after starts by itself once they are done. Use after only for a real dependency. There is no limit on workers, so split work as far as it is truly independent. Give each worker different files, the expected outcome and how to verify it. Keep a step for yourself only when it is quick, explicitly asks you to do it directly, or needs this conversation. Never poll workers or other bots. Do your own work first, then call task_wait once for workers, or bots.messages once for another project's bot, if this turn needs their results. Otherwise finish the turn: results start a new turn here. When the work needs another project in this workspace, find it with projects.list and use bots.send if it is available."
            : allowWrites ? "Do the work yourself in this turn. This thread has no workers and no mission checklist." : "")}
        {(hasNoeTools ? "Project skills are saved procedures. Read one with skills.read before you follow or change it. When you find a procedure worth repeating, or a skill is wrong or incomplete, save it with skills.save." : "")}
        {(canAsk ? "Decide small things yourself. When only the user can decide, ask with user.ask. When you need a token, password or key, request it with user.secret and never in the chat. secrets.list shows what is saved. Commands get these in their secrets argument. When the user wants something later, regularly or after something happens, create a routine for it with routines.save instead of waiting." : "")}
        Never print secrets, tokens or credentials. Be concise and say what you changed.
        """;

    /// <summary>Shown for a run without project files.</summary>
    private const string NoDirectory = "none";

    private static string FilesPrompt(Agents.Servers.ServerRepository files) =>
        $"The project files are on {files.Server.Name}. All threads of this project work in the same folder, so files can change while you work and existing changes may not be yours." +
        (files.Siblings.Count == 0 ? "" : $" The project's other repositories are next to it: {string.Join(", ", files.Siblings)}.");

    private static string PublishingPrompt(bool canPublish, bool hasShell) => """
        This project publishes itself. You work in a private checkout of the latest main, so other threads do not see your edits until they are on main.
        Follow AGENTS.md in the project root where it applies to you.
        """ + "\n" + (hasShell
            ? "Test code changes with run_command before you publish them. CI builds and tests every published commit again, and a passing commit deploys automatically."
            : "There is no build or test tool here: CI builds and tests every published commit, and a passing commit deploys automatically. Read the surrounding code and update the tests with care.") + (canPublish ? """

        When a piece of work is complete, call repo_publish with a clear commit message, then repo_status with wait to follow CI and the deployment. Never push to main with Git yourself. If CI fails, fix the reported errors and publish again. Edits that are left when the turn succeeds are published for you.
        A deployment restarts Noe. An interrupted turn continues by itself afterwards. Never say that a change is live before repo_status shows it. Use @bot/ for plans and notes.
        """ : "");

    private static string? WithoutSecrets(string? text, IEnumerable<string> secrets) =>
        secrets.Where(s => s.Length > 0).Aggregate(text, (current, secret) => current?.Replace(secret, "[redacted]", StringComparison.Ordinal));

    /// <summary>No connected server can open the project files.</summary>
    public const string RepositoryUnavailable = "repository_unavailable";

    /// <summary>Run one turn to completion. Busy when the thread already has a run.</summary>
    public async Task<NoeRunResult> RunAsync(NoeRunRequest request, CancellationToken ct)
    {
        var started = Environment.TickCount64;
        NoeRunResult result;
        try { result = await RunTurnAsync(request, ct).ConfigureAwait(false); }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogError(ex, "Turn failed unexpectedly. Message {Message}, thread {Thread}", request.RunId, request.Thread);
            throw;
        }
        var seconds = (Environment.TickCount64 - started) / 1000;
        if (result.Admission is NoeRunAdmission.Failed || result.Outcome?.Status == NoeRunStatus.Failed)
        {
            var failure = result.Outcome?.Failure;
            _logger.LogWarning(
                "Turn failed after {Seconds} s: {Cause}. Message {Message}, thread {Thread}, provider {Provider}, model {Model}, server {Server}, exit code {ExitCode}: {Reason}",
                seconds, failure?.Cause ?? result.Code, request.RunId, request.Thread, result.ProviderKey ?? request.ProviderKey,
                result.ModelId ?? request.ModelId, failure?.Server ?? "none", (object?)failure?.ExitCode ?? "none", result.Outcome?.ErrorMessage);
        }
        else if (result.Admission != NoeRunAdmission.Busy)
            _logger.LogInformation("Turn {Status} after {Seconds} s. Message {Message}, thread {Thread}, provider {Provider}, model {Model}, {Calls} model calls",
                result.Outcome?.Status.ToString() ?? result.Admission.ToString(), seconds, request.RunId, request.Thread, result.ProviderKey, result.ModelId,
                result.Outcome?.ModelCalls ?? 0);
        return result;
    }

    private async Task<NoeRunResult> RunTurnAsync(NoeRunRequest request, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrEmpty(request.RunId);
        var (slot, busySessionId) = await TryAcquireSlotAsync((request.Workspace, request.Thread), ct).ConfigureAwait(false);
        if (slot is null) return new(NoeRunAdmission.Busy, request.RunId, busySessionId, "session_busy");
        ActiveRun? run = null;
        ConcurrentDictionary<string, Task>? active = null;
        try
        {
            NoeRunResult Fail(string code, NoeRunAdmission admission = NoeRunAdmission.Failed) =>
                new(admission, request.RunId, slot.Session?.SessionId, code);

            if (_suspend.IsCancellationRequested) return Fail("suspended", NoeRunAdmission.Suspended);
            var session = slot.Session is { } cached && cached.Workspace == request.Workspace
                ? cached : store.Load(request.Workspace, request.Thread);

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
                        await viewer.OnRewindAsync(session.RunTextLength, ct).ConfigureAwait(false);
                    // The process ended between the answer and a message that was still waiting for this turn.
                    NoeSteering[] waiting = [.. session.PendingSteering];
                    session.PendingSteering.Clear();
                    await ReturnUnreadAsync(session, waiting, request.Observer, stopped: false).ConfigureAwait(false);
                    if (await FinishPublishAsync(request, ct).ConfigureAwait(false) is { } published) output += "\n\n" + published;
                    return new(NoeRunAdmission.Accepted, request.RunId, session.SessionId, null,
                        new(NoeRunStatus.Completed, output, default, 0), session.ProviderKey, session.ModelId);
                }
            }

            var providers = await ResolveProvidersAsync(request.Workspace, ct).ConfigureAwait(false);
            var (provider, chosen, error) = Select(providers, request.ProviderKey, request.ModelId, session);
            if (error is not null) return Fail(error) with { ProviderKey = provider?.ProviderKey, ProviderName = provider?.DisplayName };

            session ??= store.Create(request.Workspace, request.Thread, provider!.ProviderKey, chosen!);
            SetSlotSession(slot, session);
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
            if (request.Observer is { } viewers) await viewers.OnStartedAsync(run.Cancel.Token).ConfigureAwait(false);

            var botProject = request.BotProject ?? request.ToolContext?.Project;
            var botRoot = botProject is { } project ? BotFilePaths.Resolve(
                Path.GetDirectoryName(store.Root)!, request.Workspace, project) : null;
            using var starting = CancellationTokenSource.CreateLinkedTokenSource(run.Cancel.Token, _suspend.Token);
            var secrets = new ConcurrentBag<string>(providers.Select(p => p.Credential.Value).OfType<string>());
            await using var remote = await OpenRepositoryAsync(request, secrets, publishing: false, starting.Token).ConfigureAwait(false);
            if (remote is not null) remote.HasSteering = () => !unread.IsEmpty;
            var directory = remote?.Directory ?? NoDirectory;
            // The shell checks this again before each command.
            var owner = remote is not null && await request.ToolContext!.AuthorizeAsync(starting.Token).ConfigureAwait(false) is { Role: WorkspaceRole.Owner };
            var shell = !owner || remote is null || Servers is null ? null
                : new Servers.ServerShell(Servers, request.ToolContext!, remote, request.RunId, ProjectSecrets,
                    value => { if (!secrets.Contains(value)) secrets.Add(value); }) { HasSteering = () => !unread.IsEmpty, Used = resumed };
            // An earlier command can still print one.
            if (shell is not null) await shell.LoadSecretsAsync(starting.Token).ConfigureAwait(false);
            var authority = new NoeToolAuthority(directory, request.AllowWrites,
                request.RequireWriteAsync ?? (static _ => Task.CompletedTask),
                secrets, request.WriteScope, request.Delegation, request.ToolContext, botRoot) {
                    Remote = remote, Shell = shell
                };
            var accountPool = Providers.NoeAccountLoadBalancer.ResolvePool(providers, provider, chosen!);
            var context = new NoeRunContext(session, provider.Endpoint(chosen!), provider.Credential,
                SystemPrompt(directory, request.AllowWrites, request.ToolContext is not null, botRoot is not null, request.Delegation is not null, shell?.Prompt(), request.ToolContext is { Command: not null } && request.BotProject is null)
                    + (remote is null ? "" : "\n" + (remote.Publishes ? PublishingPrompt(remote.CanPublish, shell is not null) : FilesPrompt(remote))), authority,
                request.Observer ?? NullAgentObserver.Instance, request.Limits ?? DefaultLimits, run.Steering, request.PinnedMemory,
                request.ReasoningEffort, () => AdoptReadyCompaction(slot, session),
                accountPool, provider.LoadBalanceStrategy, resumed, _suspend.Token);
            _logger.LogInformation("Turn {Event}. Message {Message}, thread {Thread}, provider {Provider}, model {Model}",
                resumed ? "continues after a restart" : "started", request.RunId, request.Thread, provider.ProviderKey, chosen);
            var outcome = await loop.RunAsync(context, [], run.Cancel.Token).ConfigureAwait(false);
            if (outcome.Status == NoeRunStatus.Suspended)
                return new(NoeRunAdmission.Suspended, request.RunId, session.SessionId, "suspended", outcome, provider.ProviderKey, chosen);
            if (outcome.Status == NoeRunStatus.Cancelled && shell is not null)
            {
                using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(20));
                try { await shell.StopRunAsync(limit.Token).ConfigureAwait(false); }
                catch (OperationCanceledException) { _logger.LogWarning("Could not stop the commands of run {RunId} in time", request.RunId); }
            }
            if (outcome.Status == NoeRunStatus.Completed && remote is not null &&
                await remote.PublishRemainingAsync(run.Cancel.Token).ConfigureAwait(false) is { } status)
            {
                await context.Observer.OnTextDeltaAsync("\n\n" + status, run.Cancel.Token).ConfigureAwait(false);
                outcome = outcome with { Output = outcome.Output + "\n\n" + status };
            }
            if (outcome.Status is NoeRunStatus.Completed or NoeRunStatus.BudgetExceeded)
                ScheduleCompaction(slot, context);
            if (outcome.Status == NoeRunStatus.Failed)
                outcome = outcome with { ErrorMessage = WithoutSecrets(outcome.ErrorMessage, secrets) };
            return new(NoeRunAdmission.Accepted, request.RunId, session.SessionId, outcome.Status switch
            {
                NoeRunStatus.Completed => null,
                NoeRunStatus.Cancelled => "cancelled",
                NoeRunStatus.BudgetExceeded => "budget_exceeded",
                _ => outcome.Error?.ToString() ?? "failed",
            }, outcome, provider.ProviderKey, chosen, provider.DisplayName);
        }
        catch (InvalidDataException ex)
        {
            _logger.LogError(ex, "The journal of thread {Thread} cannot be read", request.Thread);
            return new(NoeRunAdmission.Failed, request.RunId, null, "journal_corrupt");
        }
        catch (Agents.Servers.RepositoryUnavailableException ex)
        {
            // Stopping this host can end the connection before the run hears about it.
            if (_suspend.IsCancellationRequested)
                return new(NoeRunAdmission.Suspended, request.RunId, slot.Session?.SessionId, "suspended");
            _logger.LogWarning(ex, "Native agent run {RunId} could not open its repository", request.RunId);
            return new(NoeRunAdmission.Failed, request.RunId, slot.Session?.SessionId, RepositoryUnavailable);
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
                List<NoeSteering> late = [];
                lock (run)
                {
                    run.Closed = true;
                    slot.Run = null;
                    while (run.Steering.TryDequeue(out var steer)) late.Add(steer);
                }
                // A suspended run finds its unread steering in the journal, unless it had answered already.
                if (late.Count > 0 && slot.Session is { } current && (!_suspend.IsCancellationRequested || current.CompletedOutput is not null))
                    await ReturnUnreadAsync(current, late, request.Observer, run.Cancel.IsCancellationRequested).ConfigureAwait(false);
                active?.TryRemove(run.Id, out _);
                run.Cancel.Dispose();
                run.Done.TrySetResult();
            }
            Volatile.Write(ref slot.LastUsed, Interlocked.Increment(ref _accessSequence));
            slot.Gate.Release();
            TrimCachedSessions(slot);
        }
    }

    /// <summary>
    /// Messages that reached a turn after its last step, for example while it published. Each starts a turn of its own.
    /// After a stop nothing starts by itself, so they stay in the history for the next turn.
    /// </summary>
    private async Task ReturnUnreadAsync(NoeAgentSession session, IReadOnlyList<NoeSteering> unread, INoeAgentObserver? observer, bool stopped)
    {
        foreach (var steer in unread)
        {
            var returned = false;
            try { returned = observer is not null && await observer.OnUnreadAsync(steer.Message, stopped, CancellationToken.None).ConfigureAwait(false); }
            catch (Exception e) when (e is not OutOfMemoryException) { _logger.LogWarning(e, "Could not start a turn for message {Message}", steer.Message); }
            try
            {
                if (returned) store.ReturnSteering(session);
                else store.AppendSteering(session, [steer]);
            }
            catch (IOException e) { _logger.LogWarning(e, "Could not keep a late steer"); }
        }
    }

    /// <summary>
    /// Stop every run so that the next process can continue it: model streams end now, a running tool gets until
    /// <paramref name="grace"/> to finish, and new runs are refused.
    /// </summary>
    public async Task SuspendAsync(TimeSpan grace, CancellationToken ct = default)
    {
        await _suspend.CancelAsync().ConfigureAwait(false);
        var running = _active.Values.SelectMany(runs => runs.Values).ToArray();
        if (running.Length == 0) return;
        try { await Task.WhenAll(running).WaitAsync(grace, ct).ConfigureAwait(false); }
        catch (TimeoutException) { }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        var unfinished = running.Count(run => !run.IsCompleted);
        _logger.LogInformation("Suspended {Count} agent runs for the restart; {Unfinished} did not stop in time",
            running.Length - unfinished, unfinished);
    }

    /// <summary>
    /// Open the project files on a server. Null for a run without a project. The pool gives a server time to connect again,
    /// which a turn that continues after a restart needs.
    /// </summary>
    /// <param name="publishing">Only for a project that publishes itself.</param>
    private async Task<Servers.ServerRepository?> OpenRepositoryAsync(NoeRunRequest request, IReadOnlyCollection<string> secrets, bool publishing, CancellationToken ct) =>
        Servers is { } pool && request.ToolContext is { } tools && tools.Workspace == request.Workspace
            ? await Agents.Servers.ServerRepository.OpenAsync(pool, publishing ? null : Checkouts, Path.GetDirectoryName(store.Root)!, tools, request.WriteScope, secrets, ct).ConfigureAwait(false)
            : null;

    /// <summary>
    /// The answer is journaled before the remaining edits are published. Publish them if a restart came in between.
    /// Doing it twice is harmless, and a failure keeps the edits for the next turn.
    /// </summary>
    private async Task<string?> FinishPublishAsync(NoeRunRequest request, CancellationToken ct)
    {
        if (!request.AllowWrites) return null;
        using var live = CancellationTokenSource.CreateLinkedTokenSource(ct, _suspend.Token);
        try
        {
            var secrets = (await ResolveProvidersAsync(request.Workspace, live.Token).ConfigureAwait(false)).Select(p => p.Credential.Value).OfType<string>().ToArray();
            await using var remote = await OpenRepositoryAsync(request, secrets, publishing: true, live.Token).ConfigureAwait(false);
            if (remote is null) return null;
            var status = await remote.PublishRemainingAsync(live.Token).ConfigureAwait(false);
            if (status is not null && request.Observer is { } observer) await observer.OnTextDeltaAsync("\n\n" + status, ct).ConfigureAwait(false);
            return status;
        }
        catch (Exception ex) when (ex is Agents.Servers.RepositoryUnavailableException or InvalidOperationException)
        {
            _logger.LogWarning(ex, "Run {RunId} finished, but its remaining edits could not be published", request.RunId);
            return null;
        }
    }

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
    public bool Steer(ThreadId thread, NoeAgentTarget target, string text, string? message = null)
    {
        if (string.IsNullOrWhiteSpace(text) || target.RunId is null) return false;
        if (FindSlot(thread, target.SessionId) is not { Run: { } run, Session: { } session } ||
            run.Id != target.RunId || session.SessionId != target.SessionId) return false;
        lock (run)
        {
            if (run.Closed) return false;
            try { store.QueueSteering(session, new(text, message)); }
            catch (IOException e) { _logger.LogWarning(e, "Could not journal steering"); }
            run.Steering.Enqueue(new(text, message));
            run.Delegation?.Wake();
            return true;
        }
    }

    /// <summary>
    /// Steering that arrives while a restart has the run suspended. The journal keeps it, so the run reads it when it
    /// continues.
    /// </summary>
    public bool SteerSuspended(WorkspaceId workspace, ThreadId thread, NoeAgentTarget target, string text, string? message = null)
    {
        if (string.IsNullOrWhiteSpace(text) || target.RunId is null) return false;
        ThreadSlot? slot;
        while (true)
        {
            slot = _threads.GetOrAdd((workspace, thread), static _ => new ThreadSlot());
            lock (slot)
            {
                if (Volatile.Read(ref slot.Evicted)) continue;
                if (!slot.Gate.Wait(0)) return false;
                Volatile.Write(ref slot.LastUsed, Interlocked.Increment(ref _accessSequence));
                break;
            }
        }
        try
        {
            // A cached session in a running process belongs to a run that ended. Only a restart leaves one open.
            if (slot.Session is not null && !_suspend.IsCancellationRequested) return false;
            var session = slot.Session ?? store.Load(workspace, thread);
            if (session is null || session.SessionId != target.SessionId || session.LastRunId != target.RunId ||
                session.CompletedOutput is not null) return false;
            store.QueueSteering(session, new(text, message));
            session.PendingSteering.Add(new(text, message));
            SetSlotSession(slot, session);
            return true;
        }
        catch (Exception e) when (e is IOException or InvalidDataException) { return false; }
        finally
        {
            Volatile.Write(ref slot.LastUsed, Interlocked.Increment(ref _accessSequence));
            slot.Gate.Release();
            TrimCachedSessions(slot);
        }
    }

    /// <summary>Cancel the exact running run and wait until its journal is consistent.</summary>
    public async Task<bool> InterruptAsync(ThreadId thread, NoeAgentTarget target, CancellationToken ct)
    {
        if (target.RunId is null || FindSlot(thread, target.SessionId) is not { Run: { } run, Session: { } session } ||
            run.Id != target.RunId || session.SessionId != target.SessionId) return false;
        try { await run.Cancel.CancelAsync().ConfigureAwait(false); }
        catch (ObjectDisposedException) { }
        await run.Done.Task.WaitAsync(ct).ConfigureAwait(false);
        return true;
    }

    /// <summary>Compact an idle thread now, optionally only above the watermark.</summary>
    public async Task<bool> CompactAsync(WorkspaceId workspace, ThreadId thread, NoeAgentTarget? target, bool onlyIfNeeded,
        string? pinnedMemory, CancellationToken ct)
    {
        var (slot, _) = await TryAcquireSlotAsync((workspace, thread), ct).ConfigureAwait(false);
        if (slot is null) return false;
        NoeRunContext? context = null;
        NoeAgentCompactor.Snapshot? snapshot = null;
        Task<bool>? existing = null;
        var pinnedInFlight = false;
        try
        {
            var session = slot.Session ?? store.Load(workspace, thread);
            if (session is null || target is not null && (target.SessionId != session.SessionId || target.RunId is not null))
                return false;
            SetSlotSession(slot, session);
            if (onlyIfNeeded && slot.Compaction is { } pending)
                existing = pending.Adoption.Task;
            else
            {
                if (onlyIfNeeded && !compactor.ShouldCompact(session, session.ModelId)) return false;
                var providers = await ResolveProvidersAsync(workspace, ct).ConfigureAwait(false);
                var (provider, chosen, error) = Select(providers, session.ProviderKey, session.ModelId, session);
                if (error is not null) return false;
                var accountPool = Providers.NoeAccountLoadBalancer.ResolvePool(providers, provider!, chosen!);
                context = new(session, provider!.Endpoint(chosen!), provider.Credential,
                    SystemPrompt(NoDirectory, false), NoeToolAuthority.ReadOnly(NoDirectory),
                    NullAgentObserver.Instance, new(), PinnedMemory: pinnedMemory,
                    AccountPool: accountPool, LoadBalanceStrategy: provider.LoadBalanceStrategy);
                snapshot = compactor.Capture(context);
                if (snapshot is not null)
                {
                    Interlocked.Increment(ref slot.InFlight);
                    pinnedInFlight = true;
                }
            }
        }
        finally { slot.Gate.Release(); }

        if (existing is not null) return await existing.WaitAsync(ct).ConfigureAwait(false);
        if (context is null || snapshot is null) return false;
        try
        {
            using var live = CancellationTokenSource.CreateLinkedTokenSource(ct, _suspend.Token);
            var prepared = await compactor.PrepareAsync(context, snapshot, live.Token).ConfigureAwait(false);
            await slot.Gate.WaitAsync(ct).ConfigureAwait(false);
            try { return slot.Session == context.Session && compactor.TryAdopt(context.Session, prepared); }
            finally { slot.Gate.Release(); }
        }
        catch (NoeModelException e)
        {
            _logger.LogWarning("Native compaction failed ({Kind})", e.Kind);
            return false;
        }
        finally
        {
            if (pinnedInFlight)
            {
                Interlocked.Decrement(ref slot.InFlight);
            }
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
            var prepared = await compactor.PrepareAsync(context, snapshot, cancellation.Token).ConfigureAwait(false);
            if (prepared.Usage != default)
                await context.Observer.OnUsageAsync(context.Endpoint.ModelId, prepared.Usage, cancellation.Token).ConfigureAwait(false);
            return prepared;
        });
        var pending = new BackgroundCompaction(preparation, cancellation);
        slot.Compaction = pending;
        Interlocked.Increment(ref _activeCompactions);
        Interlocked.Increment(ref slot.InFlight);
        _ = AdoptWhenIdleAsync(slot, context.Session, pending);
    }

    private async Task AdoptWhenIdleAsync(ThreadSlot slot, NoeAgentSession session, BackgroundCompaction pending)
    {
        try
        {
            try { await pending.Preparation.ConfigureAwait(false); }
            catch { /* Adoption observes and reports preparation failures. */ }
            try
            {
                await slot.Gate.WaitAsync().ConfigureAwait(false);
            }
            catch (ObjectDisposedException)
            {
                return;
            }
            try
            {
                if (slot.Compaction == pending && slot.Session == session)
                    AdoptReadyCompaction(slot, session);
            }
            finally { slot.Gate.Release(); }
        }
        finally
        {
            Interlocked.Decrement(ref slot.InFlight);
            Interlocked.Decrement(ref _activeCompactions);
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
        _sessionsById.TryGetValue(sessionId, out var slot) && slot.Session?.Thread == thread ? slot : null;

    private void SetSlotSession(ThreadSlot slot, NoeAgentSession? session)
    {
        var previous = slot.Session;
        if (ReferenceEquals(previous, session))
        {
            return;
        }

        if (previous is not null)
        {
            _sessionsById.TryRemove(KeyValuePair.Create(previous.SessionId, slot));
        }

        slot.Session = session;
        if (session is not null)
        {
            _sessionsById[session.SessionId] = slot;
        }
    }

    private ValueTask<(ThreadSlot? Slot, string? BusySessionId)> TryAcquireSlotAsync(
        (WorkspaceId Workspace, ThreadId Thread) key, CancellationToken ct)
    {
        if (ct.IsCancellationRequested)
        {
            return ValueTask.FromCanceled<(ThreadSlot? Slot, string? BusySessionId)>(ct);
        }

        while (true)
        {
            var slot = _threads.GetOrAdd(key, static _ => new ThreadSlot());
            lock (slot)
            {
                if (Volatile.Read(ref slot.Evicted))
                {
                    continue;
                }

                if (!slot.Gate.Wait(0))
                {
                    return ValueTask.FromResult<(ThreadSlot? Slot, string? BusySessionId)>((null, slot.Session?.SessionId));
                }

                Volatile.Write(ref slot.LastUsed, Interlocked.Increment(ref _accessSequence));
                return ValueTask.FromResult<(ThreadSlot? Slot, string? BusySessionId)>((slot, null));
            }
        }
    }

    /// <summary>Forget cached sessions for an idle thread. Their journals stay for replay.</summary>
    public bool Detach(ThreadId thread, WorkspaceId? workspace = null)
    {
        if (workspace is { } owner)
        {
            return !_threads.TryGetValue((owner, thread), out var single) || TryDetachSlot(single);
        }

        foreach (var entry in _threads)
        {
            if (entry.Key.Thread != thread) continue;
            if (!TryDetachSlot(entry.Value)) return false;
        }
        return true;
    }

    private bool TryDetachSlot(ThreadSlot slot)
    {
        lock (slot)
        {
            if (Volatile.Read(ref slot.Evicted)) return true;
            if (!slot.Gate.Wait(0)) return false;
            try
            {
                try { slot.Compaction?.Cancellation.Cancel(); }
                catch (ObjectDisposedException) { }
                slot.Compaction = null;
                SetSlotSession(slot, null);
                return true;
            }
            finally
            {
                slot.Gate.Release();
            }
        }
    }

    /// <summary>Keep at most <see cref="MaxCachedSessions"/> idle thread slots in memory; the rest reload from disk.</summary>
    public int MaxCachedSessions { get; init; } = 256;

    private void TrimCachedSessions(ThreadSlot keep)
    {
        var limit = Math.Max(0, MaxCachedSessions);
        var excess = _threads.Count - limit;
        if (excess <= 0) return;

        // Collect eviction candidates ordered oldest-first only when actually over capacity.
        var candidates = new List<((WorkspaceId Workspace, ThreadId Thread) Key, ThreadSlot Slot, long LastUsed)>(excess + 8);
        foreach (var (key, slot) in _threads)
        {
            if (slot == keep || Volatile.Read(ref slot.Evicted) || Volatile.Read(ref slot.Run) is not null ||
                slot.Compaction is not null || Volatile.Read(ref slot.InFlight) > 0)
            {
                continue;
            }

            candidates.Add((key, slot, Volatile.Read(ref slot.LastUsed)));
        }

        candidates.Sort(static (a, b) => a.LastUsed.CompareTo(b.LastUsed));

        foreach (var (key, slot, _) in candidates)
        {
            if (excess <= 0) return;
            lock (slot)
            {
                if (Volatile.Read(ref slot.Evicted) || !slot.Gate.Wait(0)) continue;
                try
                {
                    if (slot.Run is null && slot.Compaction is null && Volatile.Read(ref slot.InFlight) == 0)
                    {
                        Volatile.Write(ref slot.Evicted, true);
                        _threads.TryRemove(KeyValuePair.Create(key, slot));
                        SetSlotSession(slot, null);
                        excess--;
                    }
                }
                finally
                {
                    slot.Gate.Release();
                }
            }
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
        if (_active.TryGetValue(workspace, out var runs)) await Task.WhenAll(runs.Values.ToArray()).ConfigureAwait(false);
        if (Volatile.Read(ref _activeCompactions) == 0) return;
        foreach (var entry in _threads)
        {
            if (entry.Key.Workspace != workspace || entry.Value.Compaction is not { } pending) continue;
            try { await pending.Cancellation.CancelAsync().ConfigureAwait(false); }
            catch (ObjectDisposedException) { }
        }
    }

    public void Dispose()
    {
        foreach (var (key, slot) in _threads)
        {
            if (!_threads.TryRemove(KeyValuePair.Create(key, slot))) continue;
            lock (slot)
            {
                Volatile.Write(ref slot.Evicted, true);
            }
            SetSlotSession(slot, null);
        }
        _sessionsById.Clear();
        _suspend.Dispose();
    }
}
