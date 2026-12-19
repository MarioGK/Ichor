using System.Runtime.CompilerServices;
using System.Text.Json;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.CodeAlta.Bridge;
using Noe.Compaction.Transfer;
using Noe.Contracts.Providers;
using Noe.Execution.Admission;
using Noe.GitHub.Ingress;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Sandboxes.Agent37;
using Noe.Secrets.Service;
using Noe.Web.Middleware;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Projections.Live;

namespace Noe.Host.Hosting;

/// <summary>Connect live web threads to Noe's fenced command outbox and the CodeAlta event pump.</summary>
public sealed class CodeAltaWebBridgeAdapter(
    CodeAltaRuntimeHostedService runtime,
    SqliteLiveWorkspaceStore store,
    LiveWorkspaceMutator live,
    CodeAltaTeamRuntimePool teams,
    INoeLiveTranscriptRecorder transcript,
    IVaultHealthProbe vault,
    IMeshProvider mesh,
    NoeNodeIdentity node,
    IAuthorityLog authority,
    ITransferStore transfers,
    IThreadOwnershipProvider ownership,
    IServiceProvider services)
    : INoeLiveChatDispatcher, IWorkspaceChatReadiness, ILiveSessionEventObserver, INoeRuntimeReadinessProvider, ICodeAltaWorkspaceResolver
{
    internal static void Register(IServiceCollection services)
    {
        services.AddSingleton<CodeAltaWebBridgeAdapter>();
        services.AddSingleton<INoeLiveChatDispatcher>(sp => sp.GetRequiredService<CodeAltaWebBridgeAdapter>());
        services.AddSingleton<ILiveSessionEventObserver>(sp => sp.GetRequiredService<CodeAltaWebBridgeAdapter>());
        services.AddSingleton<INoeRuntimeReadinessProvider>(sp => sp.GetRequiredService<CodeAltaWebBridgeAdapter>());
        services.AddSingleton<ICodeAltaWorkspaceResolver>(sp => sp.GetRequiredService<CodeAltaWebBridgeAdapter>());
    }

    // The dispatcher owns the pump which subscribes this observer. Resolve it only on submission.
    private CodeAltaSessionDispatcher Dispatcher => services.GetRequiredService<CodeAltaSessionDispatcher>();

    // Synchronous UI checks must not start a host. The async command path always checks the
    // persisted thread's workspace, including when there is no HTTP context (outbox, Blazor).
    private (bool Configured, string Summary) Status()
    {
        var workspace = services.GetService<IHttpContextAccessor>()?.HttpContext?.GetNoePrincipal()?.WorkspaceId;
        if (workspace is { } team)
        {
            if (teams.CurrentReadiness(team) is { } current)
                return (current.ChatReady, TeamSummary(current));
            return live.HasTeamProviders(team)
                ? (true, "Provider readiness is checked for this workspace before dispatch.")
                : (false, MissingWorkspaceProvider);
        }

        var global = runtime.GetReadiness();
        if (!global.ChatReady && live.HasTeamProviders(null))
            return (true, "Workspace providers are configured. Readiness is checked for each workspace.");
        return (global.ChatReady, GlobalSummary(global));
    }

    public bool IsConfigured => Status().Configured;
    public string StatusSummary => Status().Summary;

    public async Task<bool> IsConfiguredAsync(WorkspaceId workspace, CancellationToken ct)
    {
        using var lease = await teams.TryGetConfiguredHostAsync(workspace, ct);
        return lease?.Readiness.ChatReady == true;
    }

    private const string MissingWorkspaceProvider = "Add a model provider under Settings → Team & Models.";

    private static string TeamSummary(CodeAltaTeamReadiness ready) => ready.ChatReady
        ? $"CodeAlta configured for team provider {ready.DefaultProvider} ({ready.DefaultModel})."
        : "CodeAlta has no usable team model. Check team provider settings and sign-in.";

    private static string GlobalSummary(CodeAltaReadiness readiness) => readiness switch
    {
        { Started: false } => "CodeAlta is not running.",
        { ConfiguredProviders.Count: 0 } => "No CodeAlta provider configured. Add a provider key in the vault or environment and restart.",
        { ChatReady: false } => "CodeAlta has no usable default model. Check provider sign-in, NOE_DEFAULT_PROVIDER and NOE_DEFAULT_MODEL.",
        var ready => $"CodeAlta configured for {ready.DefaultProvider} ({ready.DefaultModel}).",
    };

    public WorkspaceId? GetWorkspaceId(ThreadId thread) => live.ThreadWorkspace(thread);

    public string? GetWorkingDirectory(ThreadId thread) =>
        store.TryGetThreadRepository(thread, out var path) ? path : null;

    public async Task<LiveChatDispatchResult> DispatchUserMessageAsync(LiveChatTurnRequest request, CancellationToken ct)
    {
        var thread = new ThreadId(request.ThreadId);
        if (GetWorkspaceId(thread) is not { } workspace || workspace.Value != request.WorkspaceId ||
            !store.TryGetThreadRepository(thread, out var repo) || repo != request.RepoPath
            || repo is not null && !Directory.Exists(repo))
            return new(false, "Thread workspace unavailable.");
        using var lease = await teams.TryGetConfiguredHostAsync(workspace, ct);
        if (lease is null) return new(false, MissingWorkspaceProvider);
        var team = lease.Readiness;
        if (!team.ChatReady) return new(false, TeamSummary(team));
        var session = await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(thread, ct);
        if (session is not null && !team.ConfiguredProviders.Contains(session.ProviderId))
            return new(false, "The CodeAlta provider for this thread is no longer configured.");

        // Only bootstrap a persisted local UI thread. The transfer store never replaces ownership history.
        await transfers.BootstrapOwnershipAsync(new(thread, node.PeerId, OwnerEpoch.New()), authority.CurrentTerm,
            DateTimeOffset.UtcNow, ct);
        var epoch = await CurrentEpochAsync(thread, ct);
        var decision = await Dispatcher.RunPromptAsync(new(thread, epoch, request.Text,
            ProviderId: session?.ProviderId ?? team.DefaultProvider, CommandId: new(request.MessageId)), ct);
        return new(decision.Accepted, decision.Reason, decision.CommandId.Value);
    }

    private ValueTask<OwnerEpoch> CurrentEpochAsync(ThreadId thread, CancellationToken ct) =>
        services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            ValueTask.FromResult(ownership.GetOwnership(unit, thread).OwnerEpoch), ct);

    public async Task<bool> ControlThreadAsync(LiveControlActor actor, string threadId, string action, string? text, CancellationToken ct)
    {
        var thread = new ThreadId(threadId);
        var viewer = await live.ResolveControlActorAsync(actor, thread, ct);
        if (viewer is null) return false;
        var kind = action switch
        {
            "steer" when !string.IsNullOrWhiteSpace(text) => ThreadCommandKind.Steer,
            "interrupt" or "cancel" => ThreadCommandKind.Interrupt,
            "compact" => ThreadCommandKind.Compact,
            _ => (ThreadCommandKind?)null,
        };
        if (kind is null || GetWorkspaceId(thread) is null || (await Dispatcher.GetStateAsync(thread, ct))?.Target is not { } target)
            return false;
        if ((kind == ThreadCommandKind.Compact) != (target.RunId is null)) return false;

        var delivery = kind switch
        {
            ThreadCommandKind.Steer => DeliveryMode.Steer,
            ThreadCommandKind.Interrupt => DeliveryMode.Interrupt,
            _ => DeliveryMode.Queue,
        };
        var payload = new CodeAltaCommandPayload(Text: text, Target: target);
        var command = ThreadCommand.Create(CommandId.New(), thread, await CurrentEpochAsync(thread, ct), kind.Value,
            delivery, true, JsonSerializer.Serialize(payload, NoeJsonConventions.Options), DateTimeOffset.UtcNow);
        var admission = services.GetRequiredService<ICommandAdmissionService>();
        var decision = await admission.AdmitAsync(command, ct);
        if (!decision.Accepted) return false;
        live.AuditControl(viewer, thread, action);
        if (kind != ThreadCommandKind.Interrupt) return true;

        // Takeover must wait for this exact command's settled receipt, including the actor's target check.
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct);
        wait.CancelAfter(TimeSpan.FromSeconds(15));
        try
        {
            while (true)
            {
                var receipt = await admission.GetReceiptAsync(command.CommandId, wait.Token);
                if (receipt?.ResultJson is { } json)
                {
                    var result = JsonSerializer.Deserialize<SessionBridgeResult>(json, NoeJsonConventions.Options);
                    return result is { Status: SessionBridgeStatus.Accepted } && result.RunId == target.RunId &&
                        (await Dispatcher.GetStateAsync(thread, wait.Token)) is { Target.RunId: null, Transitioning: false, QueueDraining: false };
                }
                await Task.Delay(50, wait.Token);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return false; }
    }

    // One session object per pump subscription. Branches without a web thread stay in the execution journal.
    private sealed class Turn(bool live)
    {
        public bool Live => live;
        public bool Thinking;
        public bool Finished;
        public ProviderEvent.UsageUpdated? LastUsage;
    }

    private readonly ConditionalWeakTable<ProviderSession, Turn> _turns = new();

    public async ValueTask OnEventAsync(LiveSessionEvent item, CancellationToken ct)
    {
        var turn = _turns.GetValue(item.Session, s => new(store.TryGetThreadRepository(s.ThreadId, out _)));
        if (!turn.Live) return;
        string thread = item.Session.ThreadId.Value;
        // The pump normalizes completion-only output and removes echoes, even when the final item ID changes.
        string message = item.CommandId.Value;
        switch (item.ProviderEvent)
        {
            case ProviderEvent.TextDelta delta:
                await transcript.AppendAssistantDeltaAsync(thread, message, delta.Text, ct);
                break;
            case ProviderEvent.ReasoningDelta when !turn.Thinking:
                turn.Thinking = true;
                await transcript.RecordToolAsync(thread, "CodeAlta", "Thinking", ct);
                break;
            case ProviderEvent.ToolCallStarted tool:
                await transcript.RecordToolAsync(thread, tool.ToolName, "Started", ct);
                break;
            case ProviderEvent.ToolCallCompleted tool:
                await transcript.RecordToolAsync(thread, item.Event.Text ?? "Tool", tool.Outcome.ToString(), ct);
                break;
            case ProviderEvent.UsageUpdated update:
                // Updates are cumulative within a run. The live store sums individual operations.
                var used = update.Usage;
                var prior = turn.LastUsage is { } last && last.RunId == update.RunId ? last.Usage : default;
                await transcript.RecordUsageAsync(thread, item.Event.Usage?.Model ?? item.Session.InstanceId.Value,
                    used.Input + used.CacheRead + used.CacheWrite - prior.Input - prior.CacheRead - prior.CacheWrite,
                    used.Output - prior.Output, used.CacheRead - prior.CacheRead, used.CostUsd - prior.CostUsd, ct);
                turn.LastUsage = update;
                break;
            case ProviderEvent.TurnFailed when !turn.Finished:
            case null when item.Event.Kind == "error" && !turn.Finished:
                var failure = item.Event.Detail switch
                {
                    "Auth" => "CodeAlta authentication failed. Check the provider API key or sign in again.",
                    "RateLimited" or "QuotaExhausted" => "The provider rate limit or quota was reached. Try again later.",
                    "workspace_missing" or "thread_workspace_mismatch" => "The workspace for this thread is unavailable.",
                    _ => "CodeAlta could not complete this turn. Check the provider credentials and model, then try again."
                };
                await transcript.RecordErrorAsync(thread, failure, ct);
                turn.Finished = true;
                break;
        }
    }

    public async ValueTask OnTurnSettledAsync(ProviderSession session, CommandId commandId, CancellationToken ct)
    {
        if (!_turns.TryGetValue(session, out var turn) || !turn.Live || turn.Finished) return;
        await transcript.CompleteAssistantMessageAsync(session.ThreadId.Value, commandId.Value, ct: ct);
        turn.Finished = true;
    }

    public async Task<LiveRuntimeReadiness> CheckAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(4));
        async Task<bool> Probe(Func<CancellationToken, Task<bool>> check)
        {
            try { return await check(timeout.Token).WaitAsync(timeout.Token); }
            catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested) { return false; }
        }

        var netBird = Probe(async token => mesh.Name == "netbird" && (await mesh.GetStatusAsync(token)).Connected);
        var image = Probe(async token => services.GetService<ISandboxSnapshotPipeline>() is { } pipeline
            && (await pipeline.ListSnapshotsAsync(null, token)).Any(s => s.CredentialFreeVerified));
        var agentConfigured = services.GetService<Agent37ClientOptions>() is { } agentOptions &&
            await Probe(_ => Task.FromResult(!string.IsNullOrWhiteSpace(agentOptions.ApiKeyProvider?.Invoke())));
        var agent = Probe(async token => agentConfigured &&
            await services.GetRequiredService<Agent37ManagementClient>().ListInstancesAsync(token) is not null);
        var gitHubConfigured = services.GetService<GitHubAppClientOptions>()?.AppId is { Length: > 0 } &&
            await Probe(async token => !string.IsNullOrWhiteSpace(
                await services.GetRequiredService<IGitHubAppPrivateKeySource>().GetPrivateKeyPemAsync(token)));
        var github = Probe(async token => gitHubConfigured &&
            await services.GetRequiredService<IGitHubHookDeliveryApi>().ListHookDeliveriesAsync(null, 1, token) is not null);

        static string Status(bool configured, bool verified) =>
            verified ? "verified" : configured ? "configured (verification failed)" : "not configured";

        var checks = new OnboardingReadiness(NetBird: await netBird, Vault: vault.IsReady, Agent37: await agent,
            GitHub: await github, Sqlite: store.IsReady(), GoldenImage: await image);
        return new(checks, IsConfigured, $"{StatusSummary} Agent 37 inventory {Status(agentConfigured, checks.Agent37)}. " +
            $"GitHub delivery API {Status(gitHubConfigured, checks.GitHub)}.");
    }
}
