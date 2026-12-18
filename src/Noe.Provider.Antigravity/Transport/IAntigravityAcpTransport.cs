namespace Noe.Provider.Antigravity.Transport;

/// <summary>Launch specification for one <c>agy acp</c> process (one per provider instance).</summary>
public sealed record AntigravityAcpLaunchSpec(
    string BinaryPath,
    IReadOnlyList<string> Arguments,
    string WorkingDirectory,
    IReadOnlyDictionary<string, string> Environment,
    IReadOnlyList<string> StateDirectories,
    TimeSpan ShutdownGracePeriod);

/// <summary>
/// Bidirectional NDJSON transport for ACP (JSON-RPC 2.0, one UTF-8 object per LF-terminated line). Implemented by
/// <see cref="ProcessAntigravityAcpTransport"/> in production and by deterministic replay fakes in tests.
/// </summary>
public interface IAntigravityAcpTransport : IAsyncDisposable
{
    /// <summary>True once the transport has exited or been closed.</summary>
    bool IsClosed { get; }

    /// <summary>Bounded stderr capture (auth URLs and language-server log lines). Never contains stdin payloads.</summary>
    string StderrDiagnostics { get; }

    /// <summary>Sends one JSON line (no embedded CR/LF).</summary>
    ValueTask SendLineAsync(string jsonLine, CancellationToken ct);

    /// <summary>Reads raw LF-delimited lines until EOF or cancellation.</summary>
    IAsyncEnumerable<string> ReadLinesAsync(CancellationToken ct);

    /// <summary>Requests a graceful shutdown (<c>SIGTERM</c> then <c>SIGKILL</c>).</summary>
    Task CloseAsync(CancellationToken ct = default);
}

/// <summary>Starts <see cref="IAntigravityAcpTransport"/> instances.</summary>
public interface IAntigravityAcpTransportFactory
{
    Task<IAntigravityAcpTransport> StartAsync(AntigravityAcpLaunchSpec spec, CancellationToken ct);
}
