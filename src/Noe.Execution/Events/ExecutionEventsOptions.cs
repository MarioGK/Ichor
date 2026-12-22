using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>
/// Options for the execution event sink (E01): block-boundary journaling cadence, demand-driven stream publishing and
/// in-memory run-state retention.
/// </summary>
public sealed class ExecutionEventsOptions
{
    /// <summary>Lower bound for the coarse <c>status</c> cadence of unfocused threads (§5.8).</summary>
    public static readonly TimeSpan MinStatusInterval = TimeSpan.FromMilliseconds(250);

    /// <summary>Upper bound for the coarse <c>status</c> cadence of unfocused threads (§5.8).</summary>
    public static readonly TimeSpan MaxStatusInterval = TimeSpan.FromMilliseconds(1000);

    /// <summary>
    /// Minimum spacing between coarse <c>status</c> stream rows for a thread nobody is focusing. Clamped to
    /// <see cref="MinStatusInterval"/>..<see cref="MaxStatusInterval"/>.
    /// </summary>
    public TimeSpan StatusInterval { get; set; } = TimeSpan.FromMilliseconds(500);

    /// <summary>
    /// Longest time buffered text may stay un-journaled inside one very long block before a partial frame is written
    /// (§5.9: "at most every 5 s for very long blocks").
    /// </summary>
    public TimeSpan JournalMaxBlockAge { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Period of the background timer that flushes blocks older than <see cref="JournalMaxBlockAge"/> when no further
    /// deltas arrive. <see langword="null"/> disables the timer (callers then use
    /// <see cref="ExecutionEventSink.FlushDueAsync"/>).
    /// </summary>
    public TimeSpan? BackgroundFlushInterval { get; set; } = TimeSpan.FromSeconds(1);

    /// <summary>Workspace used for stream rows of threads whose scope was never registered.</summary>
    public string FallbackWorkspaceId { get; set; } = "local";

    /// <summary>How long a finished run's de-duplication window is kept in memory.</summary>
    public TimeSpan TerminalRunRetention { get; set; } = TimeSpan.FromMinutes(10);

    /// <summary>Maximum finished runs kept per thread for late-duplicate detection.</summary>
    public int MaxTerminalRunsPerThread { get; set; } = 32;

    /// <summary>Maximum characters of a provider failure message mirrored to the UI stream.</summary>
    public int MaxStreamFailureMessageChars { get; set; } = 1024;

    /// <summary>Options for the <c>effects</c> four-lane outbox.</summary>
    public FourLaneOutboxOptions Outbox { get; set; } = new();

    /// <summary>When true, <c>AddNoeExecutionEvents</c> registers the hosted service that runs the lane workers.</summary>
    public bool HostOutboxWorkers { get; set; } = true;

    internal TimeSpan EffectiveStatusInterval =>
        StatusInterval < MinStatusInterval ? MinStatusInterval
        : StatusInterval > MaxStatusInterval ? MaxStatusInterval
        : StatusInterval;

    internal WorkspaceId EffectiveFallbackWorkspace =>
        WorkspaceId.TryParse(FallbackWorkspaceId, out var id) ? id : new WorkspaceId("local");
}

/// <summary>Concurrency limits of one outbox lane (§12.4).</summary>
/// <param name="Soft">Preferred steady-state concurrency; also the consume batch size.</param>
/// <param name="HardCap">Absolute concurrent dispatch cap for the lane.</param>
/// <param name="SlotWait">How long a lease waits for a permit before the wait is reported as saturated.</param>
/// <param name="ReservedForeground">Permits of <paramref name="HardCap"/> only foreground items may take.</param>
public sealed record OutboxLaneLimits(int Soft, int HardCap, TimeSpan SlotWait, int ReservedForeground = 0)
{
    internal void Validate(QueueLane lane)
    {
        if (HardCap < 1)
            throw new ArgumentOutOfRangeException(nameof(HardCap), HardCap, $"Lane {lane}: HardCap must be at least 1.");
        if (Soft < 1 || Soft > HardCap)
            throw new ArgumentOutOfRangeException(nameof(Soft), Soft, $"Lane {lane}: Soft must be between 1 and HardCap.");
        if (ReservedForeground < 0 || ReservedForeground >= HardCap)
            throw new ArgumentOutOfRangeException(nameof(ReservedForeground), ReservedForeground,
                $"Lane {lane}: ReservedForeground must be between 0 and HardCap - 1.");
        if (SlotWait <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(SlotWait), SlotWait, $"Lane {lane}: SlotWait must be positive.");
    }
}

/// <summary>Options of the owner-local, process-bound <c>effects</c> outbox (§5.7, §12.4).</summary>
public sealed class FourLaneOutboxOptions
{
    /// <summary><c>control</c>: interrupt, steer, respond, detach, cancel, drain, takeover and lifecycle.</summary>
    public OutboxLaneLimits Control { get; set; } = new(8, 16, TimeSpan.FromSeconds(30));

    /// <summary>
    /// A turn only waits here while a server does its work, so the lane has no practical limit. The servers' free
    /// memory and processors decide how many turns make progress.
    /// </summary>
    public const int UnlimitedTurns = 100_000;

    /// <summary><c>turns</c>: model turns and tool execution; the last hard permit is reserved for foreground human turns.</summary>
    public OutboxLaneLimits Turns { get; set; } = new(64, UnlimitedTurns, TimeSpan.FromSeconds(10), ReservedForeground: 1);

    /// <summary><c>titles</c>: titles and digests.</summary>
    public OutboxLaneLimits Titles { get; set; } = new(3, 3, TimeSpan.FromSeconds(30));

    /// <summary><c>housekeeping</c>: checkpoints, compaction scavenging, purge, cache and journal sync.</summary>
    public OutboxLaneLimits Housekeeping { get; set; } = new(4, 8, TimeSpan.FromSeconds(30));

    /// <summary>Visibility timeout of a leased effect; renewed every half period while the effect is held.</summary>
    public TimeSpan VisibilityTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Leases a lane worker may hold beyond its hard cap while they wait for a permit.</summary>
    public int MaxWaitingLeasesPerLane { get; set; } = 64;

    /// <summary>Batch size of the startup retirement sweep.</summary>
    public int SweepBatchSize { get; set; } = 64;

    /// <summary>Upper bound of items one sweep inspects per lane (protects startup from an unbounded backlog).</summary>
    public int MaxSweepItemsPerLane { get; set; } = 100_000;

    /// <summary>Default <c>max_attempts</c> of an enqueued effect.</summary>
    public int DefaultMaxAttempts { get; set; } = 8;

    public OutboxLaneLimits GetLimits(QueueLane lane) => lane switch
    {
        QueueLane.Control => Control,
        QueueLane.Turns => Turns,
        QueueLane.Titles => Titles,
        QueueLane.Housekeeping => Housekeeping,
        _ => throw new ArgumentOutOfRangeException(nameof(lane), lane, "The effects outbox has no such lane."),
    };

    internal void Validate()
    {
        foreach (var lane in FourLaneOutbox.Lanes)
            GetLimits(lane).Validate(lane);
        if (VisibilityTimeout < TimeSpan.FromSeconds(1))
            throw new ArgumentOutOfRangeException(nameof(VisibilityTimeout), VisibilityTimeout, "VisibilityTimeout must be at least 1 s.");
        ArgumentOutOfRangeException.ThrowIfNegative(MaxWaitingLeasesPerLane);
        ArgumentOutOfRangeException.ThrowIfLessThan(SweepBatchSize, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxSweepItemsPerLane, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(DefaultMaxAttempts, 1);
    }
}
