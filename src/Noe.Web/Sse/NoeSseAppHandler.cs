using System.Buffers.Text;
using System.Globalization;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;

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
/// <item>Every <see cref="NoeWebOptions.KeepaliveInterval"/>: <c>: keepalive</c> plus <c>datastar-patch-signals {"_hb":ms}</c>.</item>
/// </list>
/// "At the head" means a batch smaller than the subscription batch size arrived, or <c>MoveNextAsync</c> is waiting:
/// <see cref="IEventStream.SubscribeAsync"/> must yield retained backlog before it waits for new commits.
/// </remarks>
public sealed class NoeSseAppHandler
{
    private readonly ITopicConnectionManager _connections;
    private readonly IEventStream _events;
    private readonly IDatastarStreamFactory _streams;
    private readonly IFatMorphProvider _fatMorph;
    private readonly INoeSseFrameWriter _frames;
    private readonly INoeSseViewerResolver _viewers;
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
        ILogger<NoeSseAppHandler> logger)
    {
        _connections = connections;
        _events = events;
        _streams = streams;
        _fatMorph = fatMorph;
        _frames = frames;
        _viewers = viewers;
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

        if (TryParseCursor(request.Headers["Last-Event-ID"], out long lastEventId))
            return (lastEventId, NoeSseResumeSource.LastEventId, focus);

        if (serverCursor is { } server)
            return (server, NoeSseResumeSource.ServerCursor, focus);

        if (TryParseCursor(request.Query["rev"], out long rev) && rev > 0)
            return (rev, NoeSseResumeSource.Revision, focus);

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

    private static bool TryParseCursor(string? value, out long cursor)
    {
        if (!string.IsNullOrWhiteSpace(value)
            && long.TryParse(value.AsSpan().Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out cursor)
            && cursor >= 0)
        {
            return true;
        }

        cursor = 0;
        return false;
    }

    private static async Task WriteStatusAsync(HttpContext context, int statusCode, string message)
    {
        context.Response.StatusCode = statusCode;
        context.Response.ContentType = "text/plain; charset=utf-8";
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsync(message, context.RequestAborted).ConfigureAwait(false);
    }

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
        private long _cursor = initialCursor;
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
                _cursor = Math.Max(_cursor, floor - 1);
            }
            else if (_cursor < floor - 1)
            {
                BeginSkip(FatMorphReason.BehindRetentionFloor);
                _cursor = floor - 1;
            }

            // First beat at once so the client watchdog flips to "live".
            await HeartbeatAsync().ConfigureAwait(false);

            using var timer = new PeriodicTimer(owner._options.KeepaliveInterval, owner._time);
            Task<bool>? tick = null;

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
                        moveNext ??= batches.MoveNextAsync().AsTask();
                        if (_skipping && !moveNext.IsCompleted)
                            await FinishSkipAsync(topics).ConfigureAwait(false); // the subscription is waiting: at the head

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
                            await Task.WhenAny(moveNext, tick, topicsChanged).ConfigureAwait(false);

                        if (!moveNext.IsCompleted)
                            continue; // heartbeat or focus change: handled at the top of the loop

                        bool hasBatch = await moveNext.ConfigureAwait(false);
                        moveNext = null;
                        if (!hasBatch)
                            return; // the stream ended (shutdown): close; the client reconnects and resumes

                        await ProcessBatchAsync(batches.Current, topics).ConfigureAwait(false);
                    }
                }
                finally
                {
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

        private async ValueTask ProcessBatchAsync(StreamBatch batch, TopicSet topics)
        {
            if (batch.BehindRetentionFloor && !_skipping)
            {
                BeginSkip(FatMorphReason.BehindRetentionFloor);
                _cursor = Math.Max(_cursor, batch.RetentionFloor - 1);
            }

            IReadOnlyList<StreamEntry> entries = batch.Entries;
            int written = 0;
            long bytes = 0;
            for (int i = 0; i < entries.Count; i++)
            {
                StreamEntry entry = entries[i];
                if (entry.Seq <= _cursor)
                    continue;

                if (!_skipping && topics.Matches(entry.Topic))
                {
                    await owner._frames.WriteAsync(entry, stream, _frameContext, ct).ConfigureAwait(false);
                    written++;
                }

                bytes += entry.PayloadJson.Length;
                _cursor = entry.Seq;
            }

            if (batch.NextSeq > 0)
                _cursor = Math.Max(_cursor, batch.NextSeq - 1);

            bool full = entries.Count >= BatchSize;
            if (!_skipping)
            {
                if (full)
                {
                    _lagEvents += entries.Count;
                    _lagBytes += bytes;
                    if (_lagEvents > owner._options.MaxLagEvents || _lagBytes > owner._options.MaxLagBytes)
                        BeginSkip(FatMorphReason.LagExceeded);
                }
                else
                {
                    _lagEvents = 0;
                    _lagBytes = 0;
                }
            }

            if (written > 0)
                await stream.FlushAsync(ct).ConfigureAwait(false);

            AdvanceCursor();

            if (_skipping && !full)
                await FinishSkipAsync(topics).ConfigureAwait(false);
        }

        private void BeginSkip(FatMorphReason reason)
        {
            _skipping = true;
            _pendingMorph ??= reason;
            _lagEvents = 0;
            _lagBytes = 0;
        }

        private async ValueTask FinishSkipAsync(TopicSet topics)
        {
            _skipping = false;
            _lagEvents = 0;
            _lagBytes = 0;
            AdvanceCursor();

            if (_pendingMorph is not { } reason)
                return;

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
        }

        private void AdvanceCursor()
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
