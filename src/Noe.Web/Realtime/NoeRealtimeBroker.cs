using System.Collections.Concurrent;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Primitives;
using Noe.Web.Streaming;

namespace Noe.Web.Realtime;

/// <summary>
/// The shared real-time fan-out behind Blazor Interactive Server circuits and the <see cref="NoeRealtimeHub"/>.
/// <list type="bullet">
/// <item><b>One pump per active workspace.</b> <see cref="IEventStream.SubscribeAsync"/> is workspace-scoped, so the
/// broker runs exactly one background reader per workspace that has at least one live subscription (woken by the
/// stream's own commit signal; restarted after <see cref="NoeRealtimeOptions.PollInterval"/> if the stream faults) and
/// fans every committed <see cref="Noe.Contracts.Queues.StreamEntry"/> out to all of that workspace's subscriptions. A
/// subscription never reads the stream itself, except for a bounded catch-up replay on reconnect.</item>
/// <item><b>Strict workspace isolation.</b> Subscriptions are registered under their workspace only, and every
/// delivery re-checks <see cref="NoeRealtimeEvent.WorkspaceId"/> against the subscription's workspace.</item>
/// <item><b>Local events.</b> <see cref="PublishLocalAsync"/> delivers in-process events immediately. They get
/// sequence numbers from a separate monotonic space starting at <see cref="LocalSequenceBase"/>, so they never collide
/// with committed stream sequences and never move <see cref="INoeRealtimeSubscription.LastSequence"/> (the resume
/// cursor only ever names committed stream positions).</item>
/// <item><b>Backpressure.</b> Each subscription owns a bounded channel (<see cref="NoeRealtimeOptions.ChannelCapacity"/>,
/// <see cref="System.Threading.Channels.BoundedChannelFullMode.Wait"/>) that producers only ever <c>TryWrite</c> into:
/// a consumer that falls that far behind has its backlog dropped and replaced by a single
/// <see cref="ResyncEventName"/> event, so a stalled tab can neither grow server memory nor slow down the pump or any
/// other tab.</item>
/// <item><b>Delta batching.</b> Consecutive <c>token.delta</c> events for the same (thread, block) are merged per
/// subscription for <see cref="NoeRealtimeOptions.CoalesceWindow"/> (~one 60 fps frame).</item>
/// </list>
/// </summary>
public sealed partial class NoeRealtimeBroker : INoeRealtimeBroker, IHostedService, IAsyncDisposable, IDisposable
{
    /// <summary>Tells a client to drop its incremental state and re-fetch a snapshot.</summary>
    public const string ResyncEventName = "stream.resync";

    /// <summary>First sequence number of the in-process (<see cref="PublishLocalAsync"/>) sequence space.</summary>
    public const long LocalSequenceBase = 1L << 62;

    internal const string ReasonSlowConsumer = "slow_consumer";
    internal const string ReasonRetentionFloor = "behind_retention_floor";
    internal const string ReasonCursorAhead = "cursor_ahead";
    internal const string ReasonReplayOverflow = "replay_overflow";
    internal const string ReasonReplayTimeout = "replay_timeout";
    internal const string ReasonReplayFailed = "replay_failed";

    private readonly IEventStream? _events;
    private readonly NoeRealtimeOptions _options;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly Lock _gate = new();
    private readonly ConcurrentDictionary<WorkspaceId, WorkspaceFeed> _feeds = new();
    private readonly HashSet<Task> _background = [];
    private readonly CancellationTokenSource _shutdown = new();
    private readonly SemaphoreSlim _replayGate;
    private long _localSequence = LocalSequenceBase;
    private long _observedHead;
    private int _stopped;
    private int _disposed;

    public NoeRealtimeBroker(
        IEventStream? events = null,
        NoeRealtimeOptions? options = null,
        TimeProvider? timeProvider = null,
        ILogger<NoeRealtimeBroker>? logger = null)
    {
        _events = events;
        _options = options ?? new NoeRealtimeOptions();
        _options.Validate();
        _time = timeProvider ?? TimeProvider.System;
        _logger = (ILogger?)logger ?? NullLogger.Instance;
        _replayGate = new SemaphoreSlim(_options.MaxConcurrentReplays, _options.MaxConcurrentReplays);
    }

    /// <summary><see langword="true"/> for sequences assigned by <see cref="PublishLocalAsync"/>.</summary>
    public static bool IsLocalSequence(long sequence) => sequence >= LocalSequenceBase;

    /// <summary>
    /// The newest committed stream sequence the broker knows of: the stream's own head when it reports one, else the
    /// highest sequence a pump has delivered. Local sequences never count.
    /// </summary>
    public long CurrentHeadSequence => Math.Max(Volatile.Read(ref _observedHead), NoeStreamHeads.TryGet(_events) ?? 0);

    /// <summary>Live subscriptions across all workspaces (diagnostics and tests).</summary>
    public int ActiveSubscriptionCount
    {
        get
        {
            int count = 0;
            foreach (KeyValuePair<WorkspaceId, WorkspaceFeed> entry in _feeds)
                count += entry.Value.Count;
            return count;
        }
    }

    /// <summary>Workspaces with a running pump (diagnostics and tests).</summary>
    public int ActiveWorkspaceCount => _feeds.Count;

    internal IEventStream? Events => _events;

    internal NoeRealtimeOptions Options => _options;

    internal TimeProvider Time => _time;

    internal ILogger Logger => _logger;

    internal SemaphoreSlim ReplayGate => _replayGate;

    public ValueTask<INoeRealtimeSubscription> SubscribeAsync(NoeRealtimeSubscriptionFilter filter, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(filter);
        ct.ThrowIfCancellationRequested();
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _stopped) != 0, this);
        if (string.IsNullOrEmpty(filter.WorkspaceId.Value))
            throw new ArgumentException("A realtime subscription needs a workspace.", nameof(filter));
        if (string.IsNullOrEmpty(filter.UserId.Value))
            throw new ArgumentException("A realtime subscription needs a user.", nameof(filter));

        long? from = filter.FromSequence is { } requested && requested >= 0 && !IsLocalSequence(requested) ? requested : null;
        long? knownHead = TryGetKnownHeadSequence();
        var subscription = new RealtimeSubscription(this, filter);

        WorkspaceFeed feed;
        bool startPump = false;
        long pumpFrom = 0;
        long replayTarget = 0;
        bool replay = false;
        bool replayTargetIsEntry = false;
        CancellationToken replayToken = CancellationToken.None;

        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(Volatile.Read(ref _stopped) != 0, this);
            if (!_feeds.TryGetValue(filter.WorkspaceId, out WorkspaceFeed? existing))
            {
                existing = new WorkspaceFeed(filter.WorkspaceId, CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token));
                startPump = _events is not null;
                long fallbackHead = knownHead ?? Volatile.Read(ref _observedHead);
                if (from is { } f && knownHead is { } kh && f > kh && _events is not null)
                {
                    // The client resumes from a position this server never reached (restart, fresh stream).
                    pumpFrom = kh;
                    existing.Initialize(pumpFrom);
                    subscription.StartAfter(kh);
                    subscription.Resync(ReasonCursorAhead, kh);
                }
                else
                {
                    // The first subscriber of a workspace replays through the shared pump itself: exact and gap-free.
                    pumpFrom = from ?? fallbackHead;
                    existing.Initialize(pumpFrom);
                    subscription.StartAfter(from ?? fallbackHead);
                }

                existing.Add(subscription);
                _feeds[filter.WorkspaceId] = existing;
            }
            else
            {
                existing.Register(
                    subscription,
                    from,
                    knownHead,
                    _events is not null,
                    out replay,
                    out replayTarget,
                    out replayTargetIsEntry,
                    out replayToken);
            }

            feed = existing;
            subscription.Attach(feed);
            if (startPump)
            {
                feed.Pump = Task.Run(() => WorkspacePump.RunAsync(this, feed, pumpFrom, feed.Token));
                TrackLocked(feed.Pump);
            }

            if (replay)
                TrackLocked(Task.Run(() => WorkspacePump.ReplayAsync(this, subscription, from!.Value, replayTarget, replayTargetIsEntry, replayToken)));
        }

        return ValueTask.FromResult<INoeRealtimeSubscription>(subscription);
    }

    public ValueTask PublishLocalAsync(NoeRealtimeEvent evt, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(evt);
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrEmpty(evt.WorkspaceId.Value))
            throw new ArgumentException("A realtime event needs a workspace.", nameof(evt));
        ArgumentException.ThrowIfNullOrEmpty(evt.EventName);
        if (Volatile.Read(ref _stopped) != 0)
            return ValueTask.CompletedTask;

        if (!_feeds.TryGetValue(evt.WorkspaceId, out WorkspaceFeed? feed))
            return ValueTask.CompletedTask;
        RealtimeSubscription[] targets = feed.Snapshot;
        if (targets.Length == 0)
            return ValueTask.CompletedTask;

        long sequence = Interlocked.Increment(ref _localSequence);
        NoeRealtimeEvent stamped = evt with
        {
            Sequence = sequence,
            PayloadJson = string.IsNullOrEmpty(evt.PayloadJson) ? "{}" : evt.PayloadJson,
            CreatedAt = evt.CreatedAt == default ? _time.GetUtcNow() : evt.CreatedAt,
        };

        RoutedEvent routed = RoutedEvent.Create(stamped, isLocal: true);
        foreach (RealtimeSubscription subscription in targets)
            subscription.Offer(routed);
        return ValueTask.CompletedTask;
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        if (Interlocked.Exchange(ref _stopped, 1) != 0)
            return;

        RealtimeSubscription[] all;
        Task[] background;
        lock (_gate)
        {
            all = CollectSubscriptionsLocked();
            background = [.. _background];
        }

        await _shutdown.CancelAsync().ConfigureAwait(false);
        foreach (RealtimeSubscription subscription in all)
            subscription.Complete();

        try
        {
            await Task.WhenAll(background).WaitAsync(_options.ShutdownTimeout, _time, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is TimeoutException or OperationCanceledException)
        {
            Log.ShutdownTimedOut(_logger);
        }

        lock (_gate)
        {
            foreach (KeyValuePair<WorkspaceId, WorkspaceFeed> entry in _feeds)
                entry.Value.Dispose();
            _feeds.Clear();
        }
    }

    public async ValueTask DisposeAsync()
    {
        await StopAsync(CancellationToken.None).ConfigureAwait(false);
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _shutdown.Dispose();
            _replayGate.Dispose();
        }
    }

    /// <summary>
    /// Synchronous teardown for containers disposed without <c>DisposeAsync</c>: signals every pump, replay and reader
    /// to stop without waiting for them.
    /// </summary>
    public void Dispose()
    {
        if (Interlocked.Exchange(ref _stopped, 1) == 0)
        {
            RealtimeSubscription[] all;
            lock (_gate)
            {
                all = CollectSubscriptionsLocked();
                foreach (KeyValuePair<WorkspaceId, WorkspaceFeed> entry in _feeds)
                    entry.Value.Dispose();
                _feeds.Clear();
            }

            _shutdown.Cancel();
            foreach (RealtimeSubscription subscription in all)
                subscription.Complete();
        }

        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _shutdown.Dispose();
            _replayGate.Dispose();
        }
    }

    internal void Unregister(RealtimeSubscription subscription)
    {
        WorkspaceFeed? stopped = null;
        lock (_gate)
        {
            if (subscription.Feed is not { } feed || !_feeds.TryGetValue(feed.WorkspaceId, out WorkspaceFeed? current) || !ReferenceEquals(current, feed))
                return;

            feed.Remove(subscription);
            if (feed.Count == 0)
            {
                _feeds.TryRemove(feed.WorkspaceId, out _);
                stopped = feed;
            }
        }

        stopped?.Dispose();
    }

    internal void ObserveHead(long sequence)
    {
        long current = Volatile.Read(ref _observedHead);
        while (sequence > current)
        {
            long seen = Interlocked.CompareExchange(ref _observedHead, sequence, current);
            if (seen == current)
                return;
            current = seen;
        }
    }

    /// <summary>Thread-scoped events are only delivered to subscriptions focused on that thread.</summary>
    internal static bool IsThreadScoped(string eventName) =>
        eventName is NoeStreamKinds.TokenDelta
            or NoeStreamKinds.BlockFinal
            or NoeStreamKinds.MessageCreated
            or "message.append"
            or "message.completed"
            or NoeStreamKinds.Typing
            or "thread.status"
        || eventName.StartsWith("turn.", StringComparison.Ordinal);

    /// <summary>
    /// Returns the committed stream head when the underlying stream reports its position, or <see langword="null"/>
    /// when unknown (so streams without <see cref="INoeStreamPosition"/> never falsely trigger <c>cursor_ahead</c>).
    /// </summary>
    private long? TryGetKnownHeadSequence() =>
        NoeStreamHeads.TryGet(_events) is { } streamHead
            ? Math.Max(Volatile.Read(ref _observedHead), streamHead)
            : null;

    private RealtimeSubscription[] CollectSubscriptionsLocked()
    {
        var list = new List<RealtimeSubscription>();
        foreach (KeyValuePair<WorkspaceId, WorkspaceFeed> entry in _feeds)
            list.AddRange(entry.Value.Snapshot);
        return list.ToArray();
    }

    private void TrackLocked(Task task)
    {
        _background.Add(task);
        _ = task.ContinueWith(
            static (t, state) =>
            {
                var broker = (NoeRealtimeBroker)state!;
                lock (broker._gate)
                    broker._background.Remove(t);
            },
            this,
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
    }

    internal static partial class Log
    {
        [LoggerMessage(EventId = 1, Level = LogLevel.Warning, Message = "Realtime pump for workspace {WorkspaceId} faulted; retrying.")]
        public static partial void PumpFaulted(ILogger logger, string workspaceId, Exception exception);

        [LoggerMessage(EventId = 2, Level = LogLevel.Warning, Message = "Realtime replay for workspace {WorkspaceId} faulted; resyncing the subscriber.")]
        public static partial void ReplayFaulted(ILogger logger, string workspaceId, Exception exception);

        [LoggerMessage(EventId = 3, Level = LogLevel.Warning, Message = "Realtime broker background work did not stop in time.")]
        public static partial void ShutdownTimedOut(ILogger logger);
    }
}

/// <summary>Payload of a <see cref="NoeRealtimeBroker.ResyncEventName"/> event.</summary>
/// <param name="Reason">Why the stream was reset (<c>slow_consumer</c>, <c>behind_retention_floor</c>, …).</param>
/// <param name="ResumeSequence">The committed position the subscription continues after.</param>
/// <param name="HeadSequence">The newest committed position the server knew of.</param>
public sealed record ResyncPayload(string Reason, long ResumeSequence, long HeadSequence);

[System.Text.Json.Serialization.JsonSourceGenerationOptions(PropertyNamingPolicy = System.Text.Json.Serialization.JsonKnownNamingPolicy.CamelCase)]
[System.Text.Json.Serialization.JsonSerializable(typeof(ResyncPayload))]
internal sealed partial class NoeRealtimeJson : System.Text.Json.Serialization.JsonSerializerContext;
