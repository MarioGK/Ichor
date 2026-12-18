using System.Globalization;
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
                .ReadStreamInternalAsync(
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
        using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true, bufferSize: 4096, leaveOpen: true);
        var lineReader = new BoundedLineReader(reader, MaxLineChars);

        var dataBuilder = new StringBuilder();
        var hasData = false;
        string? eventType = null;
        string? currentEventId = initialLastEventId;
        TimeSpan? frameRetry = null;

        while (true)
        {
            var line = await ReadLineWithStallTimeoutAsync(
                lineReader,
                stallTimeout,
                currentEventId,
                cancellationToken).ConfigureAwait(false);

            if (line is null)
            {
                yield break;
            }

            if (line.Length == 0)
            {
                if (hasData)
                {
                    var frame = new OpenCodeSseFrame(
                        Event: eventType,
                        Data: dataBuilder.ToString(),
                        Id: currentEventId,
                        Retry: frameRetry);

                    dataBuilder.Clear();
                    hasData = false;
                    eventType = null;
                    frameRetry = null;

                    yield return frame;
                }
                else
                {
                    // Blank line with no data resets pending event type per WHATWG SSE spec.
                    eventType = null;
                    frameRetry = null;
                }

                continue;
            }

            // Comment lines (e.g. ": keepalive") do not emit frames, but receiving them resets the stall timer.
            if (line[0] == ':')
            {
                continue;
            }

            var colonIndex = line.IndexOf(':');
            string field;
            string value;
            if (colonIndex < 0)
            {
                field = line;
                value = string.Empty;
            }
            else
            {
                field = line[..colonIndex];
                var valueStart = colonIndex + 1;
                if (valueStart < line.Length && line[valueStart] == ' ')
                {
                    valueStart++;
                }

                value = line[valueStart..];
            }

            switch (field)
            {
                case "data":
                    var needed = (long)(hasData ? 1 : 0) + value.Length;
                    if (dataBuilder.Length + needed > MaxFrameDataChars)
                    {
                        throw new OpenCodeSseProtocolException(
                            $"OpenCode SSE frame data exceeded maximum allowed length of {MaxFrameDataChars} characters.");
                    }

                    if (hasData)
                    {
                        dataBuilder.Append('\n');
                    }

                    dataBuilder.Append(value);
                    hasData = true;
                    break;

                case "event":
                    eventType = value;
                    break;

                case "id":
                    // WHATWG SSE spec ignores id fields containing U+0000 NULL.
                    if (!value.Contains('\0'))
                    {
                        currentEventId = value;
                        onLastEventIdUpdated?.Invoke(currentEventId);
                    }

                    break;

                case "retry":
                    if (TryParseAsciiNonNegativeInt64(value, out var retryMs))
                    {
                        var retrySpan = retryMs > MaxRetryMilliseconds
                            ? TimeSpan.MaxValue
                            : TimeSpan.FromTicks(retryMs * TimeSpan.TicksPerMillisecond);
                        frameRetry = retrySpan;
                        onRetryUpdated?.Invoke(retrySpan);
                    }

                    break;
            }
        }
    }

    private async Task<string?> ReadLineWithStallTimeoutAsync(
        BoundedLineReader reader,
        TimeSpan stallTimeout,
        string? lastEventId,
        CancellationToken cancellationToken)
    {
        if (stallTimeout <= TimeSpan.Zero || stallTimeout == Timeout.InfiniteTimeSpan)
        {
            return await reader.ReadLineAsync(cancellationToken).ConfigureAwait(false);
        }

        using var timeoutCts = new CancellationTokenSource(stallTimeout, TimeProvider);
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCts.Token);

        try
        {
            return await reader.ReadLineAsync(linkedCts.Token)
                .AsTask()
                .WaitAsync(stallTimeout, TimeProvider, cancellationToken)
                .ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            throw new OpenCodeSseStallException(stallTimeout, lastEventId);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested && timeoutCts.IsCancellationRequested)
        {
            throw new OpenCodeSseStallException(stallTimeout, lastEventId);
        }
    }

    private sealed class BoundedLineReader(TextReader reader, int maxLineChars)
    {
        private readonly char[] _buffer = new char[8192];
        private int _pos;
        private int _length;
        private bool _skipNextLf;
        private bool _eof;

        public async ValueTask<string?> ReadLineAsync(CancellationToken ct)
        {
            StringBuilder? sb = null;
            while (true)
            {
                if (_pos >= _length)
                {
                    if (_eof)
                    {
                        return sb is { Length: > 0 } ? sb.ToString() : null;
                    }

                    _pos = 0;
                    _length = await reader.ReadAsync(_buffer.AsMemory(), ct).ConfigureAwait(false);
                    if (_length == 0)
                    {
                        _eof = true;
                        return sb is { Length: > 0 } ? sb.ToString() : null;
                    }
                }

                if (_skipNextLf)
                {
                    _skipNextLf = false;
                    if (_buffer[_pos] == '\n')
                    {
                        _pos++;
                        continue;
                    }
                }

                var span = _buffer.AsSpan(_pos, _length - _pos);
                var newlineIdx = span.IndexOfAny('\r', '\n');
                if (newlineIdx >= 0)
                {
                    var segment = span[..newlineIdx];
                    var ch = span[newlineIdx];
                    _pos += newlineIdx + 1;
                    if (ch == '\r')
                    {
                        if (_pos < _length)
                        {
                            if (_buffer[_pos] == '\n')
                            {
                                _pos++;
                            }
                        }
                        else
                        {
                            _skipNextLf = true;
                        }
                    }

                    if (sb is null)
                    {
                        if (segment.Length > maxLineChars)
                        {
                            throw new OpenCodeSseProtocolException(
                                $"OpenCode SSE line exceeded maximum allowed length of {maxLineChars} characters.");
                        }

                        return segment.ToString();
                    }

                    if ((long)sb.Length + segment.Length > maxLineChars)
                    {
                        throw new OpenCodeSseProtocolException(
                            $"OpenCode SSE line exceeded maximum allowed length of {maxLineChars} characters.");
                    }

                    sb.Append(segment);
                    return sb.ToString();
                }

                sb ??= new StringBuilder(Math.Min(span.Length, maxLineChars));
                if ((long)sb.Length + span.Length > maxLineChars)
                {
                    throw new OpenCodeSseProtocolException(
                        $"OpenCode SSE line exceeded maximum allowed length of {maxLineChars} characters.");
                }

                sb.Append(span);
                _pos = _length;
            }
        }
    }

    private static bool TryParseAsciiNonNegativeInt64(string value, out long result)
    {
        result = 0;
        if (string.IsNullOrEmpty(value))
        {
            return false;
        }

        foreach (var ch in value)
        {
            if (ch is < '0' or > '9')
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
