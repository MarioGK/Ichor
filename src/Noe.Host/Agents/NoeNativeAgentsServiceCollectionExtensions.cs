using Noe.Abstractions.Ui;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Agents.Orchestration;
using Noe.Execution.Admission;
using Noe.Host.Hosting;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

public static class NoeNativeAgentsServiceCollectionExtensions
{
    /// <summary>
    /// Register the native agent engine as the live chat dispatcher, the outbox session bridge, the fan-out
    /// branch runner and the bot compaction hook. Register a model client first (<c>AddNoeModelClients</c>);
    /// without one every endpoint is unsupported and chat reports that no provider is usable.
    /// </summary>
    public static IServiceCollection AddNoeNativeAgents(this IServiceCollection services, string dataDirectory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dataDirectory);
        services.TryAddSingleton<INoeModelClient, UnavailableModelClient>();
        services.TryAddSingleton(new NoeAgentSessionStore(Path.Combine(dataDirectory, "agents")));
        services.TryAddSingleton<Providers.NativeCliAccountHomes>();
        services.TryAddSingleton(sp =>
        {
            var lb = new Providers.NoeAccountLoadBalancer(sp.GetService<TimeProvider>());
            lb.RefreshQuotaAsync = async (workspace, ct) =>
            {
                var readers = sp.GetServices<IWorkspaceRateLimits>().ToArray();
                if (readers.Length == 0) return;
                await Task.WhenAll(readers.Select(async r =>
                {
                    try { await r.ReadReportAsync(workspace, false, ct).ConfigureAwait(false); }
                    catch (Exception ex) when (ex is not OutOfMemoryException) { }
                })).ConfigureAwait(false);
            };
            return lb;
        });
        services.TryAddSingleton<IAccountPoolStatusProvider>(sp => sp.GetRequiredService<Providers.NoeAccountLoadBalancer>());
        services.AddSingleton<Action<WorkspaceId, Contracts.Ui.TeamSubscriptionKind, string>>(sp => (workspace, kind, accountId) =>
        {
            var cli = kind switch
            {
                Contracts.Ui.TeamSubscriptionKind.CodexCli => Providers.NativeCliKind.Codex,
                Contracts.Ui.TeamSubscriptionKind.ClaudeCodeCli => Providers.NativeCliKind.ClaudeCode,
                Contracts.Ui.TeamSubscriptionKind.AntigravityCli => Providers.NativeCliKind.Antigravity,
                Contracts.Ui.TeamSubscriptionKind.OpenCodeCli => Providers.NativeCliKind.OpenCode,
                _ => (Providers.NativeCliKind?)null
            };
            if (cli is { } c)
                sp.GetRequiredService<Providers.NativeCliAccountHomes>().DeleteAccountHome(workspace, c, accountId);
        });
        services.TryAddSingleton(sp =>
        {
            var renewal = new Providers.ClaudeSignInRenewal(sp.GetRequiredService<Providers.NativeCliAccountHomes>(),
                sp.GetService<Providers.NativeCliOptions>());
            return new Providers.ClaudeUsageProbe(
                sp.GetRequiredService<Providers.NativeCliAccountHomes>(), handler: null, sp.GetService<TimeProvider>(),
                (ws, acc, ct) => renewal.RenewAsync(ws, acc, ct));
        });
        services.TryAddSingleton(sp => new Providers.ClaudeWorkspaceRateLimits(
            sp.GetRequiredService<Providers.NativeCliAccountHomes>(), sp.GetService<TimeProvider>(),
            sp.GetRequiredService<Providers.ClaudeUsageProbe>(), sp.GetService<INoeTeamSubscriptionService>(),
            sp.GetService<Providers.NoeAccountLoadBalancer>()));
        services.AddSingleton<IWorkspaceRateLimits>(sp => sp.GetRequiredService<Providers.ClaudeWorkspaceRateLimits>());
        services.TryAddSingleton<IWorkspaceCliLogin, Providers.WorkspaceCliLogin>();
        services.TryAddSingleton<IOpenCodeModelDiscovery, Providers.OpenCodeModelDiscovery>();
        services.TryAddSingleton<Providers.CodexModelDiscovery>();
        services.TryAddSingleton<ICodexModelDiscovery>(sp => sp.GetRequiredService<Providers.CodexModelDiscovery>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IWorkspaceRateLimits, Providers.CodexWorkspaceRateLimits>(
            sp => new Providers.CodexWorkspaceRateLimits(sp.GetRequiredService<Providers.NativeCliAccountHomes>(),
                sp.GetRequiredService<Providers.CodexModelDiscovery>(), sp.GetService<INoeTeamSubscriptionService>(),
                sp.GetService<Providers.NoeAccountLoadBalancer>())));
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IWorkspaceRateLimits, Providers.AntigravityWorkspaceRateLimits>(
            sp => new Providers.AntigravityWorkspaceRateLimits(sp.GetRequiredService<Providers.NativeCliAccountHomes>(),
                sp.GetService<Providers.NativeCliOptions>(), sp.GetService<ILogger<Providers.AntigravityWorkspaceRateLimits>>(),
                sp.GetService<INoeTeamSubscriptionService>(), sp.GetService<Providers.NoeAccountLoadBalancer>())));
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IWorkspaceRateLimits, Providers.GlmWorkspaceRateLimits>(
            sp => new Providers.GlmWorkspaceRateLimits(sp.GetService<INoeTeamSubscriptionService>(),
                sp.GetService<Providers.NoeAccountLoadBalancer>())));
        services.TryAddSingleton(new NoeCompactionOptions());
        services.TryAddSingleton<NoeAgentTools>();
        services.TryAddSingleton<NoeAgentCompactor>();
        services.TryAddSingleton<NoeAgentLoop>();
        services.TryAddSingleton(sp => new NoeAgentEngine(sp.GetRequiredService<INoeTeamSubscriptionService>(),
            sp.GetRequiredService<INoeModelClient>(), sp.GetRequiredService<NoeAgentSessionStore>(), sp.GetRequiredService<NoeAgentLoop>(),
            sp.GetRequiredService<NoeAgentCompactor>(), sp.GetService<ILogger<NoeAgentEngine>>(),
            sp.GetService<Providers.NoeAccountLoadBalancer>()) { Servers = sp.GetService<Servers.ServerPool>() });
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeShutdownHook, NoeAgentSuspendHook>());
        services.TryAddSingleton<INoeAgentThreadDirectory, LiveAgentThreadDirectory>();
        services.TryAddSingleton<INoeAgentProjectDirectory, LiveAgentProjectDirectory>();
        services.TryAddSingleton<INoeAgentOwnershipFence, SqliteAgentOwnershipFence>();
        services.TryAddSingleton(sp => new NoeAgentSessionDispatcher(sp.GetRequiredService<NoeAgentEngine>(),
            sp.GetRequiredService<INoeAgentThreadDirectory>(), sp.GetRequiredService<INoeAgentOwnershipFence>(),
            sp.GetService<INoeLiveTranscriptRecorder>(), sp.GetService<WorkboardOrchestrationService>(),
            sp.GetService<LiveToolContextFactory>(), sp.GetService<ILogger<NoeAgentSessionDispatcher>>()));
        services.AddSingleton<ISessionBridgeDispatcher>(sp => sp.GetRequiredService<NoeAgentSessionDispatcher>());
        services.TryAddSingleton<NoeAgentBranchRunner>();
        services.AddSingleton<IBranchRunner>(sp => sp.GetRequiredService<NoeAgentBranchRunner>());

        services.TryAddSingleton<NoeAgentChatAdapter>();
        services.AddSingleton<INoeLiveChatDispatcher>(sp => sp.GetRequiredService<NoeAgentChatAdapter>());
        services.AddSingleton<INoeRuntimeReadinessProvider>(sp => sp.GetRequiredService<NoeAgentChatAdapter>());

        // Team settings call these after a subscription changes and when rendering voice options.
        services.AddSingleton<Func<WorkspaceId, Task>>(sp => workspace => sp.GetRequiredService<NoeAgentEngine>().InvalidateWorkspaceAsync(workspace));
        services.AddSingleton<Func<WorkspaceId, string, string, bool?>>(sp => (workspace, key, model) => sp.GetRequiredService<NoeAgentEngine>().GetAudioSupport(workspace, key, model));
        services.AddSingleton<Func<ThreadId?, CancellationToken, Task<(string?, string?, bool)>>>(sp =>
            (thread, ct) => ActiveModelAsync(sp, thread, ct));

        // Bot threads compact in place once they cross the watermark, keeping the soul, checklist and repo map.
        services.AddSingleton<WorkboardCompactionHook>(sp => async (project, bot, _, afterAdoption, ct) =>
        {
            if (sp.GetRequiredService<LiveWorkboardStore>().BotWorkspace(project, bot) is not { } workspace) return;
            var memory = await sp.GetRequiredService<ProjectBotMemoryProvider>().ReadAsync(workspace, project, ct);
            if (await sp.GetRequiredService<NoeAgentEngine>().CompactAsync(workspace, bot, null, onlyIfNeeded: true, memory, ct))
                afterAdoption();
        });
        return services;
    }

    /// <summary>First step of a shutdown. The outbox still runs, so suspended turns can hand their commands back.</summary>
    private sealed class NoeAgentSuspendHook(NoeAgentEngine engine, IOptions<HostOptions> host) : INoeShutdownHook
    {
        public int Order => -100;

        public async ValueTask OnShutdownAsync(CancellationToken cancellationToken) =>
            // The other half of the shutdown time is for the remaining hooks and services.
            await engine.SuspendAsync(host.Value.ShutdownTimeout / 2, cancellationToken);
    }

    private static async Task<(string?, string?, bool)> ActiveModelAsync(IServiceProvider services, ThreadId? thread,
        CancellationToken ct)
    {
        var engine = services.GetRequiredService<NoeAgentEngine>();
        var threads = services.GetRequiredService<INoeAgentThreadDirectory>();
        if (thread is not { } id || threads.GetWorkspace(id) is not { } workspace) return (null, null, false);
        if (engine.GetState(workspace, id) is { } state) return (state.ProviderKey, state.ModelId, NoeAgentEngine.KnownAudio(state.ModelId));
        var ready = await engine.GetReadinessAsync(workspace, ct);
        return (ready.DefaultProvider, ready.DefaultModel, ready.SupportsAudioInput);
    }
}
