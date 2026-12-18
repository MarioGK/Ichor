using System.Collections.Frozen;

namespace Noe.Events.Coalescing;

/// <summary>
/// Bucket key grouping coalesced events by <c>(projectId, prNumber?, headSha?, eventFamily)</c> (§16.2, Astra M17).
/// Including <see cref="HeadSha"/> guarantees passing events on a new head never silently supersede failing events on an older head.
/// </summary>
public readonly record struct CoalescingBucketKey
{
    public CoalescingBucketKey(
        string projectId,
        int? prNumber,
        string? headSha,
        string eventFamily)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(projectId);
        ArgumentException.ThrowIfNullOrWhiteSpace(eventFamily);

        ProjectId = projectId;
        PrNumber = prNumber;
        HeadSha = string.IsNullOrWhiteSpace(headSha) ? null : headSha;
        EventFamily = eventFamily;
    }

    public string ProjectId { get; }

    public int? PrNumber { get; }

    public string? HeadSha { get; }

    public string EventFamily { get; }
}

/// <summary>
/// Why a coalescing bucket was flushed.
/// </summary>
public enum CoalescingFlushReason
{
    QuietWindowElapsed = 0,
    MaxDeadlineReached = 1,
    TerminalEvent = 2,
    BucketCapacityReached = 3,
    ManualFlush = 4,
}

/// <summary>
/// Configuration for <see cref="DeadlineBoundedCoalescer"/>.
/// Enforces a sliding quiet window between 1 s and 300 s and a hard maximum flush deadline.
/// </summary>
public sealed class CoalescingOptions
{
    public static readonly TimeSpan MinQuietWindow = TimeSpan.FromSeconds(1);
    public static readonly TimeSpan MaxQuietWindow = TimeSpan.FromSeconds(300);
    public static readonly TimeSpan DefaultQuietWindow = TimeSpan.FromSeconds(10);
    public static readonly TimeSpan DefaultMaxDelay = TimeSpan.FromSeconds(120);

    public static readonly FrozenSet<string> DefaultTerminalEventTypes = new[]
    {
        "pr.merged",
        "pr.closed",
        "pr.checks_failed",
        "branch.checks_failed",
        "checks_failed",
        "checks.failed",
        "checks.completed",
        "main.updated",
        "proof_of_work.verified",
        "proof_of_work.failed",
    }.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

    public TimeSpan QuietWindow { get; init; } = DefaultQuietWindow;

    public TimeSpan MaxDelay { get; init; } = DefaultMaxDelay;

    public int MaxEventsPerBucket { get; init; } = 1000;

    public IReadOnlySet<string> TerminalEventTypes { get; init; } = DefaultTerminalEventTypes;

    internal FrozenSet<string> ValidateAndBuildTerminalSet()
    {
        if (QuietWindow < MinQuietWindow || QuietWindow > MaxQuietWindow)
        {
            throw new ArgumentOutOfRangeException(
                nameof(QuietWindow),
                QuietWindow,
                $"QuietWindow must be between {MinQuietWindow.TotalSeconds}s and {MaxQuietWindow.TotalSeconds}s.");
        }

        if (MaxDelay < QuietWindow)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxDelay),
                MaxDelay,
                $"MaxDelay ({MaxDelay}) must be greater than or equal to QuietWindow ({QuietWindow}).");
        }

        if (MaxEventsPerBucket < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxEventsPerBucket),
                MaxEventsPerBucket,
                "MaxEventsPerBucket must be at least 1.");
        }

        ArgumentNullException.ThrowIfNull(TerminalEventTypes);

        return TerminalEventTypes is FrozenSet<string> frozen && frozen.Comparer.Equals(StringComparer.OrdinalIgnoreCase)
            ? frozen
            : TerminalEventTypes.ToFrozenSet(StringComparer.OrdinalIgnoreCase);
    }
}

/// <summary>
/// An incoming event submitted to <see cref="DeadlineBoundedCoalescer"/>.
/// </summary>
public sealed record CoalesceableEvent(
    string EventId,
    string EventType,
    CoalescingBucketKey BucketKey,
    string? PayloadJson = null,
    bool IsTerminal = false);

/// <summary>
/// Immutable snapshot of a currently buffered coalescing bucket (suitable for persistence as <c>coalescing_buckets</c>).
/// </summary>
public sealed record CoalescingBucketSnapshot(
    CoalescingBucketKey Key,
    DateTimeOffset FirstEventAt,
    DateTimeOffset LastEventAt,
    DateTimeOffset NextFlushAt,
    DateTimeOffset MaxFlushAt,
    bool ClampedByMaxDeadline,
    IReadOnlyList<CoalesceableEvent> Events);

/// <summary>
/// A flushed batch emitted by <see cref="DeadlineBoundedCoalescer"/>, preserving all events in arrival order.
/// </summary>
public sealed record CoalescedBatch(
    CoalescingBucketKey Key,
    CoalescingFlushReason Reason,
    DateTimeOffset FirstEventAt,
    DateTimeOffset FlushedAt,
    DateTimeOffset MaxFlushAt,
    IReadOnlyList<CoalesceableEvent> Events);

/// <summary>
/// Outcome of ingesting a single event into <see cref="DeadlineBoundedCoalescer"/>.
/// </summary>
public sealed record CoalesceDecision(
    bool FlushedImmediately,
    CoalescedBatch? FlushedBatch,
    CoalescingBucketSnapshot? PendingBucket);
