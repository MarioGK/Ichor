using System.Collections.Concurrent;
using System.Globalization;
using System.Threading.Channels;
using Noe.Provider.Pi.Transport;

namespace Noe.Provider.Pi.Protocol;

/// <summary>
/// Multiplexed LF-delimited JSON-RPC client over an <see cref="IPiRpcTransport"/>.
/// Correlates <c>type == "response"</c> frames by request <c>id</c>, fans out unsolicited event
/// frames to active subscribers, and fails closed on any malformed JSON line from Pi stdout.
/// </summary>
public sealed class PiRpcConnection : IAsyncDisposable
{
    private const int SubscriberCapacity = 8192;
    private const int MaxTrackedCompletedResponseIds = 4096;

    private readonly IPiRpcTransport _transport;
    private readonly TimeSpan _responseTimeout;
    private readonly TimeProvider _timeProvider;
    private readonly Action<PiRpcFrame>? _onInboundEvent;
    private readonly Action<string, PiRpcFrame>? _onDiagnostic;
    private readonly ConcurrentDictionary<string, TaskCompletionSource<PiRpcFrame>> _pendingRequests = new(StringComparer.Ordinal);
    private readonly Lock _completedIdsLock = new();
    private readonly HashSet<string> _completedResponseIds = new(StringComparer.Ordinal);
    private readonly Queue<string> _completedResponseOrder = new();
    private readonly Lock _subscribersLock = new();
    private readonly List<Channel<PiRpcFrame>> _subscribers = [];
    private readonly CancellationTokenSource _readerCts = new();
    private readonly Task _readerTask;
    private long _nextRequestNumber = -1;
    private volatile Exception? _fault;
    private int _disposed;

    public PiRpcConnection(
        IPiRpcTransport transport,
        TimeSpan responseTimeout,
        TimeProvider? timeProvider = null,
        Action<PiRpcFrame>? onInboundEvent = null,
        Action<string, PiRpcFrame>? onDiagnostic = null)
    {
        _transport = transport ?? throw new ArgumentNullException(nameof(transport));
        _responseTimeout = responseTimeout > TimeSpan.Zero ? responseTimeout : TimeSpan.FromSeconds(30);
        _timeProvider = timeProvider ?? TimeProvider.System;
        _onInboundEvent = onInboundEvent;
        _onDiagnostic = onDiagnostic;
        _readerTask = Task.Run(ReadLoopAsync);
    }

    public Exception? Fault => _fault;

    public bool IsFaulted => _fault is not null;

    public string NextRequestId()
    {
        var seq = Interlocked.Increment(ref _nextRequestNumber);
        return string.Create(CultureInfo.InvariantCulture, $"{_transport.RequestIdPrefix}{seq}");
    }

    /// <summary>
    /// Subscribes to unsolicited inbound event frames BEFORE issuing a command so no frames are missed.
    /// A stalled reader exceeding <see cref="SubscriberCapacity"/> queued events receives a
    /// <see cref="PiProtocolException"/> after draining buffered events.
    /// </summary>
    public EventSubscription SubscribeEvents()
    {
        var channel = Channel.CreateBounded<PiRpcFrame>(new BoundedChannelOptions(SubscriberCapacity)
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

    /// <summary>
    /// Sends a serialized JSON-RPC command with request <paramref name="requestId"/> and awaits its matching <c>response</c> frame.
    /// </summary>
    public async Task<PiRpcFrame> SendCommandAsync(
        string requestId,
        string serializedJsonLine,
        CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(requestId);
        ArgumentException.ThrowIfNullOrWhiteSpace(serializedJsonLine);

        if (_fault is { } existingFault)
        {
            throw existingFault;
        }

        var tcs = new TaskCompletionSource<PiRpcFrame>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!_pendingRequests.TryAdd(requestId, tcs))
        {
            throw new InvalidOperationException($"Duplicate Pi RPC request id '{requestId}'.");
        }

        try
        {
            await _transport.SendLineAsync(serializedJsonLine, ct).ConfigureAwait(false);
        }
        catch
        {
            _pendingRequests.TryRemove(requestId, out _);
            throw;
        }

        using var timeoutCts = new CancellationTokenSource(_responseTimeout, _timeProvider);
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);

        try
        {
            return await tcs.Task.WaitAsync(linkedCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && timeoutCts.IsCancellationRequested)
        {
            _pendingRequests.TryRemove(requestId, out _);
            throw new TimeoutException(
                $"Timed out after {_responseTimeout.TotalSeconds:F1}s waiting for Pi RPC response '{requestId}'.");
        }
        catch
        {
            _pendingRequests.TryRemove(requestId, out _);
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
            // Ignore shutdown cancellation/faults on dispose.
        }

        await _transport.DisposeAsync().ConfigureAwait(false);
        _readerCts.Dispose();
    }

    private void Unsubscribe(Channel<PiRpcFrame> channel)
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
                // Strict fail-closed parse: malformed JSON immediately faults the connection and closes transport.
                var frame = PiRpcJson.ParseInboundLine(line);

                if (string.Equals(frame.Type, "response", StringComparison.Ordinal))
                {
                    if (string.IsNullOrWhiteSpace(frame.Id))
                    {
                        throw new PiProtocolException("Pi RPC 'response' frame is missing required 'id' field.");
                    }

                    if (_pendingRequests.TryRemove(frame.Id, out var tcs))
                    {
                        RecordCompletedResponseId(frame.Id);
                        tcs.TrySetResult(frame);
                    }
                    else
                    {
                        var message = IsCompletedResponseId(frame.Id)
                            ? $"Duplicate Pi RPC response received for already-completed id '{frame.Id}'."
                            : $"Unexpected Pi RPC response received for unknown id '{frame.Id}'.";
                        _onDiagnostic?.Invoke(message, frame);
                    }
                }
                else
                {
                    _onInboundEvent?.Invoke(frame);
                    BroadcastEvent(frame);
                }
            }

            CompleteAll(null);
        }
        catch (OperationCanceledException) when (_readerCts.IsCancellationRequested)
        {
            CompleteAll(null);
        }
        catch (PiProtocolException ex)
        {
            _fault = ex;
            CompleteAll(ex);
            // Fail closed: tear down the transport immediately so no corrupted stream can continue.
            try
            {
                await _transport.CloseAsync(CancellationToken.None).ConfigureAwait(false);
            }
            catch
            {
                // Best effort on fault teardown.
            }
        }
        catch (Exception ex)
        {
            var protocolEx = new PiProtocolException($"Pi RPC transport read failed: {ex.Message}", ex);
            _fault = protocolEx;
            CompleteAll(protocolEx);
        }
    }

    private void RecordCompletedResponseId(string id)
    {
        lock (_completedIdsLock)
        {
            if (!_completedResponseIds.Add(id))
            {
                return;
            }

            _completedResponseOrder.Enqueue(id);
            while (_completedResponseOrder.Count > MaxTrackedCompletedResponseIds)
            {
                var oldest = _completedResponseOrder.Dequeue();
                _completedResponseIds.Remove(oldest);
            }
        }
    }

    private bool IsCompletedResponseId(string id)
    {
        lock (_completedIdsLock)
        {
            return _completedResponseIds.Contains(id);
        }
    }

    private void BroadcastEvent(PiRpcFrame frame)
    {
        lock (_subscribersLock)
        {
            for (int i = _subscribers.Count - 1; i >= 0; i--)
            {
                var writer = _subscribers[i].Writer;
                if (!writer.TryWrite(frame))
                {
                    _subscribers.RemoveAt(i);
                    writer.TryComplete(new PiProtocolException(
                        $"Pi RPC subscription exceeded {SubscriberCapacity} buffered events."));
                }
            }
        }
    }

    private void CompleteAll(Exception? error)
    {
        var pendingError = error ?? new IOException("Pi RPC transport closed before response arrived.");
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

    /// <summary>Scoped subscription to unsolicited inbound frames on a <see cref="PiRpcConnection"/>.</summary>
    public sealed class EventSubscription : IDisposable
    {
        private readonly PiRpcConnection _owner;
        private readonly Channel<PiRpcFrame> _channel;
        private int _disposed;

        internal EventSubscription(PiRpcConnection owner, Channel<PiRpcFrame> channel)
        {
            _owner = owner;
            _channel = channel;
        }

        public ChannelReader<PiRpcFrame> Reader => _channel.Reader;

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
