using System.Buffers;
using System.Net.WebSockets;
using System.Runtime.CompilerServices;

namespace Noe.Host.Agents.Servers;

/// <summary>One WebSocket carrying <see cref="ServerFrame"/>s. Both sides use it. Sends are serialized.</summary>
internal sealed class ServerLink(WebSocket socket) : IDisposable
{
    /// <summary>A peer that stops answering is dropped after interval plus timeout, so its calls move elsewhere quickly.</summary>
    public static readonly TimeSpan KeepAliveInterval = TimeSpan.FromSeconds(10), KeepAliveTimeout = TimeSpan.FromSeconds(20);

    private readonly SemaphoreSlim _send = new(1, 1);
    private readonly CancellationTokenSource _closed = new();

    public CancellationToken Closed => _closed.Token;

    /// <summary>
    /// Cancelling <paramref name="ct"/> only stops waiting for the turn to send. A started send always finishes,
    /// because a cancelled WebSocket send aborts the connection for every other call.
    /// </summary>
    public async Task SendAsync(string type, long call = 0, object? body = null, ReadOnlyMemory<byte> payload = default,
        CancellationToken ct = default)
    {
        var frame = ServerProtocol.Encode(type, call, body, payload.Span);
        if (frame.Length > ServerProtocol.MaxFrameBytes) throw new InvalidDataException("The message is too large to send.");
        await _send.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (socket.State != WebSocketState.Open) throw new WebSocketException(WebSocketError.InvalidState);
            await socket.SendAsync(frame, WebSocketMessageType.Binary, true, _closed.Token).ConfigureAwait(false);
        }
        catch (ObjectDisposedException) { throw new WebSocketException(WebSocketError.InvalidState); }
        finally { _send.Release(); }
    }

    /// <summary>Frames until the peer closes or the connection breaks. Never throws for a broken connection.</summary>
    public async IAsyncEnumerable<ServerFrame> ReadAsync([EnumeratorCancellation] CancellationToken ct)
    {
        var buffer = new ArrayBufferWriter<byte>(64 * 1024);
        try
        {
            while (true)
            {
                buffer.ResetWrittenCount();
                ValueWebSocketReceiveResult part;
                try
                {
                    do
                    {
                        part = await socket.ReceiveAsync(buffer.GetMemory(32 * 1024), ct).ConfigureAwait(false);
                        buffer.Advance(part.Count);
                        if (buffer.WrittenCount > ServerProtocol.MaxFrameBytes) yield break;
                    } while (!part.EndOfMessage);
                }
                catch (Exception ex) when (ex is WebSocketException or IOException or ObjectDisposedException or OperationCanceledException)
                {
                    yield break;
                }
                if (part.MessageType != WebSocketMessageType.Binary) yield break;
                yield return ServerProtocol.Decode(buffer.WrittenSpan.ToArray());
            }
        }
        finally { Close(); }
    }

    public void Close()
    {
        try { _closed.Cancel(); }
        catch (ObjectDisposedException) { }
        socket.Abort();
    }

    public async Task CloseGracefullyAsync(string reason)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        try
        {
            await _send.WaitAsync(timeout.Token).ConfigureAwait(false);
            try { await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, reason, timeout.Token).ConfigureAwait(false); }
            finally { _send.Release(); }
        }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or ObjectDisposedException or IOException) { }
    }

    public void Dispose()
    {
        Close();
        socket.Dispose();
    }
}
