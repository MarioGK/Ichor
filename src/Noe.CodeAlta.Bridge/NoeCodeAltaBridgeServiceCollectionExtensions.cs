using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Agents.Orchestration;
using Noe.Compaction.Background;
using Noe.Data.Writers;
using Noe.Execution.Admission;

namespace Noe.CodeAlta.Bridge;

public static class NoeCodeAltaBridgeServiceCollectionExtensions
{
    /// <summary>Register before the host fallbacks. Noe supplies IExecutionEventSink and command admission.</summary>
    public static IServiceCollection AddNoeCodeAltaBridge(this IServiceCollection services, CodeAltaBridgeOptions options)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(options.DataDir);
        services.AddNoeSqliteWriters(options.DataDir);
        services.TryAddSingleton(options);
        services.TryAddSingleton<CodeAltaProviderConfiguration>();
        services.TryAddSingleton<CodeAltaRuntimeHostedService>();
        services.AddHostedService(sp => sp.GetRequiredService<CodeAltaRuntimeHostedService>());
        services.TryAddSingleton<CodeAltaThreadSessionStore>();
        services.TryAddSingleton<CodeAltaSessionEventPump>();
        services.TryAddSingleton<CodeAltaCompactionSessionSource>();
        services.TryAddSingleton<ICompactionSessionSource>(sp => sp.GetRequiredService<CodeAltaCompactionSessionSource>());
        services.TryAddSingleton<CodeAltaSessionDispatcher>();
        services.TryAddSingleton<ISessionBridgeDispatcher>(sp => sp.GetRequiredService<CodeAltaSessionDispatcher>());
        services.TryAddSingleton<CodeAltaBranchRunner>();
        services.TryAddSingleton<IBranchRunner>(sp => sp.GetRequiredService<CodeAltaBranchRunner>());
        return services;
    }
}
