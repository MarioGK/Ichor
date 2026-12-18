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
    private readonly ConcurrentDictionary<string, PiCompactionReceipt> _pending = new(StringComparer.Ordinal);

    /// <summary>The wrapped factory that actually starts Pi processes.</summary>
    public IPiRpcTransportFactory Inner { get; } = inner ?? throw new ArgumentNullException(nameof(inner));

    /// <summary>
    /// Runs <paramref name="deliver"/> with <paramref name="receipt"/> bound to the payload's command. The receipt
    /// records, even when <paramref name="deliver"/> throws, whether <c>compact</c> was handed to the live transport
    /// and the original <c>compaction_end</c>.
    /// </summary>
    internal async Task<CompactionOutcome> ObserveAsync(
        PiPreparedCompactionPayload payload, PiCompactionReceipt receipt, Func<Task<CompactionOutcome>> deliver)
    {
        var command = PiPreparedCompactionSupport.PreparedCompactionCommandPrefix + payload.ToBase64();
        if (!_pending.TryAdd(command, receipt)) throw new InvalidOperationException("Pi delivery already pending.");
        try
        {
            return await deliver();
        }
        finally
        {
            _pending.TryRemove(command, out _);
        }
    }

    public async Task<IPiRpcTransport> StartAsync(PiRpcLaunchSpec spec, CancellationToken ct)
    {
        var transport = await Inner.StartAsync(spec, ct);
        return spec.Role == PiRpcProcessRole.LiveSession ? new LiveTransport(transport, _pending) : transport;
    }

    private sealed class LiveTransport(IPiRpcTransport transport, ConcurrentDictionary<string, PiCompactionReceipt> pending)
        : IPiRpcTransport
    {
        private PiCompactionReceipt? _delivered;
        private PiCompactionReceipt? _consuming;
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
                {
                    // Marked before the write: a send that fails part-way may still have reached Pi.
                    var receipt = Interlocked.Exchange(ref _delivered, null);
                    receipt?.MarkCompactDispatched();
                    Volatile.Write(ref _consuming, receipt);
                }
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
                    receipt.End = PiRpcJson.ParseCompactionEnd(frame.Root);
                yield return line;
            }
        }
    }
}

/// <summary>What the live transport observed for one prepared-compaction delivery.</summary>
internal sealed class PiCompactionReceipt
{
    private PiCompactionEndEvent? _end;
    private int _compactDispatched;

    /// <summary>True once <c>compact</c> was handed to the live transport: from then on Pi may have compacted.</summary>
    public bool CompactDispatched => Volatile.Read(ref _compactDispatched) != 0;

    public PiCompactionEndEvent? End
    {
        get => Volatile.Read(ref _end);
        set => Volatile.Write(ref _end, value);
    }

    public void MarkCompactDispatched() => Volatile.Write(ref _compactDispatched, 1);
}
