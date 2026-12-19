using System.Collections.Concurrent;
using Microsoft.Extensions.Options;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Web.Sse;

public enum NoeSseCloseReason
{
    None,

    /// <summary>A newer connection with the same <c>cid</c> took over (plan §18.5 rule 1).</summary>
    Replaced,

    /// <summary>The server is shutting the stream down.</summary>
    Shutdown,
}

/// <summary>One live <c>/sse/app</c> connection. Its state is <c>(cursor, topics, viewer)</c> only: no frame queue.</summary>
public sealed class NoeSseConnection : IDisposable
{
    private readonly CancellationTokenSource _closed = new();
    private readonly Lock _gate = new();
    private TaskCompletionSource _topicsChanged = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private NoeSseFocus _focus;
    private long _cursor;
    private long _lastSeenTicks;
    private int _closeReason;

    internal NoeSseConnection(string connectionId, NoeSseViewer viewer, NoeSseFocus focus, long cursor, DateTimeOffset connectedAt)
    {
        ConnectionId = connectionId;
        Viewer = viewer;
        _focus = focus;
        _cursor = cursor;
        ConnectedAt = connectedAt;
        _lastSeenTicks = connectedAt.UtcTicks;
    }

    public string ConnectionId { get; }
    public NoeSseViewer Viewer { get; }
    public DateTimeOffset ConnectedAt { get; }

    /// <summary>Cancelled when the connection must stop (replaced by a newer one with the same cid, or shutdown).</summary>
    public CancellationToken Closed => _closed.Token;

    public NoeSseCloseReason CloseReason => (NoeSseCloseReason)Volatile.Read(ref _closeReason);

    public long Cursor => Interlocked.Read(ref _cursor);

    public NoeSseFocus Focus
    {
        get
        {
            lock (_gate)
                return _focus;
        }
    }

    public TopicSet Topics => Focus.Topics;

    /// <summary>Completes the next time the focus (topic set) changes; read it before reading <see cref="Topics"/>.</summary>
    public Task TopicsChanged
    {
        get
        {
            lock (_gate)
                return _topicsChanged.Task;
        }
    }

    public DateTimeOffset LastSeenAt => new(Interlocked.Read(ref _lastSeenTicks), TimeSpan.Zero);

    /// <summary>Whether the tab reported window focus in its last heartbeat (desktop-active push escalation).</summary>
    public bool? ClientFocused { get; private set; }

    /// <summary>Milliseconds since the last user input, as reported by the tab's last heartbeat.</summary>
    public long? ClientIdleMs { get; private set; }

    public void SetFocus(NoeSseFocus focus)
    {
        ArgumentNullException.ThrowIfNull(focus);
        TaskCompletionSource previous;
        lock (_gate)
        {
            _focus = focus;
            previous = _topicsChanged;
            _topicsChanged = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        previous.TrySetResult();
    }

    public void AdvanceCursor(long cursor)
    {
        long current = Interlocked.Read(ref _cursor);
        while (cursor > current)
        {
            long seen = Interlocked.CompareExchange(ref _cursor, cursor, current);
            if (seen == current)
                return;
            current = seen;
        }
    }

    public void Touch(DateTimeOffset now, bool? focused = null, long? idleMs = null)
    {
        Interlocked.Exchange(ref _lastSeenTicks, now.UtcTicks);
        if (focused is not null)
            ClientFocused = focused;
        if (idleMs is not null)
            ClientIdleMs = idleMs;
    }

    public void Close(NoeSseCloseReason reason)
    {
        if (Interlocked.CompareExchange(ref _closeReason, (int)reason, (int)NoeSseCloseReason.None) != (int)NoeSseCloseReason.None)
            return;

        try
        {
            _closed.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // Already torn down.
        }
    }

    public void Dispose() => _closed.Dispose();
}

/// <summary>
/// Process-wide registry of live <c>/sse/app</c> connections keyed by <c>cid</c>, plus cursors and focus retained for
/// <see cref="NoeWebOptions.ReplayCursorTtl"/> after a disconnect (a watchdog reconnect is a fresh <c>@get</c> without
/// <c>Last-Event-ID</c>, so the server-side cursor is what makes it resume; F01 §5.3).
/// </summary>
public sealed class NoeSseConnectionRegistry
{
    private static readonly TimeSpan PruneInterval = TimeSpan.FromSeconds(30);

    private readonly Lock _gate = new();
    private readonly ConcurrentDictionary<string, NoeSseConnection> _active = new(StringComparer.Ordinal);
    private readonly Dictionary<string, RetainedState> _retained = new(StringComparer.Ordinal);
    private readonly TimeProvider _time;
    private readonly TimeSpan _ttl;
    private readonly int _maxRetained;
    private int _activeCount;
    private DateTimeOffset _lastPrune;

    public NoeSseConnectionRegistry(IOptions<NoeWebOptions> options, TimeProvider timeProvider)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(timeProvider);
        _time = timeProvider;
        _ttl = options.Value.ReplayCursorTtl;
        _maxRetained = Math.Max(16, options.Value.MaxRetainedCursors);
        _lastPrune = timeProvider.GetUtcNow();
    }

    public int ActiveCount => Volatile.Read(ref _activeCount);

    public int RetainedCount
    {
        get
        {
            lock (_gate)
                return _retained.Count;
        }
    }

    /// <summary>
    /// Registers a new connection for <paramref name="connectionId"/> and closes any older connection with the same id.
    /// </summary>
    public NoeSseConnection Attach(string connectionId, NoeSseViewer viewer, NoeSseFocus focus, long cursor)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        ArgumentNullException.ThrowIfNull(focus);
        DateTimeOffset now = _time.GetUtcNow();
        var connection = new NoeSseConnection(connectionId, viewer, focus, cursor, now);
        NoeSseConnection? previous;
        lock (_gate)
        {
            bool existed = _active.TryGetValue(connectionId, out previous);
            _active[connectionId] = connection;
            if (!existed)
                Volatile.Write(ref _activeCount, _activeCount + 1);
            _retained.Remove(connectionId);
            PruneIfDue(now);
        }

        previous?.Close(NoeSseCloseReason.Replaced);
        return connection;
    }

    /// <summary>
    /// Removes <paramref name="connection"/> if it is still the current one for its id and retains its cursor and
    /// focus. Returns <see langword="false"/> when a newer connection had already replaced it.
    /// </summary>
    public bool Detach(NoeSseConnection connection)
    {
        ArgumentNullException.ThrowIfNull(connection);
        DateTimeOffset now = _time.GetUtcNow();
        lock (_gate)
        {
            if (!_active.TryGetValue(connection.ConnectionId, out var current) || !ReferenceEquals(current, connection))
                return false;

            if (_active.TryRemove(connection.ConnectionId, out _))
                Volatile.Write(ref _activeCount, _activeCount - 1);
            if (_ttl > TimeSpan.Zero)
            {
                _retained[connection.ConnectionId] = new RetainedState(
                    connection.Viewer.UserId, connection.Cursor, connection.Focus, now + _ttl);
                TrimRetained();
            }

            PruneIfDue(now);
            return true;
        }
    }

    public NoeSseConnection? GetActive(string connectionId) =>
        _active.TryGetValue(connectionId, out NoeSseConnection? connection) ? connection : null;

    /// <summary>The cursor and focus retained for a recently disconnected tab of the same user.</summary>
    public bool TryGetRetained(string connectionId, UserId userId, out long cursor, out NoeSseFocus? focus)
    {
        DateTimeOffset now = _time.GetUtcNow();
        lock (_gate)
        {
            if (_retained.TryGetValue(connectionId, out var state) && state.UserId == userId && state.ExpiresAt > now)
            {
                cursor = state.Cursor;
                focus = state.Focus;
                return true;
            }
        }

        cursor = 0;
        focus = null;
        return false;
    }

    /// <summary>
    /// Lets a full-page render pre-set the focus (and render position) of the tab it is about to serve, so the first
    /// <c>/sse/app</c> request subscribes to the right topics without waiting for <c>/cmd/ui/focus</c>.
    /// </summary>
    public void SeedFocus(string connectionId, UserId userId, NoeSseFocus focus, long cursor)
    {
        ArgumentNullException.ThrowIfNull(focus);
        if (!NoeConnectionIds.IsValid(connectionId))
            throw new ArgumentException("Invalid connection id.", nameof(connectionId));

        DateTimeOffset now = _time.GetUtcNow();
        NoeSseConnection? active;
        lock (_gate)
        {
            active = _active.GetValueOrDefault(connectionId);
            if (active is null)
            {
                _retained[connectionId] = new RetainedState(userId, cursor, focus, now + (_ttl > TimeSpan.Zero ? _ttl : PruneInterval));
                TrimRetained();
            }
        }

        if (active is not null && active.Viewer.UserId == userId)
            active.SetFocus(focus);
    }

    /// <summary>Closes every live connection (host shutdown); clients reconnect and replay.</summary>
    public void CloseAll(NoeSseCloseReason reason = NoeSseCloseReason.Shutdown)
    {
        NoeSseConnection[] connections;
        lock (_gate)
            connections = [.. _active.Values];

        foreach (var connection in connections)
            connection.Close(reason);
    }

    private void PruneIfDue(DateTimeOffset now)
    {
        if (now - _lastPrune < PruneInterval)
            return;

        _lastPrune = now;
        List<string>? expired = null;
        foreach (var (cid, state) in _retained)
        {
            if (state.ExpiresAt <= now)
                (expired ??= []).Add(cid);
        }

        if (expired is null)
            return;

        foreach (string cid in expired)
            _retained.Remove(cid);
    }

    private void TrimRetained()
    {
        while (_retained.Count > _maxRetained)
        {
            string? oldest = null;
            DateTimeOffset oldestExpiry = DateTimeOffset.MaxValue;
            foreach (var (cid, state) in _retained)
            {
                if (state.ExpiresAt < oldestExpiry)
                {
                    oldest = cid;
                    oldestExpiry = state.ExpiresAt;
                }
            }

            if (oldest is null)
                return;
            _retained.Remove(oldest);
        }
    }

    private sealed record RetainedState(UserId UserId, long Cursor, NoeSseFocus Focus, DateTimeOffset ExpiresAt);
}
