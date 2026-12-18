using System.Collections.Concurrent;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Provider.OpenCode.V2;

/// <summary>
/// Telemetry captured when an OpenCode v2 native compaction finishes.
/// </summary>
public sealed record OpenCodeV2CompactionSummary(
    string SessionId,
    string? Reason,
    string SummaryText,
    TokenUsage Usage,
    DateTimeOffset CompletedAt);

/// <summary>
/// Per-session mutual exclusion coordinator between OpenCode v2 native compaction events
/// and Noe's external compaction calls (<c>K04b</c>, Astra H15).
/// Guarantees native compaction and external compaction never run concurrently on the same session.
/// </summary>
public sealed class OpenCodeV2CompactionCoordinator
{
    public static readonly TimeSpan DefaultActiveLeaseTimeout = TimeSpan.FromMinutes(5);

    private sealed class SessionCompactionSlot
    {
        public readonly object Gate = new();
        public OwnerEpoch? OwnerEpoch;
        public bool NativeActive;
        public bool ExternalActive;
        public DateTimeOffset? NativeStartedAt;
        public DateTimeOffset? ExternalStartedAt;
        public string? ActiveReason;
        public string? ActiveInputId;
        public OpenCodeV2CompactionSummary? LastCompleted;
    }

    private readonly ConcurrentDictionary<string, SessionCompactionSlot> _slots = new(StringComparer.Ordinal);
    private readonly TimeProvider _timeProvider;
    private readonly TimeSpan _activeLeaseTimeout;

    public OpenCodeV2CompactionCoordinator(
        bool nativeBackgroundCompactionEnabled,
        TimeProvider? timeProvider = null,
        TimeSpan? activeLeaseTimeout = null)
    {
        NativeBackgroundCompactionEnabled = nativeBackgroundCompactionEnabled;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _activeLeaseTimeout = activeLeaseTimeout is { } t && t > TimeSpan.Zero ? t : DefaultActiveLeaseTimeout;
    }

    /// <summary>
    /// True only when the probed OpenCode v2 server is at least version <c>2.3.1</c> and background compaction is not disabled.
    /// </summary>
    public bool NativeBackgroundCompactionEnabled { get; }

    public bool IsCompactionInFlight(string sessionId)
    {
        if (!_slots.TryGetValue(sessionId, out var slot))
        {
            return false;
        }

        lock (slot.Gate)
        {
            ExpireStaleLeasesLocked(slot, _timeProvider.GetUtcNow());
            return slot.NativeActive || slot.ExternalActive;
        }
    }

    public bool IsNativeCompactionActive(string sessionId)
    {
        if (!_slots.TryGetValue(sessionId, out var slot))
        {
            return false;
        }

        lock (slot.Gate)
        {
            ExpireStaleLeasesLocked(slot, _timeProvider.GetUtcNow());
            return slot.NativeActive;
        }
    }

    public bool IsExternalCompactionActive(string sessionId)
    {
        if (!_slots.TryGetValue(sessionId, out var slot))
        {
            return false;
        }

        lock (slot.Gate)
        {
            ExpireStaleLeasesLocked(slot, _timeProvider.GetUtcNow());
            return slot.ExternalActive;
        }
    }

    /// <summary>
    /// Attempts to reserve the external compaction slot for <paramref name="sessionId"/>.
    /// Returns <c>false</c> if the epoch is stale, or if either OpenCode v2 native compaction or another external compaction is already active.
    /// </summary>
    public bool TryBeginExternalCompaction(string sessionId, OwnerEpoch? ownerEpoch = null)
    {
        var slot = GetOrCreateSlot(sessionId);
        lock (slot.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            ExpireStaleLeasesLocked(slot, now);

            if (ownerEpoch is { } reqEpoch)
            {
                if (slot.OwnerEpoch is { } slotEpoch && reqEpoch < slotEpoch)
                {
                    return false;
                }

                if (slot.OwnerEpoch is null || reqEpoch > slot.OwnerEpoch.Value)
                {
                    slot.OwnerEpoch = reqEpoch;
                }
            }

            if (slot.NativeActive || slot.ExternalActive)
            {
                return false;
            }

            slot.ExternalActive = true;
            slot.ExternalStartedAt = now;
            return true;
        }
    }

    /// <summary>
    /// Releases the external compaction slot for <paramref name="sessionId"/>.
    /// </summary>
    public void EndExternalCompaction(string sessionId, OwnerEpoch? ownerEpoch = null)
    {
        if (!_slots.TryGetValue(sessionId, out var slot))
        {
            return;
        }

        lock (slot.Gate)
        {
            if (ownerEpoch is { } reqEpoch && slot.OwnerEpoch is { } slotEpoch && reqEpoch != slotEpoch)
            {
                return;
            }

            slot.ExternalActive = false;
            slot.ExternalStartedAt = null;
        }
    }

    /// <summary>
    /// Marks OpenCode v2 native compaction as in-flight (triggered by SSE <c>session.compaction.started</c>,
    /// <c>session.inbox.enqueued</c> of type <c>compaction</c>, accepted async <c>POST /compact</c>,
    /// or a server <c>409 CompactionAlreadyRunningError</c>).
    /// </summary>
    public void MarkNativeCompactionStarted(
        string sessionId,
        string? reason = null,
        string? inputId = null,
        OwnerEpoch? ownerEpoch = null)
    {
        var slot = GetOrCreateSlot(sessionId);
        lock (slot.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            ExpireStaleLeasesLocked(slot, now);

            if (ownerEpoch is { } reqEpoch)
            {
                if (slot.OwnerEpoch is { } slotEpoch && reqEpoch < slotEpoch)
                {
                    return;
                }

                if (slot.OwnerEpoch is null || reqEpoch > slot.OwnerEpoch.Value)
                {
                    slot.OwnerEpoch = reqEpoch;
                }
            }

            slot.NativeActive = true;
            slot.NativeStartedAt = now;
            if (!string.IsNullOrWhiteSpace(reason))
            {
                slot.ActiveReason = reason;
            }

            if (!string.IsNullOrWhiteSpace(inputId))
            {
                slot.ActiveInputId = inputId;
            }
        }
    }

    /// <summary>
    /// Records a completed native compaction and releases the native exclusion lock for <paramref name="sessionId"/>.
    /// </summary>
    public OpenCodeV2CompactionSummary MarkNativeCompactionEnded(
        string sessionId,
        string? reason,
        string summaryText,
        TokenUsage usage,
        OwnerEpoch? ownerEpoch = null)
    {
        var slot = GetOrCreateSlot(sessionId);
        lock (slot.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            if (ownerEpoch is { } reqEpoch && slot.OwnerEpoch is { } slotEpoch && reqEpoch < slotEpoch)
            {
                return slot.LastCompleted ?? new OpenCodeV2CompactionSummary(
                    SessionId: sessionId,
                    Reason: reason,
                    SummaryText: summaryText,
                    Usage: usage,
                    CompletedAt: now);
            }

            if (ownerEpoch is { } newEpoch && (slot.OwnerEpoch is null || newEpoch > slot.OwnerEpoch.Value))
            {
                slot.OwnerEpoch = newEpoch;
            }

            var completed = new OpenCodeV2CompactionSummary(
                SessionId: sessionId,
                Reason: reason ?? slot.ActiveReason,
                SummaryText: summaryText,
                Usage: usage,
                CompletedAt: now);

            slot.NativeActive = false;
            slot.NativeStartedAt = null;
            slot.ActiveReason = null;
            slot.ActiveInputId = null;
            slot.LastCompleted = completed;
            return completed;
        }
    }

    /// <summary>
    /// Clears an in-flight native compaction flag on failure or session teardown so locks never stay wedged.
    /// </summary>
    public void ClearNativeCompaction(string sessionId, OwnerEpoch? ownerEpoch = null)
    {
        if (!_slots.TryGetValue(sessionId, out var slot))
        {
            return;
        }

        lock (slot.Gate)
        {
            if (ownerEpoch is { } reqEpoch && slot.OwnerEpoch is { } slotEpoch && reqEpoch < slotEpoch)
            {
                return;
            }

            slot.NativeActive = false;
            slot.NativeStartedAt = null;
            slot.ActiveReason = null;
            slot.ActiveInputId = null;
        }
    }

    public OpenCodeV2CompactionSummary? GetLastCompletedSummary(string sessionId)
    {
        if (!_slots.TryGetValue(sessionId, out var slot))
        {
            return null;
        }

        lock (slot.Gate)
        {
            return slot.LastCompleted;
        }
    }

    private void ExpireStaleLeasesLocked(SessionCompactionSlot slot, DateTimeOffset now)
    {
        if (_activeLeaseTimeout <= TimeSpan.Zero)
        {
            return;
        }

        if (slot.NativeActive && slot.NativeStartedAt is { } nativeStarted && (now - nativeStarted) >= _activeLeaseTimeout)
        {
            slot.NativeActive = false;
            slot.NativeStartedAt = null;
            slot.ActiveReason = null;
            slot.ActiveInputId = null;
        }

        if (slot.ExternalActive && slot.ExternalStartedAt is { } externalStarted && (now - externalStarted) >= _activeLeaseTimeout)
        {
            slot.ExternalActive = false;
            slot.ExternalStartedAt = null;
        }
    }

    private SessionCompactionSlot GetOrCreateSlot(string sessionId) =>
        _slots.GetOrAdd(sessionId, static _ => new SessionCompactionSlot());
}
