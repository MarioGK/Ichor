// NOE: C08b host composition. A host without these options keeps CodeAlta's defaults.
using CodeAlta.Agent;
using CodeAlta.Plugins;

namespace CodeAlta.Orchestration.NoeBridge;

/// <summary>Opt in to the Noe bridge. By default Noe owns statistics, pending resumes and session ownership.</summary>
public sealed record NoeOrchestrationBridgeOptions
{
    public bool DisableStatisticsArchiveTimers { get; init; } = true;
    public bool DisableSessionResumeTimers { get; init; } = true;
    public bool DisableLocalSessionCoordination { get; init; } = true;

    /// <summary>Optional C08a hook shared by capable attachments. The host owns each registration.</summary>
    public IAgentCompactionHook? CompactionHook { get; init; }

    // StatisticsArchiveStore has no timer itself. StatisticsPlugin.OnActivatedAsync starts the
    // history/flow worker and publishes the retirement writer. Exclude both before activation.
    private const string StatisticsType = "CodeAlta.Plugin.Statistics.StatisticsPlugin";

    internal static IReadOnlyList<BuiltInPluginDefinition> WithoutStatistics(IReadOnlyList<BuiltInPluginDefinition> plugins)
        => plugins.Where(static plugin => !string.Equals(plugin.Id, "statistics", StringComparison.OrdinalIgnoreCase)
                && plugin.PluginType?.FullName != StatisticsType)
            .Select(static plugin => plugin.PluginType is not null ? plugin : plugin with
            {
                // Do not resolve an untyped factory until the runtime has checked enablement.
                // An alias with no type metadata must also fail before Statistics can activate.
                Factory = () =>
                {
                    var instance = plugin.Factory();
                    return instance.GetType().FullName != StatisticsType ? instance
                        : throw new InvalidOperationException("Noe archive protection forbids activating Statistics under an alias.");
                },
            }).ToArray();

    internal static void CheckBorrowedRuntime(PluginRuntimeManager runtime)
    {
        if (runtime.ActivePlugins.Any(static plugin => plugin.Descriptor.TypeName == StatisticsType
            || string.Equals(plugin.Descriptor.RuntimeKey, "builtin:statistics", StringComparison.OrdinalIgnoreCase)))
            throw new ArgumentException("Start the borrowed plugin runtime without Statistics before enabling Noe archive protection.");
    }
}
