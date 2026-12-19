using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Unicode;
using Noe.Provider.Antigravity.Transport;

namespace Noe.Provider.Antigravity.Protocol;

/// <summary>A JSON-RPC error object.</summary>
public sealed record AcpRpcError(int Code, string Message);

/// <summary>Outcome of an outbound request: a result, an error, or a lost connection.</summary>
public sealed record AcpResponse(JsonElement? Result, AcpRpcError? Error, Exception? ConnectionFault)
{
    public bool IsSuccess => Error is null && ConnectionFault is null;
}

/// <summary>JSON-RPC error codes used by the client side of the connection.</summary>
public static class AcpErrorCodes
{
    public const int InvalidParams = -32602;
    public const int MethodNotFound = -32601;
    public const int InternalError = -32603;
    public const int AuthRequired = -32000;
    public const int ResourceNotFound = -32002;
}

/// <summary>Thrown by an inbound request handler to answer with a JSON-RPC error.</summary>
public sealed class AcpMethodException(int code, string message) : Exception(message)
{
    public int Code { get; } = code;
}

/// <summary>Callbacks for agent → client traffic. Notifications are delivered in wire order on the read loop.</summary>
public interface IAcpClientHandler
{
    void OnNotification(string method, JsonElement parameters);

    Task<JsonNode?> OnRequestAsync(string method, JsonElement parameters, CancellationToken ct);

    void OnClosed(Exception? fault);
}

/// <summary>
/// Multiplexed ACP client over NDJSON JSON-RPC 2.0. Outbound requests get monotonically increasing numeric ids;
/// responses are correlated by id and delivered in wire order relative to notifications; agent → client requests are
/// answered asynchronously. Any malformed line (invalid JSON, not an object, wrong <c>jsonrpc</c>, unclassifiable
/// frame, oversize line) faults the connection, fails every pending request and closes the transport (fail closed).
/// </summary>
public sealed class AntigravityAcpConnection : IAsyncDisposable
{
    /// <summary>Largest accepted inbound line.</summary>
    public const int MaxLineChars = 8 * 1024 * 1024;

    private static readonly JsonElement EmptyParameters = JsonElement.Parse("{}"u8);
    private readonly IAntigravityAcpTransport _transport;
    private readonly TimeSpan _responseTimeout;
    private readonly TimeProvider _timeProvider;
    private readonly IAcpClientHandler _handler;
    private readonly ConcurrentDictionary<long, PendingRequest> _pending = new();
    private readonly CancellationTokenSource _lifetime = new();
    private readonly Lock _disposeLock = new();
    private Task _readerTask = Task.CompletedTask;
    private Task? _disposeTask;
    private long _nextId;
    private volatile Exception? _fault;
    private int _closed;

    public AntigravityAcpConnection(
        IAntigravityAcpTransport transport,
        TimeSpan responseTimeout,
        TimeProvider timeProvider,
        IAcpClientHandler handler)
    {
        _transport = transport ?? throw new ArgumentNullException(nameof(transport));
        _responseTimeout = responseTimeout > TimeSpan.Zero ? responseTimeout : TimeSpan.FromSeconds(60);
        _timeProvider = timeProvider ?? TimeProvider.System;
        _handler = handler ?? throw new ArgumentNullException(nameof(handler));
    }

    public Exception? Fault => _fault;

    public bool IsClosed => Volatile.Read(ref _closed) != 0;

    public IAntigravityAcpTransport Transport => _transport;

    public void Start() => _readerTask = Task.Run(ReadLoopAsync);

    /// <summary>Sends a request and awaits its response (bounded by the response timeout unless <paramref name="bounded"/> is false).</summary>
    public async Task<AcpResponse> RequestAsync(string method, JsonNode? parameters, CancellationToken ct, bool bounded = true)
    {
        var tcs = new TaskCompletionSource<AcpResponse>(TaskCreationOptions.RunContinuationsAsynchronously);
        long id = await SendRequestCoreAsync(method, parameters, new PendingRequest(method, tcs, null), ct).ConfigureAwait(false);

        if (!bounded)
        {
            try
            {
                return await tcs.Task.WaitAsync(ct).ConfigureAwait(false);
            }
            catch
            {
                _pending.TryRemove(id, out _);
                throw;
            }
        }

        using var timeout = new CancellationTokenSource(_responseTimeout, _timeProvider);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        try
        {
            return await tcs.Task.WaitAsync(linked.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && timeout.IsCancellationRequested)
        {
            _pending.TryRemove(id, out _);
            throw new TimeoutException($"Timed out after {_responseTimeout.TotalSeconds:F1}s waiting for ACP '{method}' response.");
        }
        catch
        {
            _pending.TryRemove(id, out _);
            throw;
        }
    }

    /// <summary>
    /// Sends a long-running request (for example <c>session/prompt</c>) and returns its id once written. The response is
    /// delivered to <paramref name="onResponse"/> on the read loop, after every notification that preceded it on the wire.
    /// </summary>
    public Task<long> StartRequestAsync(string method, JsonNode? parameters, Action<long, AcpResponse> onResponse, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(onResponse);
        return SendRequestCoreAsync(method, parameters, new PendingRequest(method, null, onResponse), ct);
    }

    public ValueTask NotifyAsync(string method, JsonNode? parameters, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(method);
        ThrowIfUnusable();
        var frame = new JsonObject { ["jsonrpc"] = "2.0", ["method"] = method };
        if (parameters is not null)
            frame["params"] = parameters;
        return SendFrameAsync(frame, ct);
    }

    /// <summary>Disposes once; concurrent and repeated callers all await the same teardown (transport closed and disposed).</summary>
    public ValueTask DisposeAsync()
    {
        Task disposeTask;
        lock (_disposeLock)
            disposeTask = _disposeTask ??= DisposeCoreAsync();
        return new ValueTask(disposeTask);
    }

    private async Task DisposeCoreAsync()
    {
        try
        {
            try
            {
                await _lifetime.CancelAsync().ConfigureAwait(false);
            }
            catch (Exception)
            {
                // A throwing CancellationToken callback (e.g. from an inbound handler) must never abort teardown.
            }

            await CloseTransportAsync().ConfigureAwait(false);
            try
            {
                await _readerTask.WaitAsync(TimeSpan.FromSeconds(2), CancellationToken.None).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
            }
            catch (OperationCanceledException)
            {
            }

            Complete(null);
        }
        finally
        {
            try
            {
                await _transport.DisposeAsync().ConfigureAwait(false);
            }
            catch (Exception)
            {
            }

            _lifetime.Dispose();
        }
    }

    private async Task<long> SendRequestCoreAsync(string method, JsonNode? parameters, PendingRequest pending, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(method);
        ThrowIfUnusable();

        long id = Interlocked.Increment(ref _nextId);
        var frame = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id, ["method"] = method };
        if (parameters is not null)
            frame["params"] = parameters;

        // Register before writing: a replayed or fast agent may answer synchronously.
        _pending[id] = pending;
        if (Volatile.Read(ref _closed) != 0)
        {
            _pending.TryRemove(id, out _);
            ThrowIfUnusable();
        }

        try
        {
            await SendFrameAsync(frame, ct).ConfigureAwait(false);
        }
        catch
        {
            _pending.TryRemove(id, out _);
            throw;
        }

        return id;
    }

    private ValueTask SendFrameAsync(JsonObject frame, CancellationToken ct) =>
        _transport is ProcessAntigravityAcpTransport process
            ? process.SendFrameAsync(frame, ct)
            : _transport.SendLineAsync(frame.ToJsonString(), ct);

    private void ThrowIfUnusable()
    {
        if (_fault is { } fault)
            throw new AntigravityProtocolException($"Antigravity ACP connection faulted: {fault.Message}", fault);
        if (Volatile.Read(ref _closed) != 0)
            throw new IOException("Antigravity ACP connection is closed.");
    }

    private async Task ReadLoopAsync()
    {
        Exception? fault = null;
        try
        {
            if (_transport is ProcessAntigravityAcpTransport process)
            {
                await foreach (var bytes in process.ReadUtf8LinesAsync(_lifetime.Token).ConfigureAwait(false))
                    Dispatch(null, bytes);
            }
            else
            {
                await foreach (var line in _transport.ReadLinesAsync(_lifetime.Token).ConfigureAwait(false))
                    Dispatch(line);
            }
        }
        catch (OperationCanceledException) when (_lifetime.IsCancellationRequested)
        {
        }
        catch (AntigravityProtocolException ex)
        {
            fault = ex;
        }
        catch (Exception ex)
        {
            fault = new AntigravityProtocolException($"Antigravity ACP transport read failed: {ex.GetType().Name}.", ex);
        }

        if (fault is not null)
        {
            _fault = fault;
            await CloseTransportAsync().ConfigureAwait(false);
        }

        Complete(fault);
    }

    private void Dispatch(string? line, ReadOnlyMemory<byte> utf8 = default)
    {
        // Match StreamReader's replacement fallback for invalid sequences, including in JSON strings.
        if (line is null && !Utf8.IsValid(utf8.Span))
            line = System.Text.Encoding.UTF8.GetString(utf8.Span);
        if (line?.Length > MaxLineChars)
            throw new AntigravityProtocolException($"ACP line exceeds {MaxLineChars} characters.");

        JsonDocument document;
        try
        {
            var options = new JsonDocumentOptions { MaxDepth = 64 };
            document = line is null ? JsonDocument.Parse(utf8, options) : JsonDocument.Parse(line, options);
        }
        catch (JsonException ex)
        {
            throw new AntigravityProtocolException($"Malformed ACP JSON line: {ex.Message}", ex);
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                throw new AntigravityProtocolException("ACP frame is not a JSON object.");
            if (!root.TryGetProperty("jsonrpc"u8, out var version) || version.ValueKind != JsonValueKind.String || !version.ValueEquals("2.0"u8))
                throw new AntigravityProtocolException("ACP frame is missing \"jsonrpc\":\"2.0\".");

            bool hasId = root.TryGetProperty("id"u8, out var id) && id.ValueKind is JsonValueKind.Number or JsonValueKind.String;
            if (root.TryGetProperty("method"u8, out var methodEl))
            {
                var method = methodEl.ValueKind == JsonValueKind.String ? methodEl.GetString() : null;
                if (string.IsNullOrWhiteSpace(method))
                    throw new AntigravityProtocolException("ACP frame has an invalid \"method\".");
                var parameters = root.TryGetProperty("params"u8, out var p) ? p.Clone() : EmptyParameters;
                if (parameters.ValueKind is not (JsonValueKind.Object or JsonValueKind.Array))
                    throw new AntigravityProtocolException($"ACP '{method}' params must be structured.");

                if (hasId)
                    _ = HandleInboundRequestAsync(id.Clone(), method, parameters);
                else
                    _handler.OnNotification(method, parameters);
                return;
            }

            // "error": null means no error; a null result beside a real error is tolerated as absent.
            bool hasError = root.TryGetProperty("error"u8, out var error) && error.ValueKind != JsonValueKind.Null;
            bool hasResult = root.TryGetProperty("result"u8, out var result) && !(hasError && result.ValueKind == JsonValueKind.Null);
            if (!hasId || hasResult == hasError)
                throw new AntigravityProtocolException("ACP frame is neither a request, a notification nor a response.");

            if (id.ValueKind != JsonValueKind.Number || !id.TryGetInt64(out var numericId) || !_pending.TryRemove(numericId, out var pending))
                return; // Late answer to a timed-out request: ignore.

            AcpResponse response;
            if (hasError)
            {
                if (error.ValueKind != JsonValueKind.Object)
                    throw new AntigravityProtocolException("ACP error response is not an object.");
                int code = error.TryGetProperty("code"u8, out var c) && c.ValueKind == JsonValueKind.Number && c.TryGetInt32(out var parsed)
                    ? parsed
                    : AcpErrorCodes.InternalError;
                string message = error.TryGetProperty("message"u8, out var m) && m.ValueKind == JsonValueKind.String ? m.GetString()! : "Unknown ACP error.";
                response = new AcpResponse(null, new AcpRpcError(code, message), null);
            }
            else
            {
                response = new AcpResponse(result.Clone(), null, null);
            }

            Deliver(numericId, pending, response);
        }
    }

    private static void Deliver(long id, PendingRequest pending, AcpResponse response)
    {
        if (pending.Callback is not null)
            pending.Callback(id, response);
        else
            pending.Completion!.TrySetResult(response);
    }

    private async Task HandleInboundRequestAsync(JsonElement id, string method, JsonElement parameters)
    {
        await Task.Yield();
        JsonObject frame;
        try
        {
            var result = await _handler.OnRequestAsync(method, parameters, _lifetime.Token).ConfigureAwait(false);
            frame = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = JsonValue.Create(id), ["result"] = result ?? new JsonObject() };
        }
        catch (AcpMethodException ex)
        {
            frame = ErrorFrame(id, ex.Code, ex.Message);
        }
        catch (OperationCanceledException) when (_lifetime.IsCancellationRequested)
        {
            return;
        }
        catch (Exception)
        {
            frame = ErrorFrame(id, AcpErrorCodes.InternalError, "Client failed to handle the request.");
        }

        if (_fault is not null || Volatile.Read(ref _closed) != 0)
            return;
        try
        {
            await SendFrameAsync(frame, _lifetime.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or OperationCanceledException)
        {
        }
    }

    private static JsonObject ErrorFrame(JsonElement id, int code, string message) => new()
    {
        ["jsonrpc"] = "2.0",
        ["id"] = JsonValue.Create(id),
        ["error"] = new JsonObject { ["code"] = code, ["message"] = message },
    };

    private void Complete(Exception? fault)
    {
        bool first = Interlocked.Exchange(ref _closed, 1) == 0;
        var lost = fault ?? new IOException("Antigravity ACP connection closed before the response arrived.");
        foreach (var key in _pending.Keys)
        {
            if (_pending.TryRemove(key, out var pending))
                Deliver(key, pending, new AcpResponse(null, null, lost));
        }

        if (first)
            _handler.OnClosed(fault);
    }

    private async Task CloseTransportAsync()
    {
        try
        {
            await _transport.CloseAsync(CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception)
        {
            // Never let transport close failures prevent Complete(fault) from failing pending prompts.
        }
    }

    private sealed record PendingRequest(
        string Method,
        TaskCompletionSource<AcpResponse>? Completion,
        Action<long, AcpResponse>? Callback);
}
