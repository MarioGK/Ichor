using Noe.Primitives;

namespace Noe.Web.Realtime;

/// <summary>The subscriptions of one workspace and the position its pump has delivered.</summary>
internal sealed class WorkspaceFeed(WorkspaceId workspaceId, CancellationTokenSource cts) : IDisposable
{
    private readonly Lock _lock = new();
    private volatile RealtimeSubscription[] _subscriptions = [];
    private long _cursor;
    private bool _cursorIsEntry;

    public WorkspaceId WorkspaceId { get; } = workspaceId;

    public CancellationToken Token { get; } = cts.Token;

    // Assigned under the broker gate before a subscription can retire this feed.
    public Task Pump { get; set; } = Task.CompletedTask;

    public int Count => _subscriptions.Length;

    public RealtimeSubscription[] Snapshot => _subscriptions;

    public void Initialize(long cursor)
    {
        lock (_lock)
        {
            _cursor = cursor;
            _cursorIsEntry = false;
        }
    }

    public void Add(RealtimeSubscription subscription)
    {
        lock (_lock)
            AddLocked(subscription);
    }

    public void Remove(RealtimeSubscription subscription)
    {
        lock (_lock)
        {
            RealtimeSubscription[] current = _subscriptions;
            int index = Array.IndexOf(current, subscription);
            if (index < 0)
                return;

            if (current.Length == 1)
            {
                _subscriptions = [];
                return;
            }

            var next = new RealtimeSubscription[current.Length - 1];
            if (index > 0)
                Array.Copy(current, 0, next, 0, index);
            if (index < current.Length - 1)
                Array.Copy(current, index + 1, next, index, current.Length - index - 1);
            _subscriptions = next;
        }
    }

    /// <summary>
    /// Positions a subscription joining a running feed and adds it atomically with respect to <see cref="Advance"/>,
    /// so every committed entry is delivered exactly once: either by the pump (seq &gt; the cursor read here) or by
    /// the replay (seq &lt;= the cursor read here).
    /// </summary>
    public void Register(
        RealtimeSubscription subscription,
        long? from,
        long? knownHead,
        bool canReplay,
        out bool replay,
        out long target,
        out bool targetIsEntry,
        out CancellationToken replayToken)
    {
        lock (_lock)
        {
            replay = false;
            target = _cursor;
            targetIsEntry = _cursorIsEntry;
            replayToken = CancellationToken.None;

            long live = knownHead is { } kh ? Math.Max(_cursor, kh) : _cursor;
            if (from is { } f && knownHead is { } known && f > Math.Max(_cursor, known) && canReplay)
            {
                long aheadHead = Math.Max(_cursor, known);
                subscription.StartAfter(aheadHead);
                subscription.Resync(NoeRealtimeBroker.ReasonCursorAhead, aheadHead);
            }
            else if (from is { } g && canReplay && g < _cursor)
            {
                replay = true;
                replayToken = subscription.BeginReplay(g);
            }
            else
            {
                subscription.StartAfter(from ?? live);
            }

            AddLocked(subscription);
        }
    }

    public RealtimeSubscription[] Advance(long cursor)
    {
        lock (_lock)
        {
            _cursor = cursor;
            _cursorIsEntry = true;
            return _subscriptions;
        }
    }

    public void Dispose()
    {
        try
        {
            cts.Cancel();
        }
        finally
        {
            // Local-only feeds have no pump. A slow pump can outlive even the broker's shutdown timeout.
            if (Pump.IsCompleted)
                cts.Dispose();
            else
                _ = Pump.ContinueWith(static (_, state) => ((CancellationTokenSource)state!).Dispose(), cts,
                    CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }
    }

    private void AddLocked(RealtimeSubscription subscription)
    {
        RealtimeSubscription[] current = _subscriptions;
        var next = new RealtimeSubscription[current.Length + 1];
        if (current.Length > 0)
            Array.Copy(current, next, current.Length);
        next[current.Length] = subscription;
        _subscriptions = next;
    }
}
