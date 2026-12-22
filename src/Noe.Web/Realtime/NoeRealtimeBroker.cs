using System.Buffers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Web.Streaming;

namespace Noe.Web.Realtime;

/// <summary>
/// The shared real-time fan-out behind Blazor Interactive Server circuits and the <see cref="NoeRealtimeHub"/>.
/// <list type="bullet">
/// <item><b>One pump per active workspace.</b> <see cref="IEventStream.SubscribeAsync"/> is workspace-scoped, so the
/// broker runs exactly one background reader per workspace that has at least one live subscription (woken by the
/// stream's own commit signal; restarted after <see cref="NoeRealtimeOptions.PollInterval"/> if the stream faults) and
/// fans every committed <see cref="StreamEntry"/> out to all of that workspace's subscriptions. A subscription never
/// reads the stream itself, except for a bounded catch-up replay on reconnect.</item>
/// <item><b>Strict workspace isolation.</b> Subscriptions are registered under their workspace only, and every
/// delivery re-checks <see cref="NoeRealtimeEvent.WorkspaceId"/> against the subscription's workspace.</item>
/// <item><b>Local events.</b> <see cref="PublishLocalAsync"/> delivers in-process events immediately. They get
/// sequence numbers from a separate monotonic space starting at <see cref="LocalSequenceBase"/>, so they never collide
/// with committed stream sequences and never move <see cref="INoeRealtimeSubscription.LastSequence"/> (the resume
/// cursor only ever names committed stream positions).</item>
/// <item><b>Backpressure.</b> Each subscription owns a bounded channel (<see cref="NoeRealtimeOptions.ChannelCapacity"/>,
/// <see cref="BoundedChannelFullMode.Wait"/>) that producers only ever <c>TryWrite</c> into: a consumer that falls that
/// far behind has its backlog dropped and replaced by a single <see cref="ResyncEventName"/> event, so a stalled tab
/// can neither grow server memory nor slow down the pump or any other tab.</item>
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

    private const string PumpConnectionId = "noe-realtime-pump";
    private const string ReplayConnectionId = "noe-realtime-replay";

    private readonly IEventStream? _events;
    private readonly NoeRealtimeOptions _options;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly Lock _gate = new();
    private readonly Dictionary<WorkspaceId, WorkspaceFeed> _feeds = [];
    private readonly HashSet<Task> _background = [];
    private readonly CancellationTokenSource _shutdown = new();
    private long _localSequence = LocalSequenceBase;
    private long _observedHead;
    private int _stopped;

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
            lock (_gate)
                return _feeds.Values.Sum(static f => f.Count);
        }
    }

    /// <summary>Workspaces with a running pump (diagnostics and tests).</summary>
    public int ActiveWorkspaceCount
    {
        get
        {
            lock (_gate)
                return _feeds.Count;
        }
    }

    internal NoeRealtimeOptions Options => _options;

    internal TimeProvider Time => _time;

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
        long liveHead = CurrentHeadSequence;
        var subscription = new Subscription(this, filter);

        WorkspaceFeed feed;
        bool startPump = false;
        long pumpFrom = 0;
        long replayTarget = 0;
        bool replay = false;
        bool replayTargetIsEntry = false;
        string? resync = null;

        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(Volatile.Read(ref _stopped) != 0, this);
            if (!_feeds.TryGetValue(filter.WorkspaceId, out WorkspaceFeed? existing))
            {
                existing = new WorkspaceFeed(filter.WorkspaceId, CancellationTokenSource.CreateLinkedTokenSource(_shutdown.Token));
                _feeds.Add(filter.WorkspaceId, existing);
                startPump = _events is not null;
                if (from is { } f && f > liveHead && _events is not null)
                {
                    // The client resumes from a position this server never reached (restart, fresh stream).
                    resync = ReasonCursorAhead;
                    pumpFrom = liveHead;
                }
                else
                {
                    // The first subscriber of a workspace replays through the shared pump itself: exact and gap-free.
                    pumpFrom = from ?? liveHead;
                }

                existing.Initialize(pumpFrom);
                subscription.StartAfter(resync is null ? from ?? liveHead : liveHead);
                existing.Add(subscription);
            }
            else
            {
                existing.Register(subscription, from, liveHead, _events is not null, out replay, out replayTarget, out replayTargetIsEntry, out resync);
            }

            feed = existing;
            subscription.Attach(feed);
            if (startPump)
            {
                feed.Pump = Task.Run(() => RunPumpAsync(feed, pumpFrom, feed.Token));
                Track(feed.Pump);
            }
            if (replay)
                Track(Task.Run(() => ReplayAsync(subscription, from!.Value, replayTarget, replayTargetIsEntry, subscription.ReplayToken)));
        }

        if (resync is not null)
            subscription.Resync(resync, liveHead);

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

        long sequence = Interlocked.Increment(ref _localSequence);
        NoeRealtimeEvent stamped = evt with
        {
            Sequence = sequence,
            PayloadJson = string.IsNullOrEmpty(evt.PayloadJson) ? "{}" : evt.PayloadJson,
            CreatedAt = evt.CreatedAt == default ? _time.GetUtcNow() : evt.CreatedAt,
        };

        Subscription[] targets;
        lock (_gate)
        {
            if (!_feeds.TryGetValue(evt.WorkspaceId, out WorkspaceFeed? feed))
                return ValueTask.CompletedTask;
            targets = feed.Snapshot;
        }

        RoutedEvent routed = RoutedEvent.Create(stamped, isLocal: true);
        foreach (Subscription subscription in targets)
            subscription.Offer(routed);
        return ValueTask.CompletedTask;
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        if (Interlocked.Exchange(ref _stopped, 1) != 0)
            return;

        Subscription[] all;
        Task[] background;
        lock (_gate)
        {
            all = [.. _feeds.Values.SelectMany(static f => f.Snapshot)];
            background = [.. _background];
        }

        await _shutdown.CancelAsync().ConfigureAwait(false);
        foreach (Subscription subscription in all)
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
            foreach (WorkspaceFeed feed in _feeds.Values)
                feed.Dispose();
            _feeds.Clear();
        }
    }

    public async ValueTask DisposeAsync()
    {
        await StopAsync(CancellationToken.None).ConfigureAwait(false);
        _shutdown.Dispose();
    }

    /// <summary>
    /// Synchronous teardown for containers disposed without <c>DisposeAsync</c>: signals every pump, replay and reader
    /// to stop without waiting for them.
    /// </summary>
    public void Dispose()
    {
        if (Interlocked.Exchange(ref _stopped, 1) != 0)
            return;

        Subscription[] all;
        lock (_gate)
        {
            all = [.. _feeds.Values.SelectMany(static f => f.Snapshot)];
            foreach (WorkspaceFeed feed in _feeds.Values)
                feed.Dispose();
            _feeds.Clear();
        }

        _shutdown.Cancel();
        foreach (Subscription subscription in all)
            subscription.Complete();
    }

    internal void Unregister(Subscription subscription)
    {
        WorkspaceFeed? stopped = null;
        lock (_gate)
        {
            if (subscription.Feed is not { } feed || !_feeds.TryGetValue(feed.WorkspaceId, out WorkspaceFeed? current) || !ReferenceEquals(current, feed))
                return;

            feed.Remove(subscription);
            if (feed.Count == 0)
            {
                _feeds.Remove(feed.WorkspaceId);
                stopped = feed;
            }
        }

        stopped?.Dispose();
    }

    private void Track(Task task)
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

    private void ObserveHead(long sequence)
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

    private async Task RunPumpAsync(WorkspaceFeed feed, long afterSeq, CancellationToken ct)
    {
        IEventStream events = _events!;
        var request = new StreamSubscription(feed.WorkspaceId, TopicSet.All, _options.PumpBatchSize, IncludeRetentionFloorReset: true, PumpConnectionId);
        long cursor = afterSeq;
        long reportedFloor = 0;

        while (!ct.IsCancellationRequested)
        {
            try
            {
                await foreach (StreamBatch batch in events.SubscribeAsync(request, cursor, ct).ConfigureAwait(false))
                {
                    if (batch.BehindRetentionFloor && batch.RetentionFloor > reportedFloor)
                    {
                        reportedFloor = batch.RetentionFloor;
                        foreach (Subscription subscription in feed.Snapshot)
                            subscription.OnRetentionFloor(batch.RetentionFloor, CurrentHeadSequence);
                    }

                    if (batch.Entries.Count == 0)
                        continue;

                    List<RoutedEvent>? routed = null;
                    long last = cursor;
                    foreach (StreamEntry entry in batch.Entries)
                    {
                        if (entry.WorkspaceId != feed.WorkspaceId || entry.Seq <= last)
                            continue;
                        last = entry.Seq;
                        (routed ??= new List<RoutedEvent>(batch.Entries.Count)).Add(RoutedEvent.Create(ToEvent(entry), isLocal: false, Recipient(entry)));
                    }

                    if (routed is null)
                        continue;

                    cursor = last;
                    ObserveHead(last);
                    Subscription[] targets = feed.Advance(last);
                    foreach (RoutedEvent evt in routed)
                    {
                        foreach (Subscription subscription in targets)
                            subscription.Offer(evt);
                    }
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                Log.PumpFaulted(_logger, feed.WorkspaceId.Value, ex);
            }

            try
            {
                await Task.Delay(_options.PollInterval, _time, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }

    private async Task ReplayAsync(Subscription subscription, long fromSeq, long target, bool targetIsEntry, CancellationToken ct)
    {
        IEventStream events = _events!;
        var request = new StreamSubscription(subscription.WorkspaceId, TopicSet.All, _options.PumpBatchSize, IncludeRetentionFloorReset: true, ReplayConnectionId);
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
        string? resync = null;
        Task<bool>? pending = null;
        IAsyncEnumerator<StreamBatch>? enumerator = null;
        long started = _time.GetTimestamp();
        try
        {
            enumerator = events.SubscribeAsync(request, fromSeq, stop.Token).GetAsyncEnumerator(stop.Token);
            while (true)
            {
                TimeSpan remaining = _options.ReplayTimeout - _time.GetElapsedTime(started);
                if (remaining <= TimeSpan.Zero)
                {
                    resync = ReasonReplayTimeout;
                    break;
                }

                ValueTask<bool> move = enumerator.MoveNextAsync();
                bool has;
                if (move.IsCompleted)
                {
                    has = move.Result;
                }
                else
                {
                    pending = move.AsTask();
                    // When the target is the seq of a delivered entry the stream will reach it exactly. Otherwise the
                    // target is the pump's start position: everything up to it was already committed when the pump
                    // started, so a stream that goes quiet for the settle window has nothing older left to give.
                    TimeSpan wait = targetIsEntry ? remaining : TimeSpan.FromTicks(Math.Min(remaining.Ticks, _options.ReplaySettle.Ticks));
                    Task finished = await Task.WhenAny(pending, Task.Delay(wait, _time, ct)).ConfigureAwait(false);
                    if (!ReferenceEquals(finished, pending))
                    {
                        if (targetIsEntry)
                            resync = ReasonReplayTimeout;
                        break;
                    }

                    has = await pending.ConfigureAwait(false);
                    pending = null;
                }

                if (!has)
                    break;

                StreamBatch batch = enumerator.Current;
                if (batch.BehindRetentionFloor)
                {
                    resync = ReasonRetentionFloor;
                    break;
                }

                bool reached = false;
                foreach (StreamEntry entry in batch.Entries)
                {
                    if (entry.WorkspaceId != subscription.WorkspaceId)
                        continue;
                    if (entry.Seq > target)
                    {
                        reached = true;
                        break;
                    }

                    subscription.DeliverReplayed(RoutedEvent.Create(ToEvent(entry), isLocal: false, Recipient(entry)));
                    if (entry.Seq == target)
                    {
                        reached = true;
                        break;
                    }
                }

                if (reached)
                    break;
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex)
        {
            Log.ReplayFaulted(_logger, subscription.WorkspaceId.Value, ex);
            resync = ReasonReplayFailed;
        }
        finally
        {
            await stop.CancelAsync().ConfigureAwait(false);
            if (pending is not null)
            {
                try
                {
                    await pending.ConfigureAwait(false);
                }
                catch (Exception)
                {
                    // Cancelled on purpose: the replay is over.
                }
            }

            if (enumerator is not null)
            {
                try
                {
                    await enumerator.DisposeAsync().ConfigureAwait(false);
                }
                catch (Exception)
                {
                    // Disposal of a cancelled enumerator may surface the cancellation.
                }
            }
        }

        subscription.EndReplay(resync, CurrentHeadSequence);
    }

    private static NoeRealtimeEvent ToEvent(StreamEntry entry) =>
        new(entry.Seq, entry.Kind, entry.WorkspaceId, entry.ProjectId, entry.ThreadId, entry.PayloadJson, entry.CreatedAt);

    /// <summary>The only user allowed to receive an entry published to a <c>user:</c> topic, or null for everyone.</summary>
    private static string? Recipient(StreamEntry entry) =>
        entry.Topic.Value is { } topic && topic.StartsWith(NoeTopics.UserPrefix, StringComparison.Ordinal)
            ? topic[NoeTopics.UserPrefix.Length..]
            : null;

    /// <summary>Thread-scoped events are only delivered to subscriptions focused on that thread.</summary>
    internal static bool IsThreadScoped(string eventName) =>
        eventName is NoeStreamKinds.TokenDelta or NoeStreamKinds.BlockFinal or NoeStreamKinds.MessageCreated
        || eventName.StartsWith("turn.", StringComparison.Ordinal);

    private static partial class Log
    {
        [LoggerMessage(EventId = 1, Level = LogLevel.Warning, Message = "Realtime pump for workspace {WorkspaceId} faulted; retrying.")]
        public static partial void PumpFaulted(ILogger logger, string workspaceId, Exception exception);

        [LoggerMessage(EventId = 2, Level = LogLevel.Warning, Message = "Realtime replay for workspace {WorkspaceId} faulted; resyncing the subscriber.")]
        public static partial void ReplayFaulted(ILogger logger, string workspaceId, Exception exception);

        [LoggerMessage(EventId = 3, Level = LogLevel.Warning, Message = "Realtime broker background work did not stop in time.")]
        public static partial void ShutdownTimedOut(ILogger logger);
    }

    /// <summary>The subscriptions of one workspace and the position its pump has delivered.</summary>
    internal sealed class WorkspaceFeed(WorkspaceId workspaceId, CancellationTokenSource cts) : IDisposable
    {
        private readonly Lock _lock = new();
        private Subscription[] _subscriptions = [];
        private long _cursor;
        private bool _cursorIsEntry;

        public WorkspaceId WorkspaceId { get; } = workspaceId;

        public CancellationToken Token { get; } = cts.Token;

        // Assigned under the broker gate before a subscription can retire this feed.
        public Task Pump { get; set; } = Task.CompletedTask;

        public int Count
        {
            get
            {
                lock (_lock)
                    return _subscriptions.Length;
            }
        }

        public Subscription[] Snapshot
        {
            get
            {
                lock (_lock)
                    return _subscriptions;
            }
        }

        public void Initialize(long cursor)
        {
            lock (_lock)
            {
                _cursor = cursor;
                _cursorIsEntry = false;
            }
        }

        public void Add(Subscription subscription)
        {
            lock (_lock)
                _subscriptions = [.. _subscriptions, subscription];
        }

        public void Remove(Subscription subscription)
        {
            lock (_lock)
                _subscriptions = [.. _subscriptions.Where(s => !ReferenceEquals(s, subscription))];
        }

        /// <summary>
        /// Positions a subscription joining a running feed and adds it atomically with respect to <see cref="Advance"/>,
        /// so every committed entry is delivered exactly once: either by the pump (seq &gt; the cursor read here) or by
        /// the replay (seq &lt;= the cursor read here).
        /// </summary>
        public void Register(
            Subscription subscription,
            long? from,
            long liveHead,
            bool canReplay,
            out bool replay,
            out long target,
            out bool targetIsEntry,
            out string? resync)
        {
            lock (_lock)
            {
                replay = false;
                target = _cursor;
                targetIsEntry = _cursorIsEntry;
                resync = null;
                long live = Math.Max(_cursor, liveHead);
                if (from is { } f && f > live && canReplay)
                {
                    resync = ReasonCursorAhead;
                    subscription.StartAfter(live);
                }
                else if (from is { } g && canReplay && g < _cursor)
                {
                    replay = true;
                    subscription.BeginReplay(g);
                }
                else
                {
                    subscription.StartAfter(from ?? live);
                }

                _subscriptions = [.. _subscriptions, subscription];
            }
        }

        public Subscription[] Advance(long cursor)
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
    }

    /// <summary>A delivered event plus the routing facts computed once per fan-out instead of once per subscriber.</summary>
    internal sealed class RoutedEvent
    {
        private RoutedEvent(NoeRealtimeEvent evt, bool isLocal, bool threadScoped, ThreadId? thread, TokenDelta? delta, string? recipient)
        {
            Recipient = recipient;
            Event = evt;
            IsLocal = isLocal;
            ThreadScoped = threadScoped;
            Thread = thread;
            Delta = delta;
        }

        public NoeRealtimeEvent Event { get; }

        public bool IsLocal { get; }

        public bool ThreadScoped { get; }

        public ThreadId? Thread { get; }

        public TokenDelta? Delta { get; }

        /// <summary>When set, only this user may receive the event.</summary>
        public string? Recipient { get; }

        public static RoutedEvent Create(NoeRealtimeEvent evt, bool isLocal, string? recipient = null)
        {
            bool threadScoped = IsThreadScoped(evt.EventName);
            if (!threadScoped)
                return new RoutedEvent(evt, isLocal, false, evt.ThreadId, null, recipient);

            TokenDelta? delta = null;
            string? payloadThread = null;
            if (evt.EventName == NoeStreamKinds.TokenDelta || evt.ThreadId is null)
                (payloadThread, delta) = ReadPayload(evt);

            ThreadId? thread = evt.ThreadId ?? (ThreadId.TryParse(payloadThread, out ThreadId parsed) ? parsed : null);
            return new RoutedEvent(evt, isLocal, true, thread, delta, recipient);
        }

        private static (string? Thread, TokenDelta? Delta) ReadPayload(NoeRealtimeEvent evt)
        {
            try
            {
                using JsonDocument doc = JsonDocument.Parse(evt.PayloadJson);
                if (doc.RootElement.ValueKind != JsonValueKind.Object)
                    return (null, null);

                JsonElement root = doc.RootElement;
                string? thread = root.TryGetProperty("threadId", out JsonElement t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
                if (evt.EventName != NoeStreamKinds.TokenDelta
                    || !root.TryGetProperty("text", out JsonElement text) || text.ValueKind != JsonValueKind.String)
                    return (thread, null);

                string? block = root.TryGetProperty("blockId", out JsonElement b) && b.ValueKind == JsonValueKind.String ? b.GetString() : null;
                int count = root.TryGetProperty("count", out JsonElement c) && c.TryGetInt32(out int n) && n > 0 ? n : 1;
                string deltaThread = thread ?? evt.ThreadId?.Value ?? string.Empty;
                return (thread, new TokenDelta(deltaThread, block, text.GetString() ?? string.Empty, count));
            }
            catch (JsonException)
            {
                return (null, null);
            }
        }
    }

    internal sealed record TokenDelta(string ThreadId, string? BlockId, string Text, int Count);

    /// <summary>Consecutive <c>token.delta</c> events for one (thread, block) waiting to be merged into one.</summary>
    private sealed class PendingDelta(RoutedEvent first)
    {
        private readonly StringBuilder _text = new(first.Delta!.Text);
        private NoeRealtimeEvent _last = first.Event;
        private int _count = first.Delta!.Count;
        private int _merged = 1;

        public RoutedEvent First { get; } = first;

        public int Length => _text.Length;

        public bool CanMerge(RoutedEvent next) =>
            next.IsLocal == First.IsLocal
            && next.Event.WorkspaceId == First.Event.WorkspaceId
            && string.Equals(next.Delta!.ThreadId, First.Delta!.ThreadId, StringComparison.Ordinal)
            && string.Equals(next.Delta.BlockId, First.Delta.BlockId, StringComparison.Ordinal);

        public void Merge(RoutedEvent next)
        {
            _text.Append(next.Delta!.Text);
            _count += next.Delta.Count;
            _merged++;
            _last = next.Event;
        }

        public NoeRealtimeEvent Build()
        {
            if (_merged == 1)
                return First.Event;

            var buffer = new ArrayBufferWriter<byte>(_text.Length + 96);
            using (var writer = new Utf8JsonWriter(buffer))
            {
                writer.WriteStartObject();
                writer.WriteString("threadId", First.Delta!.ThreadId);
                if (First.Delta.BlockId is { } block)
                    writer.WriteString("blockId", block);
                else
                    writer.WriteNull("blockId");
                writer.WriteString("text", _text.ToString());
                writer.WriteNumber("count", _count);
                writer.WriteEndObject();
            }

            return First.Event with
            {
                Sequence = _last.Sequence,
                CreatedAt = _last.CreatedAt,
                PayloadJson = Encoding.UTF8.GetString(buffer.WrittenSpan),
            };
        }
    }

    /// <summary>One consumer (a circuit or a hub stream) of one workspace.</summary>
    internal sealed class Subscription : INoeRealtimeSubscription
    {
        private readonly NoeRealtimeBroker _broker;
        private readonly Lock _lock = new();
        private readonly Channel<NoeRealtimeEvent> _channel;
        private readonly CancellationTokenSource _replayCts = new();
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

        public Subscription(NoeRealtimeBroker broker, NoeRealtimeSubscriptionFilter filter)
        {
            _broker = broker;
            WorkspaceId = filter.WorkspaceId;
            UserId = filter.UserId;
            _focusedProject = filter.FocusedProjectId;
            _focusedThread = filter.FocusedThreadId;
            SubscriptionId = "rt_" + Guid.CreateVersion7().ToString("N");
            _channel = Channel.CreateBounded<NoeRealtimeEvent>(new BoundedChannelOptions(broker._options.ChannelCapacity)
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

        /// <summary>How many times this subscription was reset with <see cref="ResyncEventName"/>.</summary>
        public int ResyncCount => Volatile.Read(ref _resyncCount);

        /// <summary>Events waiting in the bounded channel.</summary>
        public int QueuedCount => _channel.Reader.Count;

        internal WorkspaceFeed? Feed { get; private set; }

        internal CancellationToken ReplayToken => _replayCts.Token;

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

        internal void BeginReplay(long fromSequence)
        {
            lock (_lock)
            {
                _deliveredThrough = fromSequence;
                _replayBuffer = [];
            }
        }

        public async IAsyncEnumerable<NoeRealtimeEvent> ReadAllAsync([EnumeratorCancellation] CancellationToken ct)
        {
            ChannelReader<NoeRealtimeEvent> reader = _channel.Reader;
            while (await reader.WaitToReadAsync(ct).ConfigureAwait(false))
            {
                while (reader.TryRead(out NoeRealtimeEvent? evt))
                {
                    if (!IsLocalSequence(evt.Sequence))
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
                    _pending = null; // a half-merged tail of a thread the viewer left is dropped, not flushed
            }

            return ValueTask.CompletedTask;
        }

        internal void Offer(RoutedEvent evt)
        {
            lock (_lock)
            {
                if (_disposed)
                    return;
                if (!evt.IsLocal && evt.Event.Sequence <= _deliveredThrough)
                    return;
                if (_replayBuffer is { } buffer)
                {
                    if (_replayOverflow)
                        return;
                    if (buffer.Count >= _broker._options.ChannelCapacity)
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

        internal void EndReplay(string? resyncReason, long head)
        {
            lock (_lock)
            {
                if (_disposed || _replayBuffer is not { } buffer)
                    return;

                _replayBuffer = null;
                bool overflow = _replayOverflow;
                _replayOverflow = false;
                if (resyncReason is not null || overflow)
                    ResyncLocked(resyncReason ?? ReasonReplayOverflow, head);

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
                if (_disposed || _deliveredThrough >= floor)
                    return;
                ResyncLocked(ReasonRetentionFloor, head);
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
            lock (_lock)
            {
                _disposed = true;
                _pending = null;
                _replayBuffer = null;
            }

            _replayCts.Cancel();
            _flushTimer?.Dispose();
            _channel.Writer.TryComplete();
        }

        public ValueTask DisposeAsync()
        {
            lock (_lock)
            {
                if (_disposed)
                {
                    _broker.Unregister(this);
                    return ValueTask.CompletedTask;
                }

                _disposed = true;
                _pending = null;
                _replayBuffer = null;
            }

            try
            {
                _replayCts.Cancel();
            }
            catch (ObjectDisposedException)
            {
            }

            _flushTimer?.Dispose();
            _channel.Writer.TryComplete();
            _broker.Unregister(this);
            return ValueTask.CompletedTask;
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
            if (!evt.IsLocal && evt.Event.Sequence > _deliveredThrough)
                _deliveredThrough = evt.Event.Sequence;
            if (!Matches(evt))
                return;

            TimeSpan window = _broker._options.CoalesceWindow;
            if (evt.Delta is not null && window > TimeSpan.Zero)
            {
                if (_pending is { } pending && pending.CanMerge(evt)
                    && pending.Length + evt.Delta.Text.Length <= _broker._options.MaxCoalescedChars)
                {
                    pending.Merge(evt);
                    return;
                }

                FlushPendingLocked();
                _pending = new PendingDelta(evt);
                _flushTimer ??= _broker._time.CreateTimer(
                    static state => ((Subscription)state!).OnFlushTimer(),
                    this,
                    Timeout.InfiniteTimeSpan,
                    Timeout.InfiniteTimeSpan);
                _flushTimer.Change(window, Timeout.InfiniteTimeSpan);
                return;
            }

            FlushPendingLocked();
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
            WriteLocked(pending.Build());
        }

        private void WriteLocked(NoeRealtimeEvent evt)
        {
            if (!_channel.Writer.TryWrite(evt))
                ResyncLocked(ReasonSlowConsumer, _broker.CurrentHeadSequence);
        }

        private void ResyncLocked(string reason, long head)
        {
            _pending = null;
            while (_channel.Reader.TryRead(out _))
            {
                // Drop the backlog: the client re-fetches a snapshot instead.
            }

            Interlocked.Increment(ref _resyncCount);
            long resumeAt = Math.Max(_deliveredThrough, 0);
            string payload = JsonSerializer.Serialize(new ResyncPayload(reason, resumeAt, head), NoeRealtimeJson.Default.ResyncPayload);
            _channel.Writer.TryWrite(new NoeRealtimeEvent(
                resumeAt,
                ResyncEventName,
                WorkspaceId,
                null,
                null,
                payload,
                _broker._time.GetUtcNow()));
        }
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
