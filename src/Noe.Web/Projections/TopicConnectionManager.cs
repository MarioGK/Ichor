using System.Collections.Concurrent;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections;

public sealed class TopicConnectionManagerOptions
{
    public TimeSpan CursorRetention { get; set; } = TimeSpan.FromMinutes(10);
}

public sealed record TopicConnectionRegistration(
    string ConnectionId,
    TopicConnectionState State,
    CancellationToken ConnectionToken,
    CancellationToken TopicsChangedToken);

/// <summary>
/// Thread-safe registry of multiplexed per-tab SSE connections and disconnected cursor retention.
/// Re-registering an existing connection ID cancels and replaces the prior connection immediately.
/// </summary>
public sealed class TopicConnectionManager : ITopicConnectionManager, IDisposable
{
    private static readonly TimeSpan AutoPruneInterval = TimeSpan.FromSeconds(30);
    private readonly ConcurrentDictionary<string, ConnectionEntry> _active = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, RetainedCursor> _cursors = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, PresenceEntry> _presence = new(StringComparer.Ordinal);
    private readonly TimeProvider _timeProvider;
    private readonly TimeSpan _cursorRetention;
    private long _lastPruneUtcTicks;
    private int _disposed;

    public TopicConnectionManager(TimeProvider? timeProvider = null, TopicConnectionManagerOptions? options = null)
    {
        _timeProvider = timeProvider ?? TimeProvider.System;
        _cursorRetention = options?.CursorRetention ?? TimeSpan.FromMinutes(10);
        if (_cursorRetention < TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(options), "CursorRetention must be non-negative.");
        }
    }

    public TimeSpan CursorRetention => _cursorRetention;
    public int ActiveConnectionCount => _active.Count;
    public int RetainedCursorCount => _cursors.Count;

    public TopicConnectionState Register(
        string connectionId,
        WorkspaceId workspaceId,
        UserId userId,
        TopicSet initialTopics,
        long initialCursorSeq)
    {
        return RegisterConnection(connectionId, workspaceId, userId, initialTopics, initialCursorSeq).State;
    }

    public TopicConnectionRegistration RegisterConnection(
        string connectionId,
        WorkspaceId workspaceId,
        UserId userId,
        TopicSet initialTopics,
        long initialCursorSeq,
        ProjectId? focusedProjectId = null,
        ThreadId? focusedThreadId = null,
        string? displayName = null,
        string? avatarUrl = null,
        Action<TopicSet>? onTopicsChanged = null)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionId);
        ArgumentNullException.ThrowIfNull(initialTopics);
        ArgumentOutOfRangeException.ThrowIfNegative(initialCursorSeq);

        var now = _timeProvider.GetUtcNow();
        PruneExpiredCursorsIfDue(now);
        var effectiveCursor = initialCursorSeq;
        if (effectiveCursor == 0 && TryGetCursor(connectionId, out var retainedSeq))
        {
            effectiveCursor = retainedSeq;
        }

        var state = new TopicConnectionState(
            connectionId,
            workspaceId,
            userId,
            initialTopics,
            effectiveCursor,
            focusedProjectId,
            focusedThreadId,
            ConnectedAt: now,
            LastSeenAt: now);

        var entry = new ConnectionEntry(state, onTopicsChanged);
        var registration = new TopicConnectionRegistration(
            connectionId,
            state,
            entry.ConnectionToken,
            entry.CurrentTopicsChangedToken());

        if (_active.TryRemove(connectionId, out var existing))
        {
            existing.CancelAndRecordCursor(_cursors, _timeProvider.GetUtcNow());
        }

        while (!_active.TryAdd(connectionId, entry))
        {
            if (_active.TryRemove(connectionId, out var racing))
            {
                racing.CancelAndRecordCursor(_cursors, _timeProvider.GetUtcNow());
            }
        }

        _cursors[connectionId] = new RetainedCursor(effectiveCursor, workspaceId, now);
        _presence[connectionId] = new PresenceEntry(
            connectionId,
            workspaceId,
            userId,
            displayName ?? userId.Value,
            avatarUrl,
            PresenceState.Online,
            focusedProjectId,
            focusedThreadId,
            TypingUntil: null,
            LastSeenAt: now);

        return registration;
    }

    public bool Unregister(string connectionId)
    {
        if (string.IsNullOrWhiteSpace(connectionId))
        {
            return false;
        }

        _presence.TryRemove(connectionId, out _);
        if (!_active.TryRemove(connectionId, out var entry))
        {
            return false;
        }

        var now = _timeProvider.GetUtcNow();
        entry.CancelAndRecordCursor(_cursors, now);
        return true;
    }

    public bool UpdateFocus(string connectionId, ProjectId? projectId, ThreadId? threadId, TopicSet topics)
    {
        ArgumentNullException.ThrowIfNull(topics);
        if (string.IsNullOrWhiteSpace(connectionId))
        {
            return false;
        }

        if (!_active.TryGetValue(connectionId, out var entry))
        {
            return false;
        }

        var now = _timeProvider.GetUtcNow();
        var updated = entry.UpdateFocus(projectId, threadId, topics, now);
        if (!updated)
        {
            return false;
        }

        if (_presence.TryGetValue(connectionId, out var existingPresence))
        {
            _presence[connectionId] = existingPresence with
            {
                ProjectId = projectId,
                ThreadId = threadId,
                LastSeenAt = now
            };
        }

        return true;
    }

    public ValueTask<bool> UpdateTopicsAsync(string connectionId, TopicSet topics, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(topics);
        if (string.IsNullOrWhiteSpace(connectionId))
        {
            return ValueTask.FromResult(false);
        }

        if (!_active.TryGetValue(connectionId, out var entry))
        {
            return ValueTask.FromResult(false);
        }

        var updated = entry.UpdateTopics(topics, _timeProvider.GetUtcNow());
        return ValueTask.FromResult(updated);
    }

    public bool AdvanceCursor(string connectionId, long cursorSeq)
    {
        if (string.IsNullOrWhiteSpace(connectionId) || cursorSeq < 0)
        {
            return false;
        }

        if (!_active.TryGetValue(connectionId, out var entry))
        {
            return false;
        }

        var now = _timeProvider.GetUtcNow();
        var state = entry.AdvanceCursor(cursorSeq, now);
        if (state is null)
        {
            return false;
        }

        _cursors[connectionId] = new RetainedCursor(state.CursorSeq, state.WorkspaceId, now);
        return true;
    }

    public TopicConnectionState? Get(string connectionId)
    {
        if (string.IsNullOrWhiteSpace(connectionId))
        {
            return null;
        }

        return _active.TryGetValue(connectionId, out var entry) ? entry.State : null;
    }

    public bool TryGetCursor(string connectionId, out long cursorSeq)
    {
        cursorSeq = 0;
        if (string.IsNullOrWhiteSpace(connectionId))
        {
            return false;
        }

        if (_active.TryGetValue(connectionId, out var active))
        {
            cursorSeq = active.State.CursorSeq;
            return true;
        }

        if (!_cursors.TryGetValue(connectionId, out var retained))
        {
            return false;
        }

        var now = _timeProvider.GetUtcNow();
        if (now - retained.LastSeenAt > _cursorRetention)
        {
            _cursors.TryRemove(new KeyValuePair<string, RetainedCursor>(connectionId, retained));
            return false;
        }

        cursorSeq = retained.CursorSeq;
        return true;
    }

    public int PruneExpiredCursors()
    {
        var now = _timeProvider.GetUtcNow();
        Volatile.Write(ref _lastPruneUtcTicks, now.UtcTicks);
        return PruneExpiredCursorsCore(now);
    }

    private void PruneExpiredCursorsIfDue(DateTimeOffset now)
    {
        if (_cursors.IsEmpty)
        {
            return;
        }

        long nowTicks = now.UtcTicks;
        long lastTicks = Volatile.Read(ref _lastPruneUtcTicks);
        if (lastTicks != 0 && nowTicks - lastTicks < AutoPruneInterval.Ticks)
        {
            return;
        }

        if (Interlocked.CompareExchange(ref _lastPruneUtcTicks, nowTicks, lastTicks) == lastTicks)
        {
            PruneExpiredCursorsCore(now);
        }
    }

    private int PruneExpiredCursorsCore(DateTimeOffset now)
    {
        var pruned = 0;
        foreach (var pair in _cursors)
        {
            if (_active.ContainsKey(pair.Key))
            {
                continue;
            }

            if (now - pair.Value.LastSeenAt > _cursorRetention)
            {
                if (_cursors.TryRemove(pair))
                {
                    pruned++;
                }
            }
        }

        return pruned;
    }

    public IReadOnlyList<TopicConnectionState> GetByWorkspace(WorkspaceId workspaceId)
    {
        var list = new List<TopicConnectionState>();
        foreach (var entry in _active.Values)
        {
            var state = entry.State;
            if (state.WorkspaceId == workspaceId)
            {
                list.Add(state);
            }
        }

        return list;
    }

    public bool HasFocus(TopicKey topic)
    {
        foreach (var entry in _active.Values)
        {
            if (entry.State.Topics.Matches(topic))
            {
                return true;
            }
        }

        return false;
    }

    public int GetActiveViewerCount(TopicKey topic)
    {
        var count = 0;
        foreach (var entry in _active.Values)
        {
            if (entry.State.Topics.Matches(topic))
            {
                count++;
            }
        }

        return count;
    }

    public int GetActiveViewerCount(WorkspaceId workspaceId)
    {
        var count = 0;
        foreach (var entry in _active.Values)
        {
            if (entry.State.WorkspaceId == workspaceId)
            {
                count++;
            }
        }

        return count;
    }

    public bool HasThreadFocus(ThreadId threadId)
    {
        var threadTopic = new TopicKey($"thread:{threadId.Value}");
        var tokenTopic = new TopicKey($"tokens:{threadId.Value}");
        foreach (var entry in _active.Values)
        {
            var state = entry.State;
            if (state.FocusedThreadId == threadId ||
                state.Topics.Matches(threadTopic) ||
                state.Topics.Matches(tokenTopic))
            {
                return true;
            }
        }

        return false;
    }

    public bool UpdatePresence(string connectionId, PresenceState state, DateTimeOffset? typingUntil = null)
    {
        if (string.IsNullOrWhiteSpace(connectionId) || !_presence.TryGetValue(connectionId, out var existing))
        {
            return false;
        }

        var now = _timeProvider.GetUtcNow();
        _presence[connectionId] = existing with
        {
            State = state,
            TypingUntil = typingUntil,
            LastSeenAt = now
        };
        return true;
    }

    public IReadOnlyList<PresenceMember> GetPresence(WorkspaceId workspaceId, ProjectId? projectId = null)
    {
        var now = _timeProvider.GetUtcNow();
        var byUser = new Dictionary<UserId, PresenceMember>();

        foreach (var entry in _presence.Values)
        {
            if (entry.WorkspaceId != workspaceId)
            {
                continue;
            }

            if (projectId is { } filterProject && entry.ProjectId != filterProject)
            {
                continue;
            }

            var effectiveState = entry.State;
            DateTimeOffset? effectiveTyping = entry.TypingUntil;
            if (effectiveState == PresenceState.Typing && effectiveTyping is { } until && until <= now)
            {
                effectiveState = PresenceState.Online;
                effectiveTyping = null;
            }

            var candidate = new PresenceMember(
                entry.UserId,
                entry.DisplayName,
                entry.AvatarUrl,
                effectiveState,
                entry.ProjectId,
                entry.ThreadId,
                effectiveTyping,
                entry.LastSeenAt);

            if (!byUser.TryGetValue(entry.UserId, out var current) ||
                PresencePriority(candidate.State) > PresencePriority(current.State) ||
                (candidate.State == current.State && candidate.LastSeenAt > current.LastSeenAt))
            {
                byUser[entry.UserId] = candidate;
            }
        }

        return byUser.Values
            .OrderByDescending(static m => PresencePriority(m.State))
            .ThenBy(static m => m.DisplayName, StringComparer.OrdinalIgnoreCase)
            .ToArray();
    }

    public CancellationToken? GetTopicsChangedToken(string connectionId)
    {
        if (string.IsNullOrWhiteSpace(connectionId))
        {
            return null;
        }

        return _active.TryGetValue(connectionId, out var entry) ? entry.CurrentTopicsChangedToken() : null;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        var now = _timeProvider.GetUtcNow();
        foreach (var key in _active.Keys.ToArray())
        {
            if (_active.TryRemove(key, out var entry))
            {
                entry.CancelAndRecordCursor(_cursors, now);
            }
        }

        _presence.Clear();
    }

    private static int PresencePriority(PresenceState state) => state switch
    {
        PresenceState.Typing => 3,
        PresenceState.Online => 2,
        PresenceState.Away => 1,
        _ => 0
    };

    private sealed record RetainedCursor(long CursorSeq, WorkspaceId WorkspaceId, DateTimeOffset LastSeenAt);

    private sealed record PresenceEntry(
        string ConnectionId,
        WorkspaceId WorkspaceId,
        UserId UserId,
        string DisplayName,
        string? AvatarUrl,
        PresenceState State,
        ProjectId? ProjectId,
        ThreadId? ThreadId,
        DateTimeOffset? TypingUntil,
        DateTimeOffset LastSeenAt);

    private sealed class ConnectionEntry
    {
        private readonly Lock _gate = new();
        private readonly CancellationTokenSource _connectionCts = new();
        private CancellationTokenSource _topicsChangedCts = new();
        private readonly Action<TopicSet>? _onTopicsChanged;
        private TopicConnectionState _state;
        private bool _closed;

        public ConnectionEntry(TopicConnectionState initialState, Action<TopicSet>? onTopicsChanged)
        {
            _state = initialState;
            _onTopicsChanged = onTopicsChanged;
            ConnectionToken = _connectionCts.Token;
        }

        public CancellationToken ConnectionToken { get; }

        public TopicConnectionState State
        {
            get
            {
                lock (_gate)
                {
                    return _state;
                }
            }
        }

        public CancellationToken CurrentTopicsChangedToken()
        {
            lock (_gate)
            {
                return _closed ? new CancellationToken(canceled: true) : _topicsChangedCts.Token;
            }
        }

        public bool UpdateFocus(ProjectId? projectId, ThreadId? threadId, TopicSet topics, DateTimeOffset now)
        {
            CancellationTokenSource? signalCts = null;
            lock (_gate)
            {
                if (_closed)
                {
                    return false;
                }

                var changed = !_state.Topics.Equals(topics) ||
                              _state.FocusedProjectId != projectId ||
                              _state.FocusedThreadId != threadId;

                _state = _state with
                {
                    FocusedProjectId = projectId,
                    FocusedThreadId = threadId,
                    Topics = topics,
                    LastSeenAt = now
                };

                if (changed)
                {
                    signalCts = _topicsChangedCts;
                    _topicsChangedCts = new CancellationTokenSource();
                }
            }

            if (signalCts is not null)
            {
                signalCts.Cancel();
                _onTopicsChanged?.Invoke(topics);
            }

            return true;
        }

        public bool UpdateTopics(TopicSet topics, DateTimeOffset now)
        {
            CancellationTokenSource? signalCts = null;
            lock (_gate)
            {
                if (_closed)
                {
                    return false;
                }

                var changed = !_state.Topics.Equals(topics);
                _state = _state with
                {
                    Topics = topics,
                    LastSeenAt = now
                };

                if (changed)
                {
                    signalCts = _topicsChangedCts;
                    _topicsChangedCts = new CancellationTokenSource();
                }
            }

            if (signalCts is not null)
            {
                signalCts.Cancel();
                _onTopicsChanged?.Invoke(topics);
            }

            return true;
        }

        public TopicConnectionState? AdvanceCursor(long cursorSeq, DateTimeOffset now)
        {
            lock (_gate)
            {
                if (_closed)
                {
                    return null;
                }

                var nextCursor = Math.Max(_state.CursorSeq, cursorSeq);
                _state = _state with
                {
                    CursorSeq = nextCursor,
                    LastSeenAt = now
                };
                return _state;
            }
        }

        public void CancelAndRecordCursor(ConcurrentDictionary<string, RetainedCursor> cursors, DateTimeOffset now)
        {
            CancellationTokenSource topicsCts;
            TopicConnectionState snapshot;
            lock (_gate)
            {
                if (_closed)
                {
                    return;
                }

                _closed = true;
                snapshot = _state with { LastSeenAt = now };
                _state = snapshot;
                topicsCts = _topicsChangedCts;
            }

            cursors[snapshot.ConnectionId] = new RetainedCursor(snapshot.CursorSeq, snapshot.WorkspaceId, now);
            // Timerless, unlinked CTS instances handed out externally must not be disposed on cancel,
            // so callers inspecting CancellationToken.WaitHandle never hit ObjectDisposedException.
            try
            {
                _connectionCts.Cancel();
            }
            finally
            {
                topicsCts.Cancel();
            }
        }
    }
}
