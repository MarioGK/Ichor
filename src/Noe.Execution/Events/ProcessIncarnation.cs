using System.Collections.Concurrent;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>
/// The boot incarnation of this process. Every owner-local (class L) outbox item is stamped with it, so an item left
/// behind by a crashed or restarted process is recognized and retired instead of replayed (§4.1, §12.4).
/// </summary>
public sealed class ProcessIncarnation
{
    public ProcessIncarnation(Guid id, DateTimeOffset bootedAt)
    {
        if (id == Guid.Empty)
            throw new ArgumentException("A process incarnation id cannot be empty.", nameof(id));
        Id = id;
        BootedAt = bootedAt;
    }

    /// <summary>Process boot incarnation id (<c>Guid.CreateVersion7()</c>).</summary>
    public Guid Id { get; }

    public DateTimeOffset BootedAt { get; }

    /// <summary>Creates a fresh incarnation; call once per process boot.</summary>
    public static ProcessIncarnation Boot(TimeProvider? timeProvider = null)
    {
        var now = (timeProvider ?? TimeProvider.System).GetUtcNow();
        return new ProcessIncarnation(Guid.CreateVersion7(now), now);
    }

    public override string ToString() => Id.ToString("D");
}

/// <summary>
/// Local view of the current owner epoch per thread. Advanced by ownership changes (and by sessions opened at a newer
/// epoch); never moves backwards. Effects and provider events from an older epoch are fenced.
/// </summary>
public interface IOwnerEpochTracker
{
    /// <summary>Current known epoch, or <see langword="null"/> when this process has never seen the thread.</summary>
    OwnerEpoch? GetCurrent(ThreadId threadId);

    /// <summary>Raises the current epoch to at least <paramref name="epoch"/> and returns the resulting current epoch.</summary>
    OwnerEpoch Advance(ThreadId threadId, OwnerEpoch epoch);

    /// <summary>True when a newer epoch than <paramref name="epoch"/> is known for the thread.</summary>
    bool IsStale(ThreadId threadId, OwnerEpoch epoch);
}

/// <summary>Thread-safe in-memory <see cref="IOwnerEpochTracker"/>.</summary>
public sealed class OwnerEpochTracker : IOwnerEpochTracker
{
    private readonly ConcurrentDictionary<ThreadId, OwnerEpoch> _epochs = new();

    public OwnerEpoch? GetCurrent(ThreadId threadId) =>
        _epochs.TryGetValue(threadId, out var epoch) ? epoch : null;

    public OwnerEpoch Advance(ThreadId threadId, OwnerEpoch epoch)
    {
        RequireThread(threadId);
        return _epochs.AddOrUpdate(threadId, static (_, candidate) => candidate, static (_, existing, candidate) => candidate > existing ? candidate : existing, epoch);
    }

    public bool IsStale(ThreadId threadId, OwnerEpoch epoch) =>
        _epochs.TryGetValue(threadId, out var current) && current > epoch;

    internal static void RequireThread(ThreadId threadId)
    {
        if (string.IsNullOrEmpty(threadId.Value))
            throw new ArgumentException("ThreadId must be set.", nameof(threadId));
    }
}
