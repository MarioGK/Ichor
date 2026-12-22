using System.Text.Json;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Providers;
using Noe.Compaction.Transfer;
using Noe.Contracts.Providers;
using Noe.Execution.Admission;
using Noe.Host.Hosting;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Secrets.Service;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

/// <summary>Connect live web threads to the fenced command outbox and the native agent engine.</summary>
public sealed class NoeAgentChatAdapter(
    NoeAgentEngine engine,
    NoeAgentSessionDispatcher dispatcher,
    INoeAgentThreadDirectory threads,
    LiveWorkspaceMutator live,
    SqliteLiveWorkspaceStore store,
    NoeNodeIdentity node,
    IAuthorityLog authority,
    ITransferStore transfers,
    IThreadOwnershipProvider ownership,
    IServiceProvider services)
    : IReadOnlyWorkerResumeDispatcher, IWorkspaceChatReadiness, INoeRuntimeReadinessProvider
{
    public const string MissingWorkspaceProvider = "Add a model provider under Settings → Models.";

    private static string Summary(NoeWorkspaceReadiness ready) => ready.ChatReady
        ? $"Noe agents use {ready.DefaultProvider} ({ready.DefaultModel})."
        : ready.Providers.Count == 0 ? MissingWorkspaceProvider
        : "No configured provider in this workspace is supported by Noe agents. Check Settings → Models.";

    // Synchronous UI checks never decrypt credentials. The dispatch path always resolves the thread's workspace.
    private (bool Configured, string Summary) Status()
    {
        var workspace = services.GetService<IHttpContextAccessor>()?.HttpContext?.GetNoePrincipal()?.WorkspaceId;
        if (workspace is { } team)
        {
            if (engine.CurrentReadiness(team) is { } current) return (current.ChatReady, Summary(current));
            return live.HasTeamProviders(team)
                ? (true, "Provider readiness is checked for this workspace before dispatch.")
                : (false, MissingWorkspaceProvider);
        }
        return live.HasTeamProviders(null)
            ? (true, "Workspace providers are configured. Readiness is checked for each workspace.")
            : (false, MissingWorkspaceProvider);
    }

    public bool TracksTurnsInOutbox => true;
    public bool IsConfigured => Status().Configured;
    public bool HasActiveRun(WorkspaceId workspace, ThreadId thread) => engine.HasActiveRun(workspace, thread);
    public string StatusSummary => Status().Summary;

    public async Task<bool> IsConfiguredAsync(WorkspaceId workspace, CancellationToken ct) =>
        (await engine.GetReadinessAsync(workspace, ct).ConfigureAwait(false)).ChatReady;

    public async Task<LiveChatDispatchResult> DispatchUserMessageAsync(LiveChatTurnRequest request, CancellationToken ct)
    {
        var thread = new ThreadId(request.ThreadId);
        if (threads.GetWorkspace(thread) is not { } workspace || workspace.Value != request.WorkspaceId ||
            !threads.TryGetRepository(thread, out var repo) || repo != request.RepoPath ||
            repo is not null && !Directory.Exists(repo))
            return new(false, "Thread workspace unavailable.");
        var ready = await engine.GetReadinessAsync(workspace, ct).ConfigureAwait(false);
        if (!ready.ChatReady) return new(false, Summary(ready));

        // Only bootstrap a persisted local UI thread. The transfer store never replaces ownership history.
        await transfers.BootstrapOwnershipAsync(new(thread, node.PeerId, OwnerEpoch.New()), authority.CurrentTerm,
            DateTimeOffset.UtcNow, ct).ConfigureAwait(false);
        var epoch = await RuntimeControlHelpers.CurrentEpochAsync(services, ownership, thread, ct).ConfigureAwait(false);
        var files = request.Attachments is { Count: > 0 } attachments
            ? attachments.Select(a => new NoeAgentFile(a.Path, a.ContentType, a.Name)).ToArray()
            : null;
        var payload = new NoeAgentCommandPayload(Prompt: request.Text, Files: files,
            ProviderId: request.ProviderId, ModelId: request.ModelId, AudioFilePaths: request.AudioFilePaths,
            ReasoningEffort: request.ReasoningEffort, InteractionMode: request.InteractionMode);
        var command = ThreadCommand.Create(new CommandId(request.MessageId), thread, epoch, ThreadCommandKind.Turn,
            DeliveryMode.Queue, true, JsonSerializer.Serialize(payload, NoeJsonConventions.Options), DateTimeOffset.UtcNow);
        var decision = await services.GetRequiredService<ICommandAdmissionService>().AdmitAsync(command, ct).ConfigureAwait(false);
        return new(decision.Accepted, decision.Reason, decision.CommandId.Value);
    }

    public Task<bool> ControlThreadAsync(LiveControlActor actor, string threadId, string action, string? text, CancellationToken ct,
        string? messageId = null) =>
        RuntimeControlHelpers.ControlThreadAsync(
            services,
            live,
            ownership,
            actor,
            threadId,
            action,
            text,
            getTargetAsync: (thread, _) => Task.FromResult(dispatcher.GetState(thread)?.Target),
            getRunId: static target => target.RunId,
            serializePayload: (target, steerText) =>
                JsonSerializer.Serialize(new NoeAgentCommandPayload(Text: steerText, Target: target, MessageId: messageId), NoeJsonConventions.Options),
            isIdleAsync: (thread, _) => Task.FromResult(dispatcher.GetState(thread) is { Target.RunId: null }),
            ct);

    public Task<LiveRuntimeReadiness> CheckAsync(CancellationToken ct = default) =>
        RuntimeControlHelpers.CheckReadinessAsync(
            services,
            services.GetRequiredService<IMeshProvider>(),
            services.GetRequiredService<IVaultHealthProbe>(),
            store,
            IsConfigured,
            StatusSummary,
            ct);
}
