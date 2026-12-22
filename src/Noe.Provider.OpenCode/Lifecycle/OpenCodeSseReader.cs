using System.Buffers;
using System.Globalization;
using System.IO.Pipelines;
using System.Net;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using Noe.Provider.OpenCode.Probe;

namespace Noe.Provider.OpenCode.Lifecycle;

/// <summary>
/// A single parsed Server-Sent Events (SSE) frame from an OpenCode HTTP event stream.
/// </summary>
public sealed record OpenCodeSseFrame(
    string? Event,
    string Data,
    string? Id,
    TimeSpan? Retry);

/// <summary>
/// Raw UTF-8 SSE frame view valid until the enumerator advances. Call <see cref="Detach"/>
/// before storing across enumeration steps.
/// </summary>
internal readonly record struct OpenCodeSseUtf8Frame(
    string? Event,
    ReadOnlyMemory<byte> DataUtf8,
    string? Id,
    TimeSpan? Retry)
{
    public OpenCodeSseUtf8Frame Detach() =>
        new(Event, DataUtf8.IsEmpty ? ReadOnlyMemory<byte>.Empty : DataUtf8.ToArray(), Id, Retry);

    public string GetDataString() =>
        DataUtf8.IsEmpty ? string.Empty : Encoding.UTF8.GetString(DataUtf8.Span);

    public OpenCodeSseFrame ToSseFrame() =>
        new(Event, GetDataString(), Id, Retry);
}

/// <summary>
/// Exception thrown when an open SSE stream stops delivering any lines (events or heartbeats)
/// for longer than <see cref="StallTimeout"/> (Astra H15).
/// </summary>
public sealed class OpenCodeSseStallException : Exception
{
    public OpenCodeSseStallException(TimeSpan stallTimeout, string? lastEventId)
        : base($"OpenCode SSE stream stalled with no activity for {stallTimeout.TotalMilliseconds:F0} ms.")
    {
        StallTimeout = stallTimeout;
        LastEventId = lastEventId;
    }

    public TimeSpan StallTimeout { get; }
    public string? LastEventId { get; }
}

/// <summary>
/// Exception thrown when an SSE endpoint responds with an invalid HTTP status or non-<c>text/event-stream</c> Content-Type.
/// </summary>
public sealed class OpenCodeSseProtocolException : Exception
{
    public OpenCodeSseProtocolException(string message, HttpStatusCode? statusCode = null)
        : base(message)
    {
        StatusCode = statusCode;
    }

    public HttpStatusCode? StatusCode { get; }
}

/// <summary>
/// Configuration for <see cref="OpenCodeSseReader"/> subscriptions.
/// </summary>
public sealed record OpenCodeSseOptions
{
    /// <summary>
    /// Maximum silence duration (no events and no heartbeat comments) before raising <see cref="OpenCodeSseStallException"/>.
    /// Defaults to 45 seconds (matching t3code <c>SILENT_STREAM_TIMEOUT</c>).
    /// </summary>
    public TimeSpan StallTimeout { get; init; } = TimeSpan.FromSeconds(45);

    /// <summary>
    /// Timeout for establishing the HTTP SSE connection and reading response headers.
    /// Defaults to 10 seconds (matching t3code <c>SUBSCRIPTION_TIMEOUT</c>).
    /// </summary>
    public TimeSpan ConnectTimeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>
    /// Initial reconnect backoff delay when the server has not provided a <c>retry:</c> field.
    /// </summary>
    public TimeSpan DefaultReconnectDelay { get; init; } = TimeSpan.FromMilliseconds(250);

    /// <summary>
    /// Upper bound for server-supplied or default reconnect delays.
    /// </summary>
    public TimeSpan MaxReconnectDelay { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>
    /// Maximum number of reconnect attempts using <c>Last-Event-ID</c>. <c>0</c> disables auto-reconnect;
    /// a negative value allows unlimited reconnects until cancelled.
    /// </summary>
    public int MaxReconnectAttempts { get; init; }

    /// <summary>
    /// Whether a silently stalled stream should trigger a <c>Last-Event-ID</c> reconnect before failing.
    /// Defaults to <c>false</c> so callers immediately observe <see cref="OpenCodeSseStallException"/>.
    /// </summary>
    public bool ReconnectOnStall { get; init; }

    /// <summary>
    /// Optional <c>Last-Event-ID</c> sent on the initial subscription request.
    /// </summary>
    public string? InitialLastEventId { get; init; }

    /// <summary>
    /// Optional Basic auth password for the OpenCode server.
    /// </summary>
    public string? ServerPassword { get; init; }

    /// <summary>
    /// Optional callback invoked right before each reconnect attempt with the current <c>Last-Event-ID</c>.
    /// </summary>
    public Action<string?>? OnReconnecting { get; init; }

    public override string ToString()
    {
        var passwordDisplay = string.IsNullOrEmpty(ServerPassword) ? "<null>" : "<redacted>";
        return $"OpenCodeSseOptions {{ StallTimeout = {StallTimeout}, ConnectTimeout = {ConnectTimeout}, DefaultReconnectDelay = {DefaultReconnectDelay}, MaxReconnectDelay = {MaxReconnectDelay}, MaxReconnectAttempts = {MaxReconnectAttempts}, ReconnectOnStall = {ReconnectOnStall}, InitialLastEventId = {InitialLastEventId ?? "<null>"}, ServerPassword = {passwordDisplay} }}";
    }
}

/// <summary>
/// Live HTTP SSE subscription opened prior to dispatching a command/turn (subscribe-before-dispatch pattern).
/// </summary>
public sealed class OpenCodeSseSubscription : IAsyncDisposable
{
    private readonly OpenCodeSseReader _reader;
    private readonly Uri _endpointUri;
    private readonly OpenCodeSseOptions _options;
    private HttpResponseMessage? _initialResponse;
    private Stream? _initialStream;
    private string? _lastEventId;
    private TimeSpan _reconnectDelay;
    private int _consumed;
    private int _disposed;

    internal OpenCodeSseSubscription(
        OpenCodeSseReader reader,
        Uri endpointUri,
        OpenCodeSseOptions options,
        HttpResponseMessage initialResponse,
        Stream initialStream)
    {
        _reader = reader;
        _endpointUri = endpointUri;
        _options = options;
        _initialResponse = initialResponse;
        _initialStream = initialStream;
        _lastEventId = options.InitialLastEventId;
        _reconnectDelay = ClampDelay(options.DefaultReconnectDelay, options.MaxReconnectDelay);
    }

    /// <summary>
    /// Most recent SSE event ID received from the server (sent as <c>Last-Event-ID</c> on reconnect).
    /// </summary>
    public string? LastEventId => Volatile.Read(ref _lastEventId);

    /// <summary>
    /// Active reconnect delay (updated whenever the server emits a valid <c>retry:</c> directive).
    /// </summary>
    public TimeSpan ReconnectDelay => _reconnectDelay;

    /// <summary>
    /// Streams parsed <see cref="OpenCodeSseFrame"/> items starting from the already-established HTTP stream,
    /// reconnecting with <c>Last-Event-ID</c> when configured.
    /// </summary>
    public async IAsyncEnumerable<OpenCodeSseFrame> ReadFramesAsync(
        [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        await foreach (var frame in ReadUtf8FramesAsync(cancellationToken).ConfigureAwait(false))
        {
            yield return frame.ToSseFrame();
        }
    }

    /// <summary>
    /// Streams raw UTF-8 <see cref="OpenCodeSseUtf8Frame"/> views without decoding <c>data:</c> to UTF-16.
    /// Each yielded frame's <see cref="OpenCodeSseUtf8Frame.DataUtf8"/> is valid until the next iteration step.
    /// </summary>
    internal async IAsyncEnumerable<OpenCodeSseUtf8Frame> ReadUtf8FramesAsync(
        [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (Interlocked.Exchange(ref _consumed, 1) != 0)
        {
            throw new InvalidOperationException("An OpenCodeSseSubscription can only be enumerated once.");
        }

        var response = Interlocked.Exchange(ref _initialResponse, null);
        var stream = Interlocked.Exchange(ref _initialStream, null);
        var reconnectAttempts = 0;

        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();

            if (response is null || stream is null)
            {
                (response, stream) = await _reader
                    .ConnectAsync(_endpointUri, _options, LastEventId, cancellationToken)
                    .ConfigureAwait(false);
            }

            Exception? disconnectError = null;
            var stalled = false;

            await using var currentStream = stream;
            using var currentResponse = response;
            response = null;
            stream = null;

            var enumerator = _reader
                .ReadStreamUtf8InternalAsync(
                    currentStream,
                    _options.StallTimeout,
                    initialLastEventId: LastEventId,
                    onLastEventIdUpdated: id => Volatile.Write(ref _lastEventId, id),
                    onRetryUpdated: retry => _reconnectDelay = ClampDelay(retry, _options.MaxReconnectDelay),
                    cancellationToken)
                .GetAsyncEnumerator(cancellationToken);

            try
            {
                while (true)
                {
                    bool hasNext;
                    try
                    {
                        hasNext = await enumerator.MoveNextAsync().ConfigureAwait(false);
                    }
                    catch (OpenCodeSseStallException ex)
                    {
                        stalled = true;
                        disconnectError = ex;
                        break;
                    }
                    catch (IOException ex) when (!cancellationToken.IsCancellationRequested)
                    {
                        disconnectError = ex;
                        break;
                    }
                    catch (HttpRequestException ex) when (!cancellationToken.IsCancellationRequested)
                    {
                        disconnectError = ex;
                        break;
                    }

                    if (!hasNext)
                    {
                        break;
                    }

                    yield return enumerator.Current;
                }
            }
            finally
            {
                await enumerator.DisposeAsync().ConfigureAwait(false);
            }

            if (stalled && !_options.ReconnectOnStall)
            {
                throw disconnectError!;
            }

            var canReconnect = _options.MaxReconnectAttempts < 0 || reconnectAttempts < _options.MaxReconnectAttempts;
            if (!canReconnect)
            {
                if (disconnectError is not null)
                {
                    throw disconnectError;
                }

                yield break;
            }

            reconnectAttempts++;
            _options.OnReconnecting?.Invoke(LastEventId);

            if (_reconnectDelay > TimeSpan.Zero)
            {
                await Task.Delay(_reconnectDelay, _reader.TimeProvider, cancellationToken).ConfigureAwait(false);
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        var stream = Interlocked.Exchange(ref _initialStream, null);
        var response = Interlocked.Exchange(ref _initialResponse, null);

        if (stream is not null)
        {
            await stream.DisposeAsync().ConfigureAwait(false);
        }

        response?.Dispose();
    }

    private static TimeSpan ClampDelay(TimeSpan value, TimeSpan max)
    {
        if (value <= TimeSpan.Zero)
        {
            return TimeSpan.Zero;
        }

        return max > TimeSpan.Zero && value > max ? max : value;
    }
}

/// <summary>
/// Lightweight async SSE reader supporting multiline <c>data:</c>, <c>event:</c>, <c>id:</c>, <c>retry:</c>,
/// silently stalled stream timeout detection, <c>Last-Event-ID</c> reconnect, and subscribe-before-dispatch.
/// </summary>
public sealed class OpenCodeSseReader : IDisposable
{
    public const int MaxLineChars = 4 * 1024 * 1024;
    public const int MaxFrameDataChars = 8 * 1024 * 1024;
    private static readonly long MaxRetryMilliseconds = TimeSpan.MaxValue.Ticks / TimeSpan.TicksPerMillisecond;

    private readonly HttpClient _httpClient;
    private readonly bool _ownsHttpClient;

    public OpenCodeSseReader(TimeProvider? timeProvider = null)
        : this(OpenCodeVersionProbe.CreateDefaultHandler(), disposeHandler: true, timeProvider)
    {
    }

    internal OpenCodeSseReader(HttpClient httpClient, TimeProvider timeProvider)
    {
        _httpClient = httpClient;
        TimeProvider = timeProvider;
    }

    public OpenCodeSseReader(
        HttpMessageHandler handler,
        bool disposeHandler = false,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(handler);
        _httpClient = new HttpClient(handler, disposeHandler)
        {
            Timeout = Timeout.InfiniteTimeSpan,
        };
        _ownsHttpClient = true;
        TimeProvider = timeProvider ?? TimeProvider.System;
    }

    internal TimeProvider TimeProvider { get; }

    /// <summary>
    /// Opens and validates the SSE HTTP subscription immediately so callers can subscribe BEFORE
    /// dispatching a turn/command (eliminating early-event races).
    /// </summary>
    public async Task<OpenCodeSseSubscription> SubscribeAsync(
        Uri endpointUri,
        OpenCodeSseOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(endpointUri);
        var resolvedOptions = options ?? new OpenCodeSseOptions();
        var (response, stream) = await ConnectAsync(
            endpointUri,
            resolvedOptions,
            resolvedOptions.InitialLastEventId,
            cancellationToken).ConfigureAwait(false);

        return new OpenCodeSseSubscription(this, endpointUri, resolvedOptions, response, stream);
    }

    /// <summary>
    /// Subscribes to <paramref name="endpointUri"/> and asynchronously yields parsed SSE frames.
    /// </summary>
    public async IAsyncEnumerable<OpenCodeSseFrame> ReadAsync(
        Uri endpointUri,
        OpenCodeSseOptions? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        await using var subscription = await SubscribeAsync(endpointUri, options, cancellationToken)
            .ConfigureAwait(false);

        await foreach (var frame in subscription.ReadFramesAsync(cancellationToken).ConfigureAwait(false))
        {
            yield return frame;
        }
    }

    /// <summary>
    /// Parses SSE frames directly from a <see cref="Stream"/> with silent-stall detection.
    /// </summary>
    public IAsyncEnumerable<OpenCodeSseFrame> ReadStreamAsync(
        Stream stream,
        TimeSpan stallTimeout,
        string? initialLastEventId = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(stream);
        return ReadStreamInternalAsync(
            stream,
            stallTimeout,
            initialLastEventId,
            onLastEventIdUpdated: null,
            onRetryUpdated: null,
            cancellationToken);
    }

    internal async Task<(HttpResponseMessage Response, Stream Stream)> ConnectAsync(
        Uri endpointUri,
        OpenCodeSseOptions options,
        string? lastEventId,
        CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, endpointUri);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        request.Headers.CacheControl = new CacheControlHeaderValue { NoCache = true };

        if (!string.IsNullOrEmpty(options.ServerPassword))
        {
            request.Headers.Authorization = OpenCodeVersionProbe.CreateBasicAuthHeader(options.ServerPassword);
        }

        if (!string.IsNullOrEmpty(lastEventId))
        {
            request.Headers.TryAddWithoutValidation("Last-Event-ID", lastEventId);
        }

        var connectTimeout = options.ConnectTimeout > TimeSpan.Zero
            ? options.ConnectTimeout
            : TimeSpan.FromSeconds(10);

        using var timeoutCts = new CancellationTokenSource(connectTimeout, TimeProvider);
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCts.Token);

        HttpResponseMessage response;
        try
        {
            response = await _httpClient
                .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested && timeoutCts.IsCancellationRequested)
        {
            throw new TimeoutException($"Timed out after {connectTimeout.TotalSeconds:F1}s connecting to OpenCode SSE stream.");
        }

        if (response.StatusCode != HttpStatusCode.OK)
        {
            var status = response.StatusCode;
            response.Dispose();
            throw new OpenCodeSseProtocolException(
                $"OpenCode SSE endpoint returned HTTP {(int)status}.",
                status);
        }

        var mediaType = response.Content.Headers.ContentType?.MediaType;
        if (!string.Equals(mediaType, "text/event-stream", StringComparison.OrdinalIgnoreCase))
        {
            response.Dispose();
            throw new OpenCodeSseProtocolException(
                $"OpenCode SSE endpoint returned unexpected Content-Type '{mediaType ?? "<none>"}'.",
                HttpStatusCode.OK);
        }

        try
        {
            var stream = await response.Content.ReadAsStreamAsync(linkedCts.Token).ConfigureAwait(false);
            return (response, stream);
        }
        catch
        {
            response.Dispose();
            throw;
        }
    }

    internal async IAsyncEnumerable<OpenCodeSseFrame> ReadStreamInternalAsync(
        Stream stream,
        TimeSpan stallTimeout,
        string? initialLastEventId,
        Action<string?>? onLastEventIdUpdated,
        Action<TimeSpan>? onRetryUpdated,
        [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        await foreach (var frame in ReadStreamUtf8InternalAsync(
                           stream,
                           stallTimeout,
                           initialLastEventId,
                           onLastEventIdUpdated,
                           onRetryUpdated,
                           cancellationToken).ConfigureAwait(false))
        {
            yield return frame.ToSseFrame();
        }
    }

    internal async IAsyncEnumerable<OpenCodeSseUtf8Frame> ReadStreamUtf8InternalAsync(
        Stream stream,
        TimeSpan stallTimeout,
        string? initialLastEventId,
        Action<string?>? onLastEventIdUpdated,
        Action<TimeSpan>? onRetryUpdated,
        [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        var reader = PipeReader.Create(stream, PipeOptions);
        var parser = new FrameParser(initialLastEventId, onLastEventIdUpdated, onRetryUpdated);
        var remaining = stallTimeout;
        Task<ReadResult>? pending = null;
        try
        {
            while (true)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var start = TimeProvider.GetTimestamp();
                var read = reader.ReadAsync(cancellationToken);
                ReadResult result;
                if (read.IsCompletedSuccessfully || stallTimeout <= TimeSpan.Zero)
                {
                    result = await read.ConfigureAwait(false);
                }
                else
                {
                    // Only arm a timeout when waiting for I/O, never for buffered lines.
                    pending = read.AsTask();
                    try
                    {
                        result = await pending.WaitAsync(remaining, TimeProvider, cancellationToken).ConfigureAwait(false);
                        pending = null;
                    }
                    catch (TimeoutException)
                    {
                        throw new OpenCodeSseStallException(stallTimeout, parser.LastEventId);
                    }
                }

                var elapsed = TimeProvider.GetElapsedTime(start);
                parser.SawLine = false;
                foreach (var segment in result.Buffer)
                {
                    var chunk = segment;
                    while (!chunk.IsEmpty)
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        if (parser.ReadLineUtf8(ref chunk) is { } frame)
                        {
                            yield return frame;
                        }
                    }
                }

                reader.AdvanceTo(result.Buffer.End);
                if (result.IsCompleted)
                {
                    parser.Finish();
                    yield break;
                }

                // A partial line does not count as a heartbeat. Exclude time spent in the consumer.
                if (stallTimeout > TimeSpan.Zero)
                {
                    remaining = parser.SawLine ? stallTimeout : remaining - elapsed;
                    if (remaining <= TimeSpan.Zero)
                    {
                        throw new OpenCodeSseStallException(stallTimeout, parser.LastEventId);
                    }
                }
            }
        }
        finally
        {
            if (pending is { IsCompleted: false })
            {
                // A custom stream may ignore cancellation. Never return a pooled buffer while
                // the underlying read could still be writing into it.
                reader.CancelPendingRead();
                _ = CompleteAfterReadAsync(reader, pending);
            }
            else
            {
                await reader.CompleteAsync().ConfigureAwait(false);
            }
        }
    }

    private static readonly StreamPipeReaderOptions PipeOptions = new(leaveOpen: true);

    private static async Task CompleteAfterReadAsync(PipeReader reader, Task<ReadResult> pending)
    {
        try
        {
            await pending.ConfigureAwait(false);
        }
        catch (Exception)
        {
            // The consumer has already observed cancellation or a stall.
        }

        await reader.CompleteAsync().ConfigureAwait(false);
    }

    private sealed class FrameParser(
        string? initialLastEventId,
        Action<string?>? onLastEventIdUpdated,
        Action<TimeSpan>? onRetryUpdated)
    {
        private static readonly SearchValues<byte> Newlines = SearchValues.Create("\r\n"u8);
        private readonly ArrayBufferWriter<byte> _partial = new();
        private readonly ArrayBufferWriter<byte> _data = new();
        private bool _firstLine = true;
        private bool _skipLf;
        private bool _resetPartial;
        private bool _resetData;
        private int _nextLineCheck = MaxLineChars;
        private string? _event;
        private TimeSpan? _retry;
        private int _dataChars = -1;

        public bool SawLine { get; set; }
        public string? LastEventId { get; private set; } = initialLastEventId;

        public OpenCodeSseUtf8Frame? ReadLineUtf8(ref ReadOnlyMemory<byte> chunk)
        {
            if (_resetPartial)
            {
                _partial.ResetWrittenCount();
                _nextLineCheck = MaxLineChars;
                _resetPartial = false;
            }

            if (_resetData)
            {
                _data.ResetWrittenCount();
                _resetData = false;
            }

            if (_skipLf)
            {
                _skipLf = false;
                if (chunk.Span[0] == '\n')
                {
                    chunk = chunk[1..];
                    if (chunk.IsEmpty)
                    {
                        return null;
                    }
                }
            }

            var bytes = chunk.Span;
            var end = bytes.IndexOfAny(Newlines);
            if (end < 0)
            {
                _partial.Write(bytes);
                chunk = default;
                if (_partial.WrittenCount > _nextLineCheck)
                {
                    // Count only when the byte length could exceed the UTF-16 character limit.
                    // Skip further checks until enough new bytes could exhaust the remaining space.
                    var chars = CheckLineLength(StripBom(_partial.WrittenSpan));
                    _nextLineCheck = _partial.WrittenCount + MaxLineChars - chars;
                }

                return null;
            }

            SawLine = true;
            var lineMem = chunk[..end];
            var consumed = end + 1;
            if (bytes[end] == '\r')
            {
                if (consumed == bytes.Length)
                {
                    _skipLf = true;
                }
                else if (bytes[consumed] == '\n')
                {
                    consumed++;
                }
            }

            chunk = chunk[consumed..];
            if (_partial.WrittenCount != 0)
            {
                _partial.Write(lineMem.Span);
                lineMem = _partial.WrittenMemory;
                _resetPartial = true;
            }

            // The usual single data line followed by a blank line can be yielded directly as a UTF-8 slice.
            return ParseLineUtf8(lineMem, ref chunk);
        }

        public void Finish()
        {
            if (_resetPartial)
            {
                _partial.ResetWrittenCount();
                _nextLineCheck = MaxLineChars;
                _resetPartial = false;
            }

            if (_resetData)
            {
                _data.ResetWrittenCount();
                _resetData = false;
            }

            // Process trailing id/retry directives, but EOF does not dispatch incomplete events.
            if (_partial.WrittenCount != 0)
            {
                ReadOnlyMemory<byte> empty = default;
                ParseLineUtf8(_partial.WrittenMemory, ref empty);
                _partial.ResetWrittenCount();
            }
        }

        private ReadOnlySpan<byte> StripBom(ReadOnlySpan<byte> line) =>
            _firstLine && line.StartsWith(Encoding.UTF8.Preamble) ? line[Encoding.UTF8.Preamble.Length..] : line;

        private ReadOnlyMemory<byte> StripBom(ReadOnlyMemory<byte> line) =>
            _firstLine && line.Span.StartsWith(Encoding.UTF8.Preamble) ? line[Encoding.UTF8.Preamble.Length..] : line;

        private static int CheckLineLength(ReadOnlySpan<byte> line)
        {
            var chars = Encoding.UTF8.GetCharCount(line);
            if (chars > MaxLineChars)
            {
                throw new OpenCodeSseProtocolException(
                    $"OpenCode SSE line exceeded maximum allowed length of {MaxLineChars} characters.");
            }

            return chars;
        }

        private OpenCodeSseUtf8Frame? ParseLineUtf8(ReadOnlyMemory<byte> lineMem, ref ReadOnlyMemory<byte> remaining)
        {
            lineMem = StripBom(lineMem);
            var line = lineMem.Span;
            _firstLine = false;
            if (line.Length > MaxLineChars)
            {
                CheckLineLength(line);
            }

            if (line.IsEmpty)
            {
                if (_dataChars < 0)
                {
                    return DispatchUtf8(default, hasData: false);
                }

                _resetData = true;
                return DispatchUtf8(_data.WrittenMemory, hasData: true);
            }

            if (line[0] == ':')
            {
                return null;
            }

            var colon = line.IndexOf((byte)':');
            var field = colon < 0 ? line : line[..colon];
            ReadOnlyMemory<byte> valueMem;
            if (colon < 0)
            {
                valueMem = ReadOnlyMemory<byte>.Empty;
            }
            else
            {
                var start = colon + 1;
                if (start < line.Length && line[start] == ' ')
                {
                    start++;
                }

                valueMem = lineMem[start..];
            }

            var value = valueMem.Span;
            if (field.SequenceEqual("data"u8))
            {
                if (_dataChars < 0 && !remaining.IsEmpty && Newlines.Contains(remaining.Span[0]))
                {
                    _skipLf = remaining.Span[0] == '\r';
                    remaining = remaining[1..];
                    return DispatchUtf8(valueMem, hasData: true);
                }

                var length = _dataChars + 1 + Encoding.UTF8.GetCharCount(value);
                if (length > MaxFrameDataChars)
                {
                    throw new OpenCodeSseProtocolException(
                        $"OpenCode SSE frame data exceeded maximum allowed length of {MaxFrameDataChars} characters.");
                }

                if (_dataChars >= 0)
                {
                    _data.Write("\n"u8);
                }

                _data.Write(value);
                _dataChars = length;
            }
            else if (field.SequenceEqual("event"u8))
            {
                _event = Encoding.UTF8.GetString(value);
            }
            else if (field.SequenceEqual("id"u8) && !value.Contains((byte)0))
            {
                LastEventId = Encoding.UTF8.GetString(value);
                onLastEventIdUpdated?.Invoke(LastEventId);
            }
            else if (field.SequenceEqual("retry"u8) && TryParseAsciiNonNegativeInt64(value, out var retryMs))
            {
                _retry = retryMs > MaxRetryMilliseconds
                    ? TimeSpan.MaxValue
                    : TimeSpan.FromTicks(retryMs * TimeSpan.TicksPerMillisecond);
                onRetryUpdated?.Invoke(_retry.Value);
            }

            return null;
        }

        private OpenCodeSseUtf8Frame? DispatchUtf8(ReadOnlyMemory<byte> dataUtf8, bool hasData)
        {
            OpenCodeSseUtf8Frame? frame = hasData
                ? new OpenCodeSseUtf8Frame(_event, dataUtf8, LastEventId, _retry)
                : null;
            _event = null;
            _retry = null;
            _dataChars = -1;
            return frame;
        }
    }

    private static bool TryParseAsciiNonNegativeInt64(ReadOnlySpan<byte> value, out long result)
    {
        result = 0;
        if (value.IsEmpty)
        {
            return false;
        }

        foreach (var ch in value)
        {
            if (ch is < (byte)'0' or > (byte)'9')
            {
                return false;
            }
        }

        return long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out result);
    }

    public void Dispose()
    {
        if (_ownsHttpClient)
        {
            _httpClient.Dispose();
        }
    }
}
