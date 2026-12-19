using System.Buffers.Text;
using System.Globalization;
using System.Text;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Web.Streaming;

namespace Noe.Web.Sse;

/// <summary>Where a connection resumes from, and how that position was learned.</summary>
public enum NoeSseResumeSource
{
    /// <summary>No usable position: the tab jumps to the live head without replay.</summary>
    None,
    LastEventId,
    ServerCursor,
    Revision,
}

/// <summary>
/// <c>GET /sse/app?cid=…&amp;rev=…</c>: one multiplexed, replayable, bounded Datastar stream per tab (plan §18.5).
/// </summary>
/// <remarks>
/// <list type="number">
/// <item>Resume position: <c>Last-Event-ID</c>, else the server-side cursor for <c>cid</c> (live connection,
/// <see cref="ITopicConnectionManager"/>, or retained for <see cref="NoeWebOptions.ReplayCursorTtl"/>), else <c>rev</c>.</item>
/// <item>A newer connection with the same <c>cid</c> closes the older one.</item>
/// <item>Behind <see cref="IEventStream.RetentionFloor"/>, or more than <see cref="NoeWebOptions.MaxLagEvents"/> /
/// <see cref="NoeWebOptions.MaxLagBytes"/> behind, the connection skips the backlog without writing it and, once at
/// the head, sends one <see cref="IFatMorphProvider"/> fat morph tagged with the head cursor.</item>
/// <item>Pull-based: the only per-connection state is <c>(cursor, topics, viewer)</c>; a slow socket slows only its own
/// cursor, and a flush blocked longer than <see cref="NoeWebOptions.FlushTimeout"/> aborts the connection.</item>
/// <item>Two cursors: the scan cursor (what the subscription consumed) and the resume cursor retained for reconnects.
/// The resume cursor only advances once the frames (or the fat morph) up to it were flushed to the client.</item>
/// <item>Every <see cref="NoeWebOptions.KeepaliveInterval"/>: <c>: keepalive</c> plus <c>datastar-patch-signals {"_hb":ms}</c>.</item>
/// </list>
/// A skip (fat morph) captures the committed head (<see cref="NoeStreamHeads"/>) and drains through it: the morph is
/// tagged with that head and every entry at or below it is consumed without being written. Without a known head the
/// skip ends when <c>MoveNextAsync</c> is waiting (<see cref="IEventStream.SubscribeAsync"/> yields retained backlog
/// before it waits for new commits).
/// </remarks>
public sealed class NoeSseAppHandler
{
    private readonly ITopicConnectionManager _connections;
    private readonly IEventStream _events;
    private readonly IDatastarStreamFactory _streams;
    private readonly IFatMorphProvider _fatMorph;
    private readonly INoeSseFrameWriter _frames;
    private readonly INoeSseViewerResolver _viewers;
    private readonly INoeStreamPosition? _position;
    private readonly NoeSseConnectionRegistry _registry;
    private readonly NoeWebOptions _options;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;

    public NoeSseAppHandler(
        ITopicConnectionManager connections,
        IEventStream events,
        IDatastarStreamFactory streams,
        IFatMorphProvider fatMorph,
        INoeSseFrameWriter frames,
        INoeSseViewerResolver viewers,
        NoeSseConnectionRegistry registry,
        IOptions<NoeWebOptions> options,
        TimeProvider timeProvider,
        ILogger<NoeSseAppHandler> logger,
        INoeStreamPosition? position = null)
    {
        _connections = connections;
        _events = events;
        _streams = streams;
        _fatMorph = fatMorph;
        _frames = frames;
        _viewers = viewers;
        _position = position;
        _registry = registry;
        _options = options.Value;
        _time = timeProvider;
        _logger = logger;
    }

    public async Task HandleAsync(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        HttpRequest request = context.Request;
        CancellationToken aborted = context.RequestAborted;

        string? cid = request.Query["cid"];
        if (!NoeConnectionIds.IsValid(cid))
        {
            await WriteStatusAsync(context, StatusCodes.Status400BadRequest, "missing or invalid cid").ConfigureAwait(false);
            return;
        }

        NoeSseViewer? viewer = await _viewers.ResolveAsync(context, aborted).ConfigureAwait(false);
        if (viewer is null)
        {
            await WriteStatusAsync(context, StatusCodes.Status401Unauthorized, "no viewer").ConfigureAwait(false);
            return;
        }

        (long cursor, NoeSseResumeSource source, NoeSseFocus focus) = ResolveResume(request, cid, viewer);
        NoeSseConnection connection = _registry.Attach(cid, viewer, focus, cursor);
        try
        {
            _connections.Register(cid, viewer.WorkspaceId, viewer.UserId, focus.Topics, cursor);

            // A /cmd/ui/focus may have landed between Attach and Register: publish whatever the connection holds now.
            NoeSseFocus current = connection.Focus;
            if (current.ProjectId is not null || current.ThreadId is not null || !ReferenceEquals(current, focus))
                _connections.UpdateFocus(cid, current.ProjectId, current.ThreadId, current.Topics);

            _logger.LogDebug("SSE {ConnectionId} opened at cursor {Cursor} ({Source}).", cid, cursor, source);
            await StreamAsync(context, connection, cursor, source).ConfigureAwait(false);
        }
        finally
        {
            if (_registry.Detach(connection))
                _connections.Unregister(cid);

            _logger.LogDebug("SSE {ConnectionId} closed at cursor {Cursor} ({Reason}).", cid, connection.Cursor, connection.CloseReason);
            connection.Dispose();
        }
    }

    private (long Cursor, NoeSseResumeSource Source, NoeSseFocus Focus) ResolveResume(HttpRequest request, string cid, NoeSseViewer viewer)
    {
        NoeSseFocus? focus = null;
        long? serverCursor = null;

        // The connection being replaced (watchdog reconnect while the old socket still looks alive).
        if (_registry.GetActive(cid) is { } live && live.Viewer.UserId == viewer.UserId)
        {
            focus = live.Focus;
            serverCursor = live.Cursor;
        }

        if (_connections.Get(cid) is { } state && state.UserId == viewer.UserId && state.WorkspaceId == viewer.WorkspaceId)
        {
            focus ??= new NoeSseFocus(state.FocusedProjectId, state.FocusedThreadId, state.Topics.Union(viewer.BaseTopics));
            serverCursor = Math.Max(serverCursor ?? 0, state.CursorSeq);
        }

        if (_registry.TryGetRetained(cid, viewer.UserId, out long retainedCursor, out NoeSseFocus? retainedFocus))
        {
            focus ??= retainedFocus;
            serverCursor ??= retainedCursor;
        }

        focus ??= new NoeSseFocus(null, null, viewer.BaseTopics);

        if (TryParseCursor(request.Headers["Last-Event-ID"]) is { } lastEventId)
            return (lastEventId, NoeSseResumeSource.LastEventId, focus);

        if (serverCursor is { } server)
            return (server, NoeSseResumeSource.ServerCursor, focus);

        // Distinguish an explicit valid cursor 0 (?rev=0 or ?cursor=0) from an absent cursor (null):
        // SSR-to-SSE handoff at revision 0 must replay events committed after revision 0 instead of dropping them.
        if (TryParseCursor(request.Query["rev"]) is { } rev)
            return (rev, NoeSseResumeSource.Revision, focus);

        if (TryParseCursor(request.Query["cursor"]) is { } queryCursor)
            return (queryCursor, NoeSseResumeSource.Revision, focus);

        return (0, NoeSseResumeSource.None, focus);
    }

    private async Task StreamAsync(HttpContext context, NoeSseConnection connection, long cursor, NoeSseResumeSource source)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, connection.Closed);
        CancellationToken ct = linked.Token;
        try
        {
            await NoeSseResponse.StartAsync(context, ct).ConfigureAwait(false);
            IDatastarFrameStream stream = _streams.Create(context.Response.BodyWriter, cursor);
            await using (stream.ConfigureAwait(false))
            {
                stream.AutoFlush = false;
                var session = new Session(this, context, connection, stream, cursor, source, ct);
                await session.RunAsync().ConfigureAwait(false);
            }
        }
        catch (SseFlushTimeoutException ex)
        {
            _logger.LogInformation("SSE {ConnectionId} closed: {Message}", connection.ConnectionId, ex.Message);
            context.Abort();
        }
        catch (OperationCanceledException)
        {
            // Client disconnected, or a newer connection with the same cid took over.
        }
        catch (IOException) when (context.RequestAborted.IsCancellationRequested)
        {
            // Transport torn down mid-write.
        }
    }

    private static long? TryParseCursor(string? value)
    {
        if (!string.IsNullOrWhiteSpace(value)
            && long.TryParse(value.AsSpan().Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out long cursor)
            && cursor >= 0)
        {
            return cursor;
        }

        return null;
    }

    private static async Task WriteStatusAsync(HttpContext context, int statusCode, string message)
    {
        context.Response.StatusCode = statusCode;
        context.Response.ContentType = "text/plain; charset=utf-8";
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsync(message, context.RequestAborted).ConfigureAwait(false);
    }

    /// <summary>The committed head of the stream, or <see langword="null"/> when the stream cannot report one.</summary>
    internal long? HeadSeq => NoeStreamHeads.TryGet(_events, _position);

    /// <summary>The per-connection write loop.</summary>
    private sealed class Session(
        NoeSseAppHandler owner,
        HttpContext httpContext,
        NoeSseConnection connection,
        IDatastarFrameStream stream,
        long initialCursor,
        NoeSseResumeSource source,
        CancellationToken ct)
    {
        private readonly byte[] _heartbeatJson = new byte[32];
        private readonly NoeSseFrameContext _frameContext = new(connection.ConnectionId, connection.Viewer);
        private readonly long _requestedCursor = initialCursor;

        // Scan cursor: the last sequence the subscription handed us (written, filtered out or skipped).
        private long _cursor = initialCursor;

        // A skip drains through this committed head before the fat morph (null: unknown, end at the first wait).
        private long? _drainThrough;
        private long _morphedHeadSeq;
        private bool _skipping;
        private FatMorphReason? _pendingMorph;
        private long _lagEvents;
        private long _lagBytes;

        private int BatchSize => Math.Max(1, owner._options.ReplayBatchSize);

        public async Task RunAsync()
        {
            long floor = owner._events.RetentionFloor;
            if (source == NoeSseResumeSource.None)
            {
                // A tab with no usable position renders fresh state: jump to the head, replay nothing, morph nothing.
                _skipping = true;
                _cursor = Math.Max(_cursor, Math.Max(0, floor - 1));
                CaptureDrainTarget();
            }
            else if (floor > 0 && _cursor < floor - 1)
            {
                BeginSkip(FatMorphReason.BehindRetentionFloor);
                _cursor = floor - 1;
            }

            // First beat at once so the client watchdog flips to "live".
            await HeartbeatAsync().ConfigureAwait(false);

            using var timer = new PeriodicTimer(owner._options.KeepaliveInterval, owner._time);
            Task<bool>? tick = null;
            var waitTasks = new Task[3];

            while (true)
            {
                ct.ThrowIfCancellationRequested();
                Task topicsChanged = connection.TopicsChanged; // read before Topics: no lost update
                TopicSet topics = connection.Topics;
                var subscription = new StreamSubscription(
                    connection.Viewer.WorkspaceId, topics, BatchSize, IncludeRetentionFloorReset: true, connection.ConnectionId);

                using var subscriptionCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                IAsyncEnumerator<StreamBatch> batches = owner._events
                    .SubscribeAsync(subscription, _cursor, subscriptionCts.Token)
                    .GetAsyncEnumerator(subscriptionCts.Token);
                Task<bool>? moveNext = null;
                try
                {
                    while (true)
                    {
                        if (moveNext is null)
                        {
                            // Reuse the pending keepalive tick task and take a zero-allocation synchronous fast path
                            // whenever MoveNextAsync() completes synchronously (no .AsTask(), no Task[], no Task.WhenAny).
                            tick ??= timer.WaitForNextTickAsync(ct).AsTask();
                            if (tick.IsCompleted)
                            {
                                bool alive = await tick.ConfigureAwait(false);
                                tick = null;
                                if (!alive)
                                    return;
                                await HeartbeatAsync().ConfigureAwait(false);
                                continue;
                            }

                            if (topicsChanged.IsCompleted)
                                break;

                            if (_skipping && DrainedThroughHead)
                                await FinishSkipAsync(topics).ConfigureAwait(false);

                            ValueTask<bool> moveNextVt = batches.MoveNextAsync();
                            if (moveNextVt.IsCompletedSuccessfully)
                            {
                                if (!moveNextVt.Result)
                                {
                                    if (_skipping)
                                        await FinishSkipAsync(topics).ConfigureAwait(false);
                                    return; // the stream ended (shutdown): close; the client reconnects and resumes
                                }

                                await ProcessBatchAsync(batches.Current, topics).ConfigureAwait(false);
                                continue;
                            }

                            moveNext = moveNextVt.AsTask();
                        }

                        // The skip is over once the scan reached the captured head, or the subscription is waiting.
                        if (_skipping && (DrainedThroughHead || !moveNext.IsCompleted))
                            await FinishSkipAsync(topics).ConfigureAwait(false);

                        if (!_skipping && !moveNext.IsCompleted)
                        {
                            // Truly caught up at the head: reset accumulated lag counters only now (never on a short partial batch).
                            _lagEvents = 0;
                            _lagBytes = 0;
                        }

                        tick ??= timer.WaitForNextTickAsync(ct).AsTask();
                        if (tick.IsCompleted)
                        {
                            bool alive = await tick.ConfigureAwait(false);
                            tick = null;
                            if (!alive)
                                return;
                            await HeartbeatAsync().ConfigureAwait(false);
                            continue;
                        }

                        if (topicsChanged.IsCompleted)
                            break;

                        if (!moveNext.IsCompleted)
                        {
                            waitTasks[0] = moveNext;
                            waitTasks[1] = tick;
                            waitTasks[2] = topicsChanged;
                            await Task.WhenAny(waitTasks).ConfigureAwait(false);
                        }

                        if (!moveNext.IsCompleted)
                            continue; // heartbeat or focus change: handled at the top of the loop

                        bool hasBatch = await moveNext.ConfigureAwait(false);
                        moveNext = null;
                        if (!hasBatch)
                        {
                            if (_skipping)
                                await FinishSkipAsync(topics).ConfigureAwait(false);
                            return; // the stream ended (shutdown): close; the client reconnects and resumes
                        }

                        await ProcessBatchAsync(batches.Current, topics).ConfigureAwait(false);
                    }
                }
                finally
                {
                    Array.Clear(waitTasks);
                    await subscriptionCts.CancelAsync().ConfigureAwait(false);
                    if (moveNext is not null)
                    {
                        try
                        {
                            await moveNext.ConfigureAwait(false);
                        }
                        catch (Exception ex) when (ex is OperationCanceledException || subscriptionCts.IsCancellationRequested)
                        {
                            // Expected: the subscription was cancelled above; never mask the reason we are leaving.
                        }
                    }

                    await batches.DisposeAsync().ConfigureAwait(false);
                }

                owner._logger.LogDebug("SSE {ConnectionId} resubscribing for focus change at cursor {Cursor}.", connection.ConnectionId, _cursor);
            }
        }

        private bool DrainedThroughHead => _drainThrough is { } head && _cursor >= head;

        private async ValueTask ProcessBatchAsync(StreamBatch batch, TopicSet topics)
        {
            IReadOnlyList<StreamEntry> entries = batch.Entries;
            if (batch.BehindRetentionFloor)
            {
                if (!_skipping)
                    BeginSkip(FatMorphReason.BehindRetentionFloor);
                else
                    CaptureDrainTarget();

                if (entries.Count == 0)
                {
                    // Empty reset (SqliteEventStream): the stream resumed at its floor and treats any cursor below it
                    // as behind. Record the floor itself (never floor - 1) so a reconnect does not reset again; a
                    // stream that already scanned further reports that position as NextSeq - 1.
                    _cursor = Math.Max(_cursor, Math.Max(batch.RetentionFloor, batch.NextSeq - 1));
                    return;
                }

                _cursor = Math.Max(_cursor, Math.Max(0, batch.RetentionFloor - 1));
            }

            // Count lag in UTF-8 bytes and evaluate lag thresholds BEFORE writing this batch.
            if (!_skipping && entries.Count > 0)
            {
                long batchEvents = 0;
                long batchUtf8Bytes = 0;
                for (int i = 0; i < entries.Count; i++)
                {
                    StreamEntry entry = entries[i];
                    if (entry.Seq <= _cursor || entry.Seq <= _morphedHeadSeq)
                        continue;

                    batchEvents++;
                    batchUtf8Bytes += Encoding.UTF8.GetByteCount(entry.PayloadJson);
                }

                if (batchEvents > 0)
                {
                    if (_lagEvents + batchEvents > owner._options.MaxLagEvents
                        || _lagBytes + batchUtf8Bytes > owner._options.MaxLagBytes)
                    {
                        BeginSkip(FatMorphReason.LagExceeded);
                    }
                    else
                    {
                        _lagEvents += batchEvents;
                        _lagBytes += batchUtf8Bytes;
                    }
                }
            }

            int written = 0;
            for (int i = 0; i < entries.Count; i++)
            {
                StreamEntry entry = entries[i];
                if (entry.Seq <= _cursor || entry.Seq <= _morphedHeadSeq)
                    continue;

                if (!_skipping && topics.Matches(entry.Topic))
                {
                    await owner._frames.WriteAsync(entry, stream, _frameContext, ct).ConfigureAwait(false);
                    written++;
                }

                _cursor = entry.Seq;
            }

            if (batch.NextSeq > 0)
                _cursor = Math.Max(_cursor, batch.NextSeq - 1);

            // While skipping nothing reached the client: the resume cursor waits for the flushed fat morph.
            if (_skipping)
                return;

            if (written > 0)
                await stream.FlushAsync(ct).ConfigureAwait(false);

            CommitResumeCursor();
        }

        private void BeginSkip(FatMorphReason reason)
        {
            _skipping = true;
            _pendingMorph ??= reason;
            _lagEvents = 0;
            _lagBytes = 0;
            CaptureDrainTarget();
        }

        /// <summary>Pins the finite committed head this skip drains through (it only ever moves forward).</summary>
        private void CaptureDrainTarget()
        {
            if (owner.HeadSeq is { } head)
                _drainThrough = Math.Max(_drainThrough ?? 0, head);
        }

        private async ValueTask FinishSkipAsync(TopicSet topics)
        {
            // Everything up to the captured head is covered by the fat morph (or, for a fresh tab, by the page itself).
            if (_drainThrough is { } head)
                _cursor = Math.Max(_cursor, head);

            _skipping = false;
            _drainThrough = null;
            _lagEvents = 0;
            _lagBytes = 0;
            _morphedHeadSeq = Math.Max(_morphedHeadSeq, _cursor);

            if (_pendingMorph is not { } reason)
            {
                CommitResumeCursor();
                return;
            }

            _pendingMorph = null;
            var context = new FatMorphContext(
                httpContext,
                connection.ConnectionId,
                connection.Viewer,
                topics,
                reason,
                RequestedCursor: _requestedCursor,
                ResumeCursor: _cursor,
                RetentionFloor: owner._events.RetentionFloor);

            owner._logger.LogInformation(
                "SSE {ConnectionId} fat morph ({Reason}): requested {Requested}, resuming after {Cursor}.",
                connection.ConnectionId, reason, _requestedCursor, _cursor);
            await owner._fatMorph.WriteFatMorphAsync(context, stream, ct).ConfigureAwait(false);
            await stream.FlushAsync(ct).ConfigureAwait(false);
            CommitResumeCursor();
        }

        /// <summary>Publishes the scan cursor as the retained resume cursor; call only once everything up to it was flushed.</summary>
        private void CommitResumeCursor()
        {
            if (_cursor <= connection.Cursor)
                return;

            connection.AdvanceCursor(_cursor);
            owner._connections.AdvanceCursor(connection.ConnectionId, _cursor);
        }

        private async ValueTask HeartbeatAsync()
        {
            DateTimeOffset now = owner._time.GetUtcNow();
            await stream.CommentAsync("keepalive", ct).ConfigureAwait(false);

            "{\"_hb\":"u8.CopyTo(_heartbeatJson);
            int length = 7;
            Utf8Formatter.TryFormat(now.ToUnixTimeMilliseconds(), _heartbeatJson.AsSpan(length), out int digits);
            length += digits;
            _heartbeatJson[length++] = (byte)'}';

            await stream.PatchSignalsAsync(_heartbeatJson.AsMemory(0, length), onlyIfMissing: false, eventId: null, ct).ConfigureAwait(false);
            await stream.FlushAsync(ct).ConfigureAwait(false);
            connection.Touch(now);
        }
    }
}
