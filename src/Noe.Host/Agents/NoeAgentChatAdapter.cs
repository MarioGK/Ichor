using Noe.Host.Hosting;
using System.Text.Json;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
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
        (await engine.GetReadinessAsync(workspace, ct)).ChatReady;

    public async Task<LiveChatDispatchResult> DispatchUserMessageAsync(LiveChatTurnRequest request, CancellationToken ct)
    {
        var thread = new ThreadId(request.ThreadId);
        if (threads.GetWorkspace(thread) is not { } workspace || workspace.Value != request.WorkspaceId ||
            !threads.TryGetRepository(thread, out var repo) || repo != request.RepoPath ||
            repo is not null && !Directory.Exists(repo))
            return new(false, "Thread workspace unavailable.");
        var ready = await engine.GetReadinessAsync(workspace, ct);
        if (!ready.ChatReady) return new(false, Summary(ready));

        // Only bootstrap a persisted local UI thread. The transfer store never replaces ownership history.
        await transfers.BootstrapOwnershipAsync(new(thread, node.PeerId, OwnerEpoch.New()), authority.CurrentTerm,
            DateTimeOffset.UtcNow, ct);
        var epoch = await CurrentEpochAsync(thread, ct);
        var files = request.Attachments is { Count: > 0 } attachments
            ? attachments.Select(a => new NoeAgentFile(a.Path, a.ContentType, a.Name)).ToArray()
            : null;
        var payload = new NoeAgentCommandPayload(Prompt: request.Text, Files: files,
            ProviderId: request.ProviderId, ModelId: request.ModelId, AudioFilePaths: request.AudioFilePaths,
            ReasoningEffort: request.ReasoningEffort, InteractionMode: request.InteractionMode);
        var command = ThreadCommand.Create(new CommandId(request.MessageId), thread, epoch, ThreadCommandKind.Turn,
            DeliveryMode.Queue, true, JsonSerializer.Serialize(payload, NoeJsonConventions.Options), DateTimeOffset.UtcNow);
        var decision = await services.GetRequiredService<ICommandAdmissionService>().AdmitAsync(command, ct);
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
        if (kind is null || dispatcher.GetState(thread)?.Target is not { } target) return false;
        if ((kind == ThreadCommandKind.Compact) != (target.RunId is null)) return false;

        var delivery = kind switch
        {
            ThreadCommandKind.Steer => DeliveryMode.Steer,
            ThreadCommandKind.Interrupt => DeliveryMode.Interrupt,
            _ => DeliveryMode.Queue,
        };
        var payload = new NoeAgentCommandPayload(Text: text, Target: target);
        var command = ThreadCommand.Create(CommandId.New(), thread, await CurrentEpochAsync(thread, ct), kind.Value,
            delivery, true, JsonSerializer.Serialize(payload, NoeJsonConventions.Options), DateTimeOffset.UtcNow);
        var admission = services.GetRequiredService<ICommandAdmissionService>();
        var decision = await admission.AdmitAsync(command, ct);
        if (!decision.Accepted) return false;
        live.AuditControl(viewer, thread, action);
        if (kind != ThreadCommandKind.Interrupt) return true;

        // Takeover waits for this exact command's settled receipt and an idle thread.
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
                        dispatcher.GetState(thread) is { Target.RunId: null };
                }
                await Task.Delay(50, wait.Token);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return false; }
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

        var mesh = services.GetRequiredService<IMeshProvider>();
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

        static string State(bool configured, bool verified) =>
            verified ? "verified" : configured ? "configured (verification failed)" : "not configured";

        var checks = new OnboardingReadiness(NetBird: await netBird, Vault: services.GetRequiredService<IVaultHealthProbe>().IsReady,
            Agent37: await agent, GitHub: await github, Sqlite: store.IsReady(), GoldenImage: await image);
        return new(checks, IsConfigured, $"{StatusSummary} Agent 37 inventory {State(agentConfigured, checks.Agent37)}. " +
            $"GitHub delivery API {State(gitHubConfigured, checks.GitHub)}.");
    }
}
