using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.StaticHost;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Dependency injection registration for the S05 golden image snapshot pipeline (<see cref="ISandboxSnapshotPipeline"/>).
/// </summary>
public static class NoeSandboxSnapshotsServiceCollectionExtensions
{
    /// <summary>
    /// Registers <see cref="SandboxSnapshotPipeline"/> (as <see cref="ISandboxSnapshotPipeline"/>),
    /// <see cref="SnapshotHygieneVerifier"/>, and the default thread-safe <see cref="InMemoryBaseSnapshotStore"/>
    /// (unless another <see cref="IBaseSnapshotStore"/> is already registered).
    /// </summary>
    public static IServiceCollection AddNoeSandboxSnapshots(
        this IServiceCollection services,
        Action<SnapshotPipelineOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new SnapshotPipelineOptions();
        configure?.Invoke(options);
        return services.AddNoeSandboxSnapshots(options);
    }

    /// <summary>
    /// Registers <see cref="SandboxSnapshotPipeline"/> using a pre-configured <see cref="SnapshotPipelineOptions"/> instance.
    /// </summary>
    public static IServiceCollection AddNoeSandboxSnapshots(
        this IServiceCollection services,
        SnapshotPipelineOptions options)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(options);

        NoeResult<SnapshotPipelineOptions> validation = options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton(options);
        services.AddSingleton(options.Hygiene);
        services.AddSingleton(options.Retention);

        services.TryAddSingleton<IBaseSnapshotStore, InMemoryBaseSnapshotStore>();
        services.TryAddSingleton<IEphemeralSandboxRegistry, InMemoryEphemeralSandboxRegistry>();
        services.TryAddSingleton(sp => new EphemeralDeletionReceiptVerifier(
            sp.GetRequiredService<IEphemeralSandboxRegistry>(),
            sp.GetRequiredService<TimeProvider>()));
        services.TryAddEnumerable(ServiceDescriptor.Singleton<ISupplementalDeletionReceiptVerifier, EphemeralDeletionReceiptVerifier>(
            sp => sp.GetRequiredService<EphemeralDeletionReceiptVerifier>()));
        services.TryAddSingleton<IBuilderDeletionReceiptIssuer>(
            sp => sp.GetRequiredService<EphemeralDeletionReceiptVerifier>());

        services.TryAddSingleton<IHygieneProbeRunner>(sp =>
            new DefaultProviderHygieneProbeRunner(ResolvePrimarySandboxProvider(sp)));

        services.TryAddSingleton(sp => new SnapshotHygieneVerifier(
            ResolvePrimarySandboxProvider(sp),
            sp.GetRequiredService<IHygieneProbeRunner>(),
            sp.GetRequiredService<SnapshotHygieneOptions>(),
            sp.GetRequiredService<IBuilderDeletionReceiptIssuer>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<ILogger<SnapshotHygieneVerifier>>(),
            sp.GetRequiredService<IEphemeralSandboxRegistry>()));

        services.AddSingleton(sp => new SandboxSnapshotPipeline(
            ResolvePrimarySandboxProvider(sp),
            sp.GetRequiredService<IBaseSnapshotStore>(),
            sp.GetRequiredService<SnapshotHygieneVerifier>(),
            sp.GetRequiredService<SnapshotPipelineOptions>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<ISnapshotWarningSink>(),
            (ISnapshotArtifactCleaner?)sp.GetService<IConfirmedSnapshotArtifactCleaner>() ?? sp.GetService<ISnapshotArtifactCleaner>(),
            sp.GetRequiredService<IBuilderDeletionReceiptIssuer>(),
            sp.GetService<ILogger<SandboxSnapshotPipeline>>(),
            sp.GetRequiredService<IEphemeralSandboxRegistry>()));

        services.AddSingleton<ISandboxSnapshotPipeline>(sp => sp.GetRequiredService<SandboxSnapshotPipeline>());

        return services;
    }

    /// <summary>
    /// Registers <see cref="SqliteBaseSnapshotStore"/> and <see cref="SqliteEphemeralSandboxRegistry"/>
    /// backed by the host's <see cref="ISqliteWriteExecutor"/> alongside <see cref="SandboxSnapshotPipeline"/>.
    /// </summary>
    public static IServiceCollection AddNoeSandboxSnapshotsSqlite(
        this IServiceCollection services,
        Action<SnapshotPipelineOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.Replace(ServiceDescriptor.Singleton<IBaseSnapshotStore>(
            sp => new SqliteBaseSnapshotStore(sp.GetRequiredService<ISqliteWriteExecutor>())));
        services.Replace(ServiceDescriptor.Singleton<IEphemeralSandboxRegistry>(
            sp => new SqliteEphemeralSandboxRegistry(sp.GetRequiredService<ISqliteWriteExecutor>())));

        return services.AddNoeSandboxSnapshots(configure);
    }

    /// <summary>
    /// Registers a standalone file-backed <see cref="SqliteBaseSnapshotStore"/> and
    /// <see cref="SqliteEphemeralSandboxRegistry"/> alongside <see cref="SandboxSnapshotPipeline"/>.
    /// </summary>
    public static IServiceCollection AddNoeSandboxSnapshotsSqlite(
        this IServiceCollection services,
        string databasePath,
        Action<SnapshotPipelineOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentException.ThrowIfNullOrWhiteSpace(databasePath);

        services.Replace(ServiceDescriptor.Singleton<IBaseSnapshotStore>(
            _ => new SqliteBaseSnapshotStore(databasePath)));
        services.Replace(ServiceDescriptor.Singleton<IEphemeralSandboxRegistry>(
            _ => new SqliteEphemeralSandboxRegistry(databasePath)));

        return services.AddNoeSandboxSnapshots(configure);
    }

    private static ISandboxProvider ResolvePrimarySandboxProvider(IServiceProvider sp)
    {
        Agent37SandboxProvider? agent37 = sp.GetService<Agent37SandboxProvider>();
        if (agent37 is not null)
            return agent37;

        foreach (ISandboxProvider provider in sp.GetServices<ISandboxProvider>())
        {
            if (provider is not StaticHostProvider)
                return provider;
        }

        return sp.GetRequiredService<ISandboxProvider>();
    }
}
