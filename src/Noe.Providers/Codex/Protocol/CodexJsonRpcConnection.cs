using System.Collections.Concurrent;
using System.Globalization;
using System.Threading.Channels;
using Noe.Providers.Codex.Transport;

namespace Noe.Providers.Codex.Protocol;

/// <summary>
/// Multiplexed LF-delimited JSON-RPC 2.0 client over an <see cref="ICodexAppServerTransport"/>.
/// Handles out-of-order and duplicate response IDs safely, isolates malformed/truncated JSONL lines
/// into diagnostics instead of crashing or deadlocking, dispatches server-initiated approval and
/// user-input requests off the read loop, and cancels pending callers cleanly on transport exit.
/// </summary>
public sealed class CodexJsonRpcConnection : IAsyncDisposable
{
    private const int SubscriberCapacity = 8192;
    private const int MaxTrackedCompletedResponseIds = 4096;

    private readonly ICodexAppServerTransport _transport;
    private readonly TimeSpan _responseTimeout;
    private readonly TimeProvider _timeProvider;
    private readonly Func<CodexRpcFrame, CancellationToken, Task<string>>? _serverRequestHandler;
    private readonly Action<CodexRpcFrame>? _onNotification;
    private readonly Action<CodexRpcDiagnostic>? _onDiagnostic;
    private readonly ConcurrentDictionary<string, TaskCompletionSource<CodexRpcFrame>> _pendingRequests = new(StringComparer.Ordinal);
    private readonly Lock _completedIdsLock = new();
    private readonly HashSet<string> _completedResponseIds = new(StringComparer.Ordinal);
    private readonly Queue<string> _completedResponseOrder = new();
    private readonly Lock _subscribersLock = new();
    private readonly List<Channel<CodexRpcEvent>> _subscribers = [];
    private readonly CancellationTokenSource _readerCts = new();
    private readonly Task _readerTask;
    private long _nextRequestId;
    private volatile Exception? _fault;
    private int _disposed;

    public CodexJsonRpcConnection(
        ICodexAppServerTransport transport,
        TimeSpan responseTimeout,
        TimeProvider? timeProvider = null,
        Func<CodexRpcFrame, CancellationToken, Task<string>>? serverRequestHandler = null,
        Action<CodexRpcDiagnostic>? onDiagnostic = null,
        Action<CodexRpcFrame>? onNotification = null)
    {
        _transport = transport ?? throw new ArgumentNullException(nameof(transport));
        _responseTimeout = responseTimeout > TimeSpan.Zero ? responseTimeout : TimeSpan.FromSeconds(30);
        _timeProvider = timeProvider ?? TimeProvider.System;
        _serverRequestHandler = serverRequestHandler;
        _onDiagnostic = onDiagnostic;
        _onNotification = onNotification;
        _readerTask = Task.Run(ReadLoopAsync);
    }

    public Exception? Fault => _fault;

    public bool IsClosed => Volatile.Read(ref _disposed) != 0 || _readerTask.IsCompleted || _transport.IsClosed;

    public long NextRequestId() => Interlocked.Increment(ref _nextRequestId);

    /// <summary>
    /// Subscribe before issuing an RPC command. A stalled reader exceeding <see cref="SubscriberCapacity"/>
    /// queued events receives a <see cref="CodexProtocolException"/> after draining the buffered events.
    /// </summary>
    public EventSubscription Subscribe()
    {
        var channel = Channel.CreateBounded<CodexRpcEvent>(new BoundedChannelOptions(SubscriberCapacity)
        {
            SingleReader = true,
            SingleWriter = false,
            FullMode = BoundedChannelFullMode.Wait,
        });

        lock (_subscribersLock)
        {
            if (_fault is { } fault)
            {
                channel.Writer.TryComplete(fault);
            }
            else if (Volatile.Read(ref _disposed) != 0 || _readerTask.IsCompleted)
            {
                channel.Writer.TryComplete();
            }
            else
            {
                _subscribers.Add(channel);
            }
        }

        return new EventSubscription(this, channel);
    }

    /// <summary>Sends a JSON-RPC 2.0 notification (no response expected).</summary>
    public ValueTask SendNotificationAsync(string serializedJsonLine, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(serializedJsonLine);

        if (_fault is { } fault)
        {
            return ValueTask.FromException(fault);
        }

        return _transport.SendLineAsync(serializedJsonLine, ct);
    }

    /// <summary>Sends a JSON-RPC 2.0 request and awaits its matching response by <paramref name="requestId"/>.</summary>
    public async Task<CodexRpcFrame> SendRequestAsync(
        long requestId,
        string serializedJsonLine,
        CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(serializedJsonLine);

        if (_fault is { } existingFault)
        {
            throw existingFault;
        }

        var idKey = requestId.ToString(CultureInfo.InvariantCulture);
        var tcs = new TaskCompletionSource<CodexRpcFrame>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!_pendingRequests.TryAdd(idKey, tcs))
        {
            throw new InvalidOperationException($"Duplicate Codex JSON-RPC request id '{idKey}'.");
        }

        try
        {
            await _transport.SendLineAsync(serializedJsonLine, ct).ConfigureAwait(false);
        }
        catch
        {
            _pendingRequests.TryRemove(idKey, out _);
            throw;
        }

        using var timeoutCts = new CancellationTokenSource(_responseTimeout, _timeProvider);
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);

        try
        {
            var response = await tcs.Task.WaitAsync(linkedCts.Token).ConfigureAwait(false);
            if (response.IsError)
            {
                throw new CodexProtocolException(response.GetErrorMessage(), response.GetErrorCode());
            }

            return response;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && timeoutCts.IsCancellationRequested)
        {
            _pendingRequests.TryRemove(idKey, out _);
            throw new TimeoutException(
                $"Timed out after {_responseTimeout.TotalSeconds:F1}s waiting for Codex JSON-RPC response '{idKey}'.");
        }
        catch
        {
            _pendingRequests.TryRemove(idKey, out _);
            throw;
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        await _readerCts.CancelAsync().ConfigureAwait(false);
        await _transport.CloseAsync(CancellationToken.None).ConfigureAwait(false);

        try
        {
            await _readerTask.WaitAsync(TimeSpan.FromSeconds(2), CancellationToken.None).ConfigureAwait(false);
        }
        catch
        {
            // Ignore shutdown faults/cancellation on dispose.
        }

        await _transport.DisposeAsync().ConfigureAwait(false);
        _readerCts.Dispose();
    }

    private void Unsubscribe(Channel<CodexRpcEvent> channel)
    {
        lock (_subscribersLock)
        {
            _subscribers.Remove(channel);
        }
    }

    private async Task ReadLoopAsync()
    {
        try
        {
            await foreach (var line in _transport.ReadLinesAsync(_readerCts.Token).ConfigureAwait(false))
            {
                if (!CodexJsonRpcProtocol.TryParseInboundLine(line, out var frame, out var parseError))
                {
                    EmitDiagnostic(new CodexRpcDiagnostic(
                        CodexRpcDiagnosticKind.MalformedLine,
                        parseError ?? "Malformed JSON-RPC line.",
                        Truncate(line)));
                    continue;
                }

                switch (frame.Kind)
                {
                    case CodexRpcFrameKind.Response:
                        HandleResponse(frame);
                        break;

                    case CodexRpcFrameKind.Notification:
                        _onNotification?.Invoke(frame);
                        Broadcast(new CodexRpcEvent(frame, null));
                        break;

                    case CodexRpcFrameKind.ServerRequest:
                        Broadcast(new CodexRpcEvent(frame, null));
                        _ = HandleServerRequestAsync(frame, _readerCts.Token);
                        break;
                }
            }

            CompleteAll(null);
        }
        catch (OperationCanceledException) when (_readerCts.IsCancellationRequested)
        {
            CompleteAll(null);
        }
        catch (Exception ex)
        {
            var protocolEx = new CodexProtocolException($"Codex app-server transport read failed: {ex.Message}", innerException: ex);
            _fault = protocolEx;
            CompleteAll(protocolEx);
        }
    }

    private void HandleResponse(CodexRpcFrame frame)
    {
        var idKey = frame.IdKey;
        if (string.IsNullOrEmpty(idKey))
        {
            EmitDiagnostic(new CodexRpcDiagnostic(
                CodexRpcDiagnosticKind.MalformedLine,
                "JSON-RPC response missing 'id'.",
                Truncate(frame.RawJson)));
            return;
        }

        if (_pendingRequests.TryRemove(idKey, out var tcs))
        {
            RecordCompletedResponseId(idKey);
            tcs.TrySetResult(frame);
            return;
        }

        var kind = IsCompletedResponseId(idKey)
            ? CodexRpcDiagnosticKind.DuplicateResponseId
            : CodexRpcDiagnosticKind.UnexpectedResponseId;

        var message = kind == CodexRpcDiagnosticKind.DuplicateResponseId
            ? $"Duplicate JSON-RPC response received for already-completed id '{idKey}'."
            : $"Unexpected JSON-RPC response received for unknown id '{idKey}'.";

        EmitDiagnostic(new CodexRpcDiagnostic(kind, message, Truncate(frame.RawJson)));
    }

    private void RecordCompletedResponseId(string idKey)
    {
        lock (_completedIdsLock)
        {
            if (!_completedResponseIds.Add(idKey))
            {
                return;
            }

            _completedResponseOrder.Enqueue(idKey);
            while (_completedResponseOrder.Count > MaxTrackedCompletedResponseIds)
            {
                var oldest = _completedResponseOrder.Dequeue();
                _completedResponseIds.Remove(oldest);
            }
        }
    }

    private bool IsCompletedResponseId(string idKey)
    {
        lock (_completedIdsLock)
        {
            return _completedResponseIds.Contains(idKey);
        }
    }

    private async Task HandleServerRequestAsync(CodexRpcFrame request, CancellationToken ct)
    {
        string responseLine;
        try
        {
            if (_serverRequestHandler is null)
            {
                responseLine = CodexJsonRpcProtocol.BuildServerRequestError(
                    request,
                    code: -32601,
                    message: $"No handler registered for Codex server request '{request.Method}'.");
            }
            else
            {
                responseLine = await _serverRequestHandler(request, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex)
        {
            EmitDiagnostic(new CodexRpcDiagnostic(
                CodexRpcDiagnosticKind.ServerRequestHandlerError,
                $"Server request handler failed for '{request.Method}': {ex.Message}",
                Truncate(request.RawJson)));

            responseLine = CodexJsonRpcProtocol.BuildServerRequestError(
                request,
                code: -32000,
                message: $"Handler error for '{request.Method}'.");
        }

        try
        {
            await _transport.SendLineAsync(responseLine, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
        catch (Exception ex)
        {
            EmitDiagnostic(new CodexRpcDiagnostic(
                CodexRpcDiagnosticKind.TransportClosed,
                $"Failed to reply to server request '{request.Method}': {ex.Message}",
                Truncate(request.RawJson)));
        }
    }

    private void EmitDiagnostic(CodexRpcDiagnostic diagnostic)
    {
        _onDiagnostic?.Invoke(diagnostic);
        Broadcast(new CodexRpcEvent(null, diagnostic));
    }

    private void Broadcast(CodexRpcEvent item)
    {
        lock (_subscribersLock)
        {
            // A subscriber can be awaiting an RPC response on this same pump before it starts
            // draining events. Never block that response or silently drop a delta on overflow.
            for (int i = _subscribers.Count - 1; i >= 0; i--)
            {
                var writer = _subscribers[i].Writer;
                if (!writer.TryWrite(item))
                {
                    _subscribers.RemoveAt(i);
                    writer.TryComplete(new CodexProtocolException(
                        $"Codex subscription exceeded {SubscriberCapacity} buffered events."));
                }
            }
        }
    }

    private void CompleteAll(Exception? error)
    {
        var pendingError = error ?? new IOException("Codex app-server transport closed before response arrived.");
        foreach (var (key, tcs) in _pendingRequests)
        {
            if (_pendingRequests.TryRemove(key, out _))
            {
                tcs.TrySetException(pendingError);
            }
        }

        lock (_subscribersLock)
        {
            foreach (var subscriber in _subscribers)
            {
                subscriber.Writer.TryComplete(error);
            }

            _subscribers.Clear();
        }
    }

    private static string Truncate(string value, int maxLength = 512) =>
        value.Length <= maxLength ? value : string.Concat(value.AsSpan(0, maxLength), "...");

    public readonly record struct CodexRpcEvent(CodexRpcFrame? Frame, CodexRpcDiagnostic? Diagnostic);

    /// <summary>Scoped subscription to inbound notifications and diagnostics.</summary>
    public sealed class EventSubscription : IDisposable
    {
        private readonly CodexJsonRpcConnection _owner;
        private readonly Channel<CodexRpcEvent> _channel;
        private int _disposed;

        internal EventSubscription(CodexJsonRpcConnection owner, Channel<CodexRpcEvent> channel)
        {
            _owner = owner;
            _channel = channel;
        }

        public ChannelReader<CodexRpcEvent> Reader => _channel.Reader;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 0)
            {
                _owner.Unsubscribe(_channel);
                _channel.Writer.TryComplete();
            }
        }
    }
}
