using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Web.Projections;

namespace Noe.Web.Realtime;

/// <summary>Tuning for <see cref="NoeRealtimeBroker"/>, <see cref="NoeRealtimeHub"/> and <see cref="NoeCircuitContext"/>.</summary>
public sealed class NoeRealtimeOptions
{
    /// <summary>Where <see cref="NoeRealtimeServiceCollectionExtensions.MapNoeRealtimeHub"/> maps the hub.</summary>
    public string HubPath { get; set; } = NoeRealtimeHub.DefaultPath;

    /// <summary>Per-subscription backlog; a consumer this far behind is reset with <c>stream.resync</c>.</summary>
    public int ChannelCapacity { get; set; } = 512;

    /// <summary>How long <c>token.delta</c> bursts for one (thread, block) are merged per subscriber (~one 60 fps frame).</summary>
    public TimeSpan CoalesceWindow { get; set; } = TimeSpan.FromMilliseconds(16);

    /// <summary>Upper bound of one merged <c>token.delta</c> text; longer bursts are split.</summary>
    public int MaxCoalescedChars { get; set; } = 64 * 1024;

    /// <summary>Entries one pump read asks the event stream for.</summary>
    public int PumpBatchSize { get; set; } = 256;

    /// <summary>Delay before a faulted (or ended) workspace pump re-subscribes to the event stream.</summary>
    public TimeSpan PollInterval { get; set; } = TimeSpan.FromSeconds(1);

    /// <summary>
    /// Quiet period after which a reconnect replay that targets a pump start position (not a delivered entry) is
    /// considered caught up.
    /// </summary>
    public TimeSpan ReplaySettle { get; set; } = TimeSpan.FromMilliseconds(250);

    /// <summary>Upper bound of one reconnect replay; a replay that takes longer ends with <c>stream.resync</c>.</summary>
    public TimeSpan ReplayTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Maximum number of reconnect catch-up replays executing concurrently across all workspaces.</summary>
    public int MaxConcurrentReplays { get; set; } = 32;

    /// <summary>How long <see cref="NoeRealtimeBroker.StopAsync"/> waits for pumps and replays.</summary>
    public TimeSpan ShutdownTimeout { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>How often a running hub stream re-validates its session and membership (fail closed).</summary>
    public TimeSpan RevalidateInterval { get; set; } = TimeSpan.FromSeconds(60);

    /// <summary>The loopback demo viewer's workspace.</summary>
    public string DemoWorkspaceId { get; set; } = SeededIds.Workspace.Value;

    /// <summary>The loopback demo viewer.</summary>
    public string DemoUserId { get; set; } = SeededIds.UserMario.Value;

    public void Validate()
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(HubPath);
        if (HubPath[0] != '/')
            throw new ArgumentException("The hub path must start with '/'.", nameof(HubPath));
        ArgumentOutOfRangeException.ThrowIfLessThan(ChannelCapacity, 8);
        ArgumentOutOfRangeException.ThrowIfLessThan(CoalesceWindow, TimeSpan.Zero);
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxCoalescedChars, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(PumpBatchSize, 1);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(PollInterval, TimeSpan.Zero);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(ReplaySettle, TimeSpan.Zero);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(ReplayTimeout, TimeSpan.Zero);
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxConcurrentReplays, 1);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(ShutdownTimeout, TimeSpan.Zero);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(RevalidateInterval, TimeSpan.Zero);
        ArgumentException.ThrowIfNullOrWhiteSpace(DemoWorkspaceId);
        ArgumentException.ThrowIfNullOrWhiteSpace(DemoUserId);
    }
}

public static class NoeRealtimeServiceCollectionExtensions
{
    /// <summary>
    /// Registers the SignalR real-time backbone: <see cref="NoeRealtimeBroker"/> (singleton, also as
    /// <see cref="INoeRealtimeBroker"/> and as a hosted service), SignalR, <see cref="Microsoft.AspNetCore.Http.IHttpContextAccessor"/>
    /// and the scoped <see cref="NoeCircuitContext"/>. The broker reads the registered <see cref="IEventStream"/> when
    /// there is one; without it only <see cref="INoeRealtimeBroker.PublishLocalAsync"/> events flow.
    /// </summary>
    public static IServiceCollection AddNoeRealtime(this IServiceCollection services, Action<NoeRealtimeOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = services.AddOptions<NoeRealtimeOptions>();
        if (configure is not null)
            options.Configure(configure);
        options.Validate(static o =>
        {
            o.Validate();
            return true;
        });

        services.TryAddSingleton(TimeProvider.System);
        services.AddHttpContextAccessor();
        services.AddSignalR();

        services.TryAddSingleton(static sp => new NoeRealtimeBroker(
            sp.GetService<IEventStream>(),
            sp.GetRequiredService<IOptions<NoeRealtimeOptions>>().Value,
            sp.GetService<TimeProvider>(),
            sp.GetService<ILogger<NoeRealtimeBroker>>()));
        services.TryAddSingleton<INoeRealtimeBroker>(static sp => sp.GetRequiredService<NoeRealtimeBroker>());
        services.AddHostedService(static sp => sp.GetRequiredService<NoeRealtimeBroker>());
        services.TryAddScoped<NoeCircuitContext>();
        return services;
    }

    /// <summary>Maps <see cref="NoeRealtimeHub"/> at <see cref="NoeRealtimeOptions.HubPath"/> (default <c>/hubs/noe</c>).</summary>
    public static HubEndpointConventionBuilder MapNoeRealtimeHub(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);
        string path = app.ServiceProvider.GetService<IOptions<NoeRealtimeOptions>>()?.Value.HubPath ?? NoeRealtimeHub.DefaultPath;
        return app.MapHub<NoeRealtimeHub>(path);
    }
}
