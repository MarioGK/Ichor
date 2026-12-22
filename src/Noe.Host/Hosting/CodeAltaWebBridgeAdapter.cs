using System.Runtime.CompilerServices;
using System.Text.Json;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Providers;
using Noe.CodeAlta.Bridge;
using Noe.Compaction.Transfer;
using Noe.Contracts.Providers;
using Noe.Execution.Admission;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Secrets.Service;
using Noe.Web.Middleware;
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
        using var lease = await teams.TryGetConfiguredHostAsync(workspace, ct).ConfigureAwait(false);
        return lease?.Readiness.ChatReady == true;
    }

    private const string MissingWorkspaceProvider = "Add a model provider under Settings → Models.";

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
        using var lease = await teams.TryGetConfiguredHostAsync(workspace, ct).ConfigureAwait(false);
        if (lease is null) return new(false, MissingWorkspaceProvider);
        var team = lease.Readiness;
        if (!team.ChatReady) return new(false, TeamSummary(team));
        var session = await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(thread, ct).ConfigureAwait(false);
        if (session is not null && !team.ConfiguredProviders.Contains(session.ProviderId))
            return new(false, "The CodeAlta provider for this thread is no longer configured.");

        // Only bootstrap a persisted local UI thread. The transfer store never replaces ownership history.
        await transfers.BootstrapOwnershipAsync(new(thread, node.PeerId, OwnerEpoch.New()), authority.CurrentTerm,
            DateTimeOffset.UtcNow, ct).ConfigureAwait(false);
        var epoch = await RuntimeControlHelpers.CurrentEpochAsync(services, ownership, thread, ct).ConfigureAwait(false);
        var decision = await Dispatcher.RunPromptAsync(new(thread, epoch, request.Text,
            ProviderId: session?.ProviderId ?? team.DefaultProvider, CommandId: new(request.MessageId)), ct).ConfigureAwait(false);
        return new(decision.Accepted, decision.Reason, decision.CommandId.Value);
    }

    public Task<bool> ControlThreadAsync(LiveControlActor actor, string threadId, string action, string? text, CancellationToken ct) =>
        RuntimeControlHelpers.ControlThreadAsync(
            services,
            live,
            ownership,
            actor,
            threadId,
            action,
            text,
            getTargetAsync: async (thread, token) =>
                GetWorkspaceId(thread) is null ? null : (await Dispatcher.GetStateAsync(thread, token).ConfigureAwait(false))?.Target,
            getRunId: static target => target.RunId,
            serializePayload: static (target, steerText) =>
                JsonSerializer.Serialize(new CodeAltaCommandPayload(Text: steerText, Target: target), NoeJsonConventions.Options),
            isIdleAsync: async (thread, token) =>
                (await Dispatcher.GetStateAsync(thread, token).ConfigureAwait(false)) is { Target.RunId: null, Transitioning: false, QueueDraining: false },
            ct);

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
                await transcript.AppendAssistantDeltaAsync(thread, message, delta.Text, ct).ConfigureAwait(false);
                break;
            case ProviderEvent.ReasoningDelta when !turn.Thinking:
                turn.Thinking = true;
                await transcript.RecordToolAsync(thread, "CodeAlta", "Thinking", ct).ConfigureAwait(false);
                break;
            case ProviderEvent.ToolCallStarted tool:
                await transcript.RecordToolAsync(thread, tool.ToolName, "Started", ct).ConfigureAwait(false);
                break;
            case ProviderEvent.ToolCallCompleted tool:
                await transcript.RecordToolAsync(thread, item.Event.Text ?? "Tool", tool.Outcome.ToString(), ct).ConfigureAwait(false);
                break;
            case ProviderEvent.UsageUpdated update:
                // Updates are cumulative within a run. The live store sums individual operations.
                var used = update.Usage;
                var prior = turn.LastUsage is { } last && last.RunId == update.RunId ? last.Usage : default;
                await transcript.RecordUsageAsync(thread, item.Event.Usage?.Model ?? item.Session.InstanceId.Value,
                    used.Input + used.CacheRead + used.CacheWrite - prior.Input - prior.CacheRead - prior.CacheWrite,
                    used.Output - prior.Output, used.CacheRead - prior.CacheRead, used.CostUsd - prior.CostUsd, ct).ConfigureAwait(false);
                turn.LastUsage = update;
                break;
            case ProviderEvent.TurnFailed when !turn.Finished:
            case null when item.Event.Kind == "error" && !turn.Finished:
                var failure = item.Event.Detail switch
                {
                    "Auth" => "CodeAlta authentication failed. Check the provider API key or sign in again.",
                    "RateLimited" or "QuotaExhausted" => "The provider rate limit or quota was reached. Try again later.",
                    "workspace_missing" or "thread_workspace_mismatch" => "The workspace for this thread is unavailable.",
                    _ => "CodeAlta could not complete this turn. Try again or choose another model. The administrator can see the cause under Settings → Logs."
                };
                await transcript.RecordErrorAsync(thread, failure, ct).ConfigureAwait(false);
                turn.Finished = true;
                break;
        }
    }

    public async ValueTask OnTurnSettledAsync(ProviderSession session, CommandId commandId, CancellationToken ct)
    {
        if (!_turns.TryGetValue(session, out var turn) || !turn.Live || turn.Finished) return;
        await transcript.CompleteAssistantMessageAsync(session.ThreadId.Value, commandId.Value, ct: ct).ConfigureAwait(false);
        turn.Finished = true;
    }

    public Task<LiveRuntimeReadiness> CheckAsync(CancellationToken ct = default) =>
        RuntimeControlHelpers.CheckReadinessAsync(
            services,
            mesh,
            vault,
            store,
            IsConfigured,
            StatusSummary,
            ct);
}
