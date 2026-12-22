using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Events;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Sandboxes;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Secrets.Service;
using Noe.Web.Fleet;
using Noe.Web.Streaming;

namespace Noe.Web.Projections.Live;

public static class LiveServices
{
    public static IServiceCollection AddNoeLiveProjections(this IServiceCollection services, string databasePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(databasePath);
        services.AddHttpContextAccessor();
        services.RemoveAll<ISeededDemoMutator>();
        services.TryAddSingleton(TimeProvider.System);
        services.PostConfigure<NoeWebStreamingOptions>(o =>
        {
            if (o.WorkspaceSlug == "karaziaki-lab") o.WorkspaceSlug = "local";
            o.DemoBotReplies = false;
        });
        services.TryAddSingleton(sp => new SqliteLiveWorkspaceStore(databasePath, sp.GetRequiredService<TimeProvider>()));
        LivePolicy.Register(services);
        services.TryAddSingleton<LiveProjectRepoStore>();
        services.TryAddSingleton<LiveWorkboardStore>();
        services.TryAddSingleton<WorkboardOrchestrationService>();
        services.TryAddSingleton<INoeWorkboardService>(sp => sp.GetRequiredService<WorkboardOrchestrationService>());
        services.TryAddSingleton<LiveProjectThreadTreeService>();
        services.TryAddSingleton<INoeProjectThreadTreeService>(sp => sp.GetRequiredService<LiveProjectThreadTreeService>());
        services.TryAddSingleton<LiveBotSoulStore>();
        services.TryAddSingleton<LiveRoutineStore>();
        services.TryAddSingleton<LiveLearnedSkillStore>();
        services.TryAddSingleton<BotIntelligenceService>();
        services.TryAddSingleton<INoeBotIntelligenceService>(sp => sp.GetRequiredService<BotIntelligenceService>());
        services.AddHostedService<BotRoutineRunnerService>();
        services.TryAddSingleton<LiveTeamSubscriptionStore>();
        services.TryAddSingleton<WorkspaceVaultSettings>();
        // Projection-only hosts may omit identity. Keep their empty catalog isolated from host authentication.
        services.TryAddSingleton(sp =>
        {
            var identity = sp.GetService<IIdentityStore>() ?? new InMemoryIdentityStore();
            var sessions = sp.GetService<IIdentitySessionService>() ??
                ActivatorUtilities.CreateInstance<IdentitySessionService>(sp, identity);
            return new TeamSubscriptionService(sp.GetRequiredService<LiveTeamSubscriptionStore>(), identity, sessions,
                sp.GetService<IVaultService>(), sp.GetService<Func<WorkspaceId, Task>>(),
                sp.GetService<Func<WorkspaceId, string, string, bool?>>(), sp.GetService<ICodexModelDiscovery>(),
                sp.GetService<IOpenCodeModelDiscovery>(),
                sp.GetService<Action<WorkspaceId, Contracts.Ui.TeamSubscriptionKind, string>>());
        });
        services.TryAddSingleton<INoeTeamSubscriptionService>(sp => sp.GetRequiredService<TeamSubscriptionService>());
        services.TryAddSingleton<FleetTelemetryService>();
        services.TryAddSingleton<WorkspaceFleetServers>();
        services.TryAddSingleton<LocalToolCostCollectorService>();
        services.AddHostedService(sp => sp.GetRequiredService<LocalToolCostCollectorService>());
        services.TryAddSingleton<LiveWorkspaceMutator>();
        services.TryAddSingleton<NoeToolCatalog>();
        services.TryAddSingleton<LiveToolContextFactory>();
        services.TryAddSingleton<NoeMcpHandler>();
        services.TryAddSingleton<SqliteNoeProjectionReader>();
        services.AddSingleton<INoeProjectionReader>(sp => sp.GetRequiredService<SqliteNoeProjectionReader>());
        services.AddSingleton<INoeRichProjectionReader>(sp => sp.GetRequiredService<SqliteNoeProjectionReader>());
        services.TryAddSingleton<LiveTranscriptRecorder>();
        services.TryAddSingleton<LiveDispatch>();
        services.TryAddSingleton<LivePeerBots>();
        services.TryAddSingleton<LiveWorkSignal>();
        services.TryAddSingleton<LiveWorkRecoveryService>();
        services.AddHostedService(sp => sp.GetRequiredService<LiveWorkRecoveryService>());
        services.AddSingleton<LiveWorkerResumeService>();
        services.AddHostedService(sp => sp.GetRequiredService<LiveWorkerResumeService>());
        services.TryAddSingleton<INoeLiveTranscriptRecorder, LiveTurnRecorder>();
        BindBridgeAdmission(services);
        services.TryAddSingleton<INoeRuntimeReadinessProvider, RuntimeReadinessProvider>();
        services.TryAddSingleton<ProviderConnectionProbe>();
        services.TryAddSingleton<LiveShareSnapshotSourceProvider>();
        services.AddSingleton<IShareSnapshotSourceProvider>(sp => sp.GetRequiredService<LiveShareSnapshotSourceProvider>());
        return services;
    }

    // Web has no assembly reference to CodeAlta. Bind only the bridge's stock self-registration.
    // The host adapter still checks the repository and bootstraps ownership before RunPromptAsync.
    private static void BindBridgeAdmission(IServiceCollection services)
    {
        var descriptor = services.LastOrDefault(d => !d.IsKeyedService &&
            d.ServiceType.FullName == "Noe.CodeAlta.Bridge.CodeAltaSessionDispatcher");
        if (descriptor is null || descriptor.ImplementationType != descriptor.ServiceType) return;
        services[services.IndexOf(descriptor)] = ServiceDescriptor.Describe(descriptor.ServiceType, sp =>
        {
            if (sp.GetService<ICommandAdmissionService>() is not { } admission)
                return ActivatorUtilities.CreateInstance(sp, descriptor.ServiceType);
            return ActivatorUtilities.CreateInstance(sp, descriptor.ServiceType,
                new LiveTurnAdmission(admission, sp.GetRequiredService<LiveDispatch>()));
        }, descriptor.Lifetime);
    }
}

public sealed class LiveShareSnapshotSourceProvider(SqliteLiveWorkspaceStore store) : IShareSnapshotSourceProvider
{
    public ValueTask<ShareSnapshotSourceDocument?> LoadAsync(Principal actor, ShareSnapshotRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (actor.WorkspaceId is { } ws && ws != request.WorkspaceId)
            return ValueTask.FromResult<ShareSnapshotSourceDocument?>(null);
        using var db = store.OpenRead();
        using var snapshot = db.ReadTransaction();
        ShareSnapshotSourceDocument? source = null;
        if (request.Kind == ShareSnapshotKind.ThreadExcerpt && db.Thread(request.SourceRef, request.WorkspaceId) is { } t)
        {
            source = new()
            {
                Title = t.Title,
                SourceRef = request.SourceRef,
                Items = db.Query("""
                    SELECT author_name,markdown,created_at_ms FROM app_messages
                    WHERE thread_id=$0 AND workspace_id=$1 AND status='complete' AND role IN ('user','assistant') AND kind!='aside'
                    ORDER BY seq
                    """, r => new ShareSnapshotSourceItem { Kind = ShareSnapshotItemKind.Message, Author = r.GetString(0), Body = r.GetString(1), CreatedAt = r.Date(2) },
                    request.SourceRef, request.WorkspaceId.Value)
            };
        }
        else if (request.Kind == ShareSnapshotKind.Page)
        {
            source = db.Query("""
                SELECT title,content,updated_by,updated_at_ms FROM app_library_pages WHERE workspace_id=$0 AND page_id=$1
                """, r => new ShareSnapshotSourceDocument
            {
                Title = r.GetString(0),
                SourceRef = request.SourceRef,
                Items = [new() { Kind = ShareSnapshotItemKind.Summary, Body = r.GetString(1), Author = r.GetString(2), CreatedAt = r.Date(3) }]
            }, request.WorkspaceId.Value, request.SourceRef).SingleOrDefault();
        }
        return ValueTask.FromResult(source);
    }
}

internal sealed class RuntimeReadinessProvider(SqliteLiveWorkspaceStore store, IServiceProvider services) : INoeRuntimeReadinessProvider
{
    public async Task<LiveRuntimeReadiness> CheckAsync(CancellationToken ct = default)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(4));
        var token = timeout.Token;
        async Task<bool> Probe(Func<Task<bool>> test)
        {
            try { return await test().WaitAsync(token); }
            catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested) { return false; }
        }
        var mesh = Probe(async () => services.GetService<IMeshProvider>() is { Name: "netbird" } m && (await m.GetStatusAsync(token)).Connected);
        var agent = Probe(async () => services.GetServices<ISandboxProvider>().FirstOrDefault(s => s.Name == "agent37") is { } provider
            && await provider.ListByMetadataAsync(new Dictionary<string, string> { ["noe.probe"] = "readiness" }, token) is not null);
        var github = Probe(async () => services.GetService<IGitHubAppClient>() is { } gh
            && await gh.ListFailedDeliveriesAsync(DateTimeOffset.UtcNow.AddMinutes(-1), token) is not null);
        var golden = Probe(async () => services.GetService<ISandboxSnapshotPipeline>() is { } pipeline
            && (await pipeline.ListSnapshotsAsync(null, token)).Any(s => s.CredentialFreeVerified));
        bool vault = await Probe(() => Task.FromResult(services.GetService<IVaultHealthProbe>()?.IsReady == true));
        bool sqlite = store.IsReady();
        var dispatcher = services.GetService<INoeLiveChatDispatcher>();
        return new(new(await mesh, vault, await agent, await github, sqlite, await golden), dispatcher?.IsConfigured == true,
            dispatcher?.StatusSummary ?? "No chat provider configured");
    }
}
