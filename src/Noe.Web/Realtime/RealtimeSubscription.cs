using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Threading.Channels;
using Noe.Abstractions.Ui;
using Noe.Primitives;

namespace Noe.Web.Realtime;

/// <summary>One consumer (a circuit or a hub stream) of one workspace.</summary>
internal sealed class RealtimeSubscription : INoeRealtimeSubscription
{
    private readonly NoeRealtimeBroker _broker;
    private readonly Lock _lock = new();
    private readonly Channel<NoeRealtimeEvent> _channel;
    private CancellationTokenSource? _replayCts;
    private bool _replayRunning;
    private ITimer? _flushTimer;
    private PendingDelta? _pending;
    private List<RoutedEvent>? _replayBuffer;
    private bool _replayOverflow;
    private long _deliveredThrough;
    private long _lastSequence;
    private ProjectId? _focusedProject;
    private ThreadId? _focusedThread;
    private int _resyncCount;
    private bool _disposed;

    public RealtimeSubscription(NoeRealtimeBroker broker, NoeRealtimeSubscriptionFilter filter)
    {
        _broker = broker;
        WorkspaceId = filter.WorkspaceId;
        UserId = filter.UserId;
        _focusedProject = filter.FocusedProjectId;
        _focusedThread = filter.FocusedThreadId;
        SubscriptionId = "rt_" + Guid.CreateVersion7().ToString("N");
        _channel = Channel.CreateBounded<NoeRealtimeEvent>(new BoundedChannelOptions(broker.Options.ChannelCapacity)
        {
            FullMode = BoundedChannelFullMode.Wait,
            SingleReader = false, // the producer side drains the backlog on resync
            SingleWriter = false,
            AllowSynchronousContinuations = false,
        });
    }

    public string SubscriptionId { get; }

    public WorkspaceId WorkspaceId { get; }

    public UserId UserId { get; }

    public long LastSequence => Volatile.Read(ref _lastSequence);

    public ProjectId? FocusedProjectId
    {
        get
        {
            lock (_lock)
                return _focusedProject;
        }
    }

    public ThreadId? FocusedThreadId
    {
        get
        {
            lock (_lock)
                return _focusedThread;
        }
    }

    /// <summary>How many times this subscription was reset with <see cref="NoeRealtimeBroker.ResyncEventName"/>.</summary>
    public int ResyncCount => Volatile.Read(ref _resyncCount);

    /// <summary>Events waiting in the bounded channel.</summary>
    public int QueuedCount => _channel.Reader.Count;

    internal WorkspaceFeed? Feed { get; private set; }

    internal bool IsReplaying
    {
        get
        {
            lock (_lock)
                return _replayBuffer is not null;
        }
    }

    internal void Attach(WorkspaceFeed feed) => Feed = feed;

    internal void StartAfter(long sequence)
    {
        lock (_lock)
            _deliveredThrough = sequence;
    }

    internal CancellationToken BeginReplay(long fromSequence)
    {
        lock (_lock)
        {
            _deliveredThrough = fromSequence;
            _replayBuffer = [];
            _replayCts ??= new CancellationTokenSource();
            _replayRunning = true;
            return _replayCts.Token;
        }
    }

    internal void FinishReplayCts()
    {
        CancellationTokenSource? cts;
        lock (_lock)
        {
            _replayRunning = false;
            cts = _replayCts;
            _replayCts = null;
        }

        cts?.Dispose();
    }

    public async IAsyncEnumerable<NoeRealtimeEvent> ReadAllAsync([EnumeratorCancellation] CancellationToken ct)
    {
        ChannelReader<NoeRealtimeEvent> reader = _channel.Reader;
        while (await reader.WaitToReadAsync(ct).ConfigureAwait(false))
        {
            while (reader.TryRead(out NoeRealtimeEvent? evt))
            {
                if (!NoeRealtimeBroker.IsLocalSequence(evt.Sequence))
                {
                    long current = Volatile.Read(ref _lastSequence);
                    if (evt.Sequence > current)
                        Volatile.Write(ref _lastSequence, evt.Sequence);
                }

                yield return evt;
            }
        }
    }

    public ValueTask UpdateFocusAsync(ProjectId? projectId, ThreadId? threadId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_lock)
        {
            _focusedProject = projectId;
            _focusedThread = threadId;
            if (_pending is { } pending && !Matches(pending.First))
            {
                _pending = null; // a half-merged tail of a thread the viewer left is dropped, not flushed
                _flushTimer?.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
            }
        }

        return ValueTask.CompletedTask;
    }

    internal void Offer(RoutedEvent evt)
    {
        lock (_lock)
        {
            if (_disposed)
                return;
            OfferLocked(evt);
        }
    }

    internal void OfferBatch(ReadOnlySpan<RoutedEvent> batch)
    {
        if (batch.IsEmpty)
            return;

        lock (_lock)
        {
            if (_disposed)
                return;

            foreach (RoutedEvent evt in batch)
                OfferLocked(evt);
        }
    }

    internal void DeliverReplayed(RoutedEvent evt)
    {
        lock (_lock)
        {
            if (_disposed || evt.Event.Sequence <= _deliveredThrough)
                return;
            DeliverLocked(evt);
        }
    }

    internal void EndReplay(string? resyncReason, long head, long retentionFloor, long replayTarget)
    {
        lock (_lock)
        {
            if (_disposed || _replayBuffer is not { } buffer)
                return;

            _replayBuffer = null;
            bool overflow = _replayOverflow;
            _replayOverflow = false;
            if (resyncReason is not null || overflow)
            {
                if (overflow)
                {
                    _deliveredThrough = Math.Max(_deliveredThrough, head);
                }
                else if (resyncReason == NoeRealtimeBroker.ReasonRetentionFloor)
                {
                    long floorResume = retentionFloor > 0 ? retentionFloor - 1 : 0;
                    _deliveredThrough = Math.Max(_deliveredThrough, Math.Max(floorResume, replayTarget));
                }
                else
                {
                    _deliveredThrough = Math.Max(_deliveredThrough, replayTarget);
                }

                ResyncLocked(resyncReason ?? NoeRealtimeBroker.ReasonReplayOverflow, head);
            }

            foreach (RoutedEvent evt in buffer)
            {
                if (!evt.IsLocal && evt.Event.Sequence <= _deliveredThrough)
                    continue;
                DeliverLocked(evt);
            }
        }
    }

    internal void OnRetentionFloor(long floor, long head)
    {
        lock (_lock)
        {
            if (_disposed || floor <= 0 || _deliveredThrough >= floor - 1)
                return;
            _deliveredThrough = floor - 1;
            ResyncLocked(NoeRealtimeBroker.ReasonRetentionFloor, head);
        }
    }

    internal void Resync(string reason, long head)
    {
        lock (_lock)
        {
            if (_disposed)
                return;
            ResyncLocked(reason, head);
        }
    }

    /// <summary>Ends the reader without unregistering (broker shutdown).</summary>
    internal void Complete()
    {
        CancellationTokenSource? replayCts;
        bool disposeReplayCts;
        ITimer? flushTimer;
        lock (_lock)
        {
            _disposed = true;
            _pending = null;
            _replayBuffer = null;
            flushTimer = _flushTimer;
            _flushTimer = null;
            replayCts = _replayCts;
            disposeReplayCts = !_replayRunning;
            if (disposeReplayCts)
                _replayCts = null;
        }

        CancelReplayCts(replayCts, disposeReplayCts);
        flushTimer?.Dispose();
        _channel.Writer.TryComplete();
    }

    public ValueTask DisposeAsync()
    {
        CancellationTokenSource? replayCts;
        bool disposeReplayCts;
        ITimer? flushTimer;
        lock (_lock)
        {
            _disposed = true;
            _pending = null;
            _replayBuffer = null;
            flushTimer = _flushTimer;
            _flushTimer = null;
            replayCts = _replayCts;
            disposeReplayCts = !_replayRunning;
            if (disposeReplayCts)
                _replayCts = null;
        }

        CancelReplayCts(replayCts, disposeReplayCts);
        flushTimer?.Dispose();
        _channel.Writer.TryComplete();
        _broker.Unregister(this);
        return ValueTask.CompletedTask;
    }

    private static void CancelReplayCts(CancellationTokenSource? replayCts, bool dispose)
    {
        if (replayCts is null)
            return;
        try
        {
            replayCts.Cancel();
        }
        catch (ObjectDisposedException)
        {
        }

        if (dispose)
            replayCts.Dispose();
    }

    private void OfferLocked(RoutedEvent evt)
    {
        if (!evt.IsLocal && evt.Event.Sequence <= _deliveredThrough)
            return;
        if (_replayBuffer is { } buffer)
        {
            if (_replayOverflow)
                return;
            if (buffer.Count >= _broker.Options.ChannelCapacity)
            {
                _replayOverflow = true;
                buffer.Clear();
                return;
            }

            buffer.Add(evt);
            return;
        }

        DeliverLocked(evt);
    }

    private bool Matches(RoutedEvent evt)
    {
        if (evt.Recipient is { } recipient && !string.Equals(recipient, UserId.Value, StringComparison.Ordinal))
            return false;
        if (!evt.ThreadScoped)
            return true;
        if (_focusedThread is not { } focused || evt.Thread is not { } thread || thread != focused)
            return false;
        return _focusedProject is not { } project || evt.Event.ProjectId is not { } eventProject || eventProject == project;
    }

    private void DeliverLocked(RoutedEvent evt)
    {
        if (evt.Event.WorkspaceId != WorkspaceId)
            return; // never cross a workspace boundary, whatever a producer claims
        if (!Matches(evt))
        {
            if (!evt.IsLocal && evt.Event.Sequence > _deliveredThrough)
                _deliveredThrough = evt.Event.Sequence;
            return;
        }

        TimeSpan window = _broker.Options.CoalesceWindow;
        if (evt.Delta is not null && window > TimeSpan.Zero)
        {
            if (_pending is { } pending && pending.CanMerge(evt)
                && pending.Length + evt.Delta.Text.Length <= _broker.Options.MaxCoalescedChars)
            {
                pending.Merge(evt);
                if (!evt.IsLocal && evt.Event.Sequence > _deliveredThrough)
                    _deliveredThrough = evt.Event.Sequence;
                return;
            }

            FlushPendingLocked();
            if (!evt.IsLocal && evt.Event.Sequence > _deliveredThrough)
                _deliveredThrough = evt.Event.Sequence;
            _pending = new PendingDelta(evt);
            _flushTimer ??= _broker.Time.CreateTimer(
                static state => ((RealtimeSubscription)state!).OnFlushTimer(),
                this,
                Timeout.InfiniteTimeSpan,
                Timeout.InfiniteTimeSpan);
            _flushTimer.Change(window, Timeout.InfiniteTimeSpan);
            return;
        }

        FlushPendingLocked();
        if (!evt.IsLocal && evt.Event.Sequence > _deliveredThrough)
            _deliveredThrough = evt.Event.Sequence;
        WriteLocked(evt.Event);
    }

    private void OnFlushTimer()
    {
        lock (_lock)
        {
            if (!_disposed)
                FlushPendingLocked();
        }
    }

    private void FlushPendingLocked()
    {
        if (_pending is not { } pending)
            return;
        _pending = null;
        _flushTimer?.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        WriteLocked(pending.Build());
    }

    private void WriteLocked(NoeRealtimeEvent evt)
    {
        if (!_channel.Writer.TryWrite(evt))
            ResyncLocked(NoeRealtimeBroker.ReasonSlowConsumer, _broker.CurrentHeadSequence);
    }

    private void ResyncLocked(string reason, long head)
    {
        _pending = null;
        _flushTimer?.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        while (_channel.Reader.TryRead(out _))
        {
            // Drop the backlog: the client re-fetches a snapshot instead.
        }

        Interlocked.Increment(ref _resyncCount);
        long resumeAt = Math.Max(_deliveredThrough, 0);
        string payload = JsonSerializer.Serialize(new ResyncPayload(reason, resumeAt, head), NoeRealtimeJson.Default.ResyncPayload);
        _channel.Writer.TryWrite(new NoeRealtimeEvent(
            resumeAt,
            NoeRealtimeBroker.ResyncEventName,
            WorkspaceId,
            null,
            null,
            payload,
            _broker.Time.GetUtcNow()));
    }
}
