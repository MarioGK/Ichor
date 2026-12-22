using System.Text.Json;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Providers;
using Noe.Execution.Admission;
using Noe.GitHub.Ingress;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Sandboxes.Agent37;
using Noe.Secrets.Service;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Projections.Live;

namespace Noe.Host.Hosting;

/// <summary>
/// Shared thread control (steer / interrupt / compact) and onboarding readiness probe logic used by both
/// <see cref="Agents.NoeAgentChatAdapter"/> and <see cref="CodeAltaWebBridgeAdapter"/>.
/// </summary>
internal static class RuntimeControlHelpers
{
    public static ValueTask<OwnerEpoch> CurrentEpochAsync(
        IServiceProvider services, IThreadOwnershipProvider ownership, ThreadId thread, CancellationToken ct) =>
        services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            ValueTask.FromResult(ownership.GetOwnership(unit, thread).OwnerEpoch), ct);

    public static async Task<bool> ControlThreadAsync<TTarget>(
        IServiceProvider services,
        LiveWorkspaceMutator live,
        IThreadOwnershipProvider ownership,
        LiveControlActor actor,
        string threadId,
        string action,
        string? text,
        Func<ThreadId, CancellationToken, Task<TTarget?>> getTargetAsync,
        Func<TTarget, string?> getRunId,
        Func<TTarget, string?, string> serializePayload,
        Func<ThreadId, CancellationToken, Task<bool>> isIdleAsync,
        CancellationToken ct)
        where TTarget : class
    {
        var thread = new ThreadId(threadId);
        var viewer = await live.ResolveControlActorAsync(actor, thread, ct).ConfigureAwait(false);
        if (viewer is null) return false;

        var kind = action switch
        {
            "steer" when !string.IsNullOrWhiteSpace(text) => ThreadCommandKind.Steer,
            "interrupt" or "cancel" => ThreadCommandKind.Interrupt,
            "compact" => ThreadCommandKind.Compact,
            _ => (ThreadCommandKind?)null,
        };
        if (kind is null || await getTargetAsync(thread, ct).ConfigureAwait(false) is not { } target)
            return false;

        var targetRunId = getRunId(target);
        if ((kind == ThreadCommandKind.Compact) != (targetRunId is null))
            return false;

        var delivery = kind switch
        {
            ThreadCommandKind.Steer => DeliveryMode.Steer,
            ThreadCommandKind.Interrupt => DeliveryMode.Interrupt,
            _ => DeliveryMode.Queue,
        };
        var epoch = await CurrentEpochAsync(services, ownership, thread, ct).ConfigureAwait(false);
        var command = ThreadCommand.Create(
            CommandId.New(),
            thread,
            epoch,
            kind.Value,
            delivery,
            true,
            serializePayload(target, text),
            DateTimeOffset.UtcNow);
        var admission = services.GetRequiredService<ICommandAdmissionService>();
        var decision = await admission.AdmitAsync(command, ct).ConfigureAwait(false);
        if (!decision.Accepted) return false;
        live.AuditControl(viewer, thread, action);
        if (kind != ThreadCommandKind.Interrupt) return true;

        // Takeover must wait for this exact command's settled receipt and an idle thread.
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct);
        wait.CancelAfter(TimeSpan.FromSeconds(15));
        try
        {
            while (true)
            {
                var receipt = await admission.GetReceiptAsync(command.CommandId, wait.Token).ConfigureAwait(false);
                if (receipt?.ResultJson is { } json)
                {
                    var result = JsonSerializer.Deserialize<SessionBridgeResult>(json, NoeJsonConventions.Options);
                    return result is { Status: SessionBridgeStatus.Accepted } &&
                        result.RunId == targetRunId &&
                        await isIdleAsync(thread, wait.Token).ConfigureAwait(false);
                }

                await Task.Delay(50, wait.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return false;
        }
    }

    public static async Task<LiveRuntimeReadiness> CheckReadinessAsync(
        IServiceProvider services,
        IMeshProvider mesh,
        IVaultHealthProbe vault,
        SqliteLiveWorkspaceStore store,
        bool isConfigured,
        string statusSummary,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(4));

        async Task<bool> Probe(Func<CancellationToken, Task<bool>> check)
        {
            try { return await check(timeout.Token).WaitAsync(timeout.Token).ConfigureAwait(false); }
            catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested) { return false; }
        }

        var netBird = Probe(async token => mesh.Name == "netbird" && (await mesh.GetStatusAsync(token).ConfigureAwait(false)).Connected);
        var image = Probe(async token => services.GetService<ISandboxSnapshotPipeline>() is { } pipeline
            && (await pipeline.ListSnapshotsAsync(null, token).ConfigureAwait(false)).Any(s => s.CredentialFreeVerified));
        var agentConfigured = services.GetService<Agent37ClientOptions>() is { } agentOptions &&
            await Probe(_ => Task.FromResult(!string.IsNullOrWhiteSpace(agentOptions.ApiKeyProvider?.Invoke()))).ConfigureAwait(false);
        var agent = Probe(async token => agentConfigured &&
            await services.GetRequiredService<Agent37ManagementClient>().ListInstancesAsync(token).ConfigureAwait(false) is not null);
        var gitHubConfigured = services.GetService<GitHubAppClientOptions>()?.AppId is { Length: > 0 } &&
            await Probe(async token => !string.IsNullOrWhiteSpace(
                await services.GetRequiredService<IGitHubAppPrivateKeySource>().GetPrivateKeyPemAsync(token).ConfigureAwait(false))).ConfigureAwait(false);
        var github = Probe(async token => gitHubConfigured &&
            await services.GetRequiredService<IGitHubHookDeliveryApi>().ListHookDeliveriesAsync(null, 1, token).ConfigureAwait(false) is not null);

        static string State(bool configured, bool verified) =>
            verified ? "verified" : configured ? "configured (verification failed)" : "not configured";

        var checks = new OnboardingReadiness(
            NetBird: await netBird.ConfigureAwait(false),
            Vault: vault.IsReady,
            Agent37: await agent.ConfigureAwait(false),
            GitHub: await github.ConfigureAwait(false),
            Sqlite: store.IsReady(),
            GoldenImage: await image.ConfigureAwait(false));

        return new(
            checks,
            isConfigured,
            $"{statusSummary} Agent 37 inventory {State(agentConfigured, checks.Agent37)}. " +
            $"GitHub delivery API {State(gitHubConfigured, checks.GitHub)}.");
    }
}
