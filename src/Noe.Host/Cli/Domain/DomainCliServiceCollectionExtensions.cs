using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Events;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Sandboxes;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Registry.Mcp;

namespace Noe.Host.Cli.Domain;

/// <summary>
/// Dependency injection registration for all 10 Noe domain CLI command groups.
/// Uses <c>TryAddSingleton</c> so hosts and tests can override any backend or service cleanly.
/// </summary>
public static class DomainCliServiceCollectionExtensions
{
    public static IServiceCollection AddNoeDomainCli(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.TryAddSingleton(sp => new NoeLocalCliBackendFactory(
            sp.GetService<NoeCliContext>() ?? NoeCliContext.CreateDefault(sp.GetService<TimeProvider>())));

        services.TryAddSingleton<IProjectCliBackend>(sp =>
            new DefaultProjectCliBackend(sp.GetService<IProjectBotService>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton<ISecretCliBackend>(sp =>
            new DefaultSecretCliBackend(sp.GetService<IVaultService>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton<IMcpCliBackend>(sp =>
            new DefaultMcpCliBackend(
                sp.GetService<IMcpRegistry>(),
                sp.GetService<McpCompatibilityMatrix>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton<ISkillCliBackend>(sp =>
            new DefaultSkillCliBackend(sp.GetService<ISkillRegistry>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton<ISandboxCliBackend>(sp =>
            new DefaultSandboxCliBackend(
                sp.GetService<ISandboxProvider>(),
                sp.GetService<ISandboxBudgetService>(),
                sp.GetService<ISandboxEvacuationService>(),
                sp.GetService<NoeConfig>(),
                sp.GetService<ISandboxLifecycleArbiter>(),
                sp.GetService<IAuthorityLog>(),
                sp.GetService<INoeAuthorityCliService>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton<IImageCliBackend>(sp =>
            new DefaultImageCliBackend(sp.GetService<ISandboxSnapshotPipeline>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton<IEventsCliBackend>(sp =>
            new DefaultEventsCliBackend(
                sp.GetService<IEventBus>(),
                sp.GetService<TimeProvider>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton<ILedgerCliBackend>(sp =>
            new DefaultLedgerCliBackend(sp.GetService<IExecutionLedger>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton<IWorkspaceCliBackend>(sp =>
            new DefaultWorkspaceCliBackend(sp.GetService<IIdentitySessionService>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton<IShareCliBackend>(sp =>
            new DefaultShareCliBackend(
                sp.GetService<IShareSnapshotService>(),
                sp.GetService<NoeConfig>(),
                sp.GetService<TimeProvider>()) { Local = sp.GetRequiredService<NoeLocalCliBackendFactory>() });

        services.TryAddSingleton(sp => new DomainCliBackends(
            sp.GetRequiredService<IProjectCliBackend>(),
            sp.GetRequiredService<ISecretCliBackend>(),
            sp.GetRequiredService<IMcpCliBackend>(),
            sp.GetRequiredService<ISkillCliBackend>(),
            sp.GetRequiredService<ISandboxCliBackend>(),
            sp.GetRequiredService<IImageCliBackend>(),
            sp.GetRequiredService<IEventsCliBackend>(),
            sp.GetRequiredService<ILedgerCliBackend>(),
            sp.GetRequiredService<IWorkspaceCliBackend>(),
            sp.GetRequiredService<IShareCliBackend>()));

        services.TryAddSingleton(sp => new DomainCliContext(
            sp.GetRequiredService<DomainCliBackends>(),
            config: sp.GetService<NoeConfig>(),
            clock: sp.GetService<TimeProvider>()));

        services.TryAddSingleton<DomainCliRunner>();

        return services;
    }
}
