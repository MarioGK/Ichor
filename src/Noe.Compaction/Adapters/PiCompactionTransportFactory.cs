using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Provider.Pi.Compaction;
using Noe.Provider.Pi.Protocol;
using Noe.Provider.Pi.Transport;

namespace Noe.Compaction.Adapters;

/// <summary>
/// A passive tap for the live E08 connection. E08 checks the correlated prompt response, but
/// its outcome substitutes helper defaults for missing fields and omits the actual first kept
/// entry. Keep the original completion for the coordinator without consuming any Pi events.
/// </summary>
public sealed class PiCompactionTransportFactory(IPiRpcTransportFactory inner) : IPiRpcTransportFactory
{
    private readonly ConcurrentDictionary<string, Receipt> _pending = new(StringComparer.Ordinal);

    private sealed class Receipt
    {
        public PiCompactionEndEvent? End;
    }

    internal async Task<(CompactionOutcome Result, PiCompactionEndEvent? End)> ObserveAsync(
        PiPreparedCompactionPayload payload, Func<Task<CompactionOutcome>> deliver)
    {
        var command = PiPreparedCompactionSupport.PreparedCompactionCommandPrefix + payload.ToBase64();
        var receipt = new Receipt();
        if (!_pending.TryAdd(command, receipt)) throw new InvalidOperationException("Pi delivery already pending.");
        try
        {
            var result = await deliver();
            return (result, Volatile.Read(ref receipt.End));
        }
        finally
        {
            _pending.TryRemove(command, out _);
        }
    }

    public async Task<IPiRpcTransport> StartAsync(PiRpcLaunchSpec spec, CancellationToken ct)
    {
        var transport = await inner.StartAsync(spec, ct);
        return spec.Role == PiRpcProcessRole.LiveSession ? new LiveTransport(transport, _pending) : transport;
    }

    private sealed class LiveTransport(IPiRpcTransport transport, ConcurrentDictionary<string, Receipt> pending)
        : IPiRpcTransport
    {
        private Receipt? _delivered;
        private Receipt? _consuming;
        public string RequestIdPrefix => transport.RequestIdPrefix;
        public bool IsClosed => transport.IsClosed;
        public string StderrDiagnostics => transport.StderrDiagnostics;
        public Task CloseAsync(CancellationToken ct = default) => transport.CloseAsync(ct);
        public ValueTask DisposeAsync() => transport.DisposeAsync();

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            if (Volatile.Read(ref _delivered) != null ||
                jsonLine.Contains(PiPreparedCompactionSupport.PreparedCompactionCommandPrefix, StringComparison.Ordinal))
            {
                using var doc = JsonDocument.Parse(jsonLine);
                // E08 subscribes after the prompt ack and just before sending compact. Ignore
                // unrelated completions that arrived before that subscription.
                if (PiRpcJson.TryGetString(doc.RootElement, "type") == "compact")
                    Volatile.Write(ref _consuming, Interlocked.Exchange(ref _delivered, null));
                else if (PiRpcJson.TryGetString(doc.RootElement, "message") is { } message &&
                    pending.TryGetValue(message, out var receipt))
                    Volatile.Write(ref _delivered, receipt);
            }
            return transport.SendLineAsync(jsonLine, ct);
        }

        public async IAsyncEnumerable<string> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
        {
            await foreach (var line in transport.ReadLinesAsync(ct))
            {
                if (Volatile.Read(ref _consuming) != null && line.Contains("compaction_end", StringComparison.Ordinal) &&
                    PiRpcJson.ParseInboundLine(line) is { Type: "compaction_end" } frame &&
                    Interlocked.Exchange(ref _consuming, null) is { } receipt)
                    Volatile.Write(ref receipt.End, PiRpcJson.ParseCompactionEnd(frame.Root));
                yield return line;
            }
        }
    }
}
