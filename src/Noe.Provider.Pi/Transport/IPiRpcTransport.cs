namespace Noe.Provider.Pi.Transport;

/// <summary>Identifies why a Pi RPC transport was launched.</summary>
public enum PiRpcProcessRole
{
    LiveSession,
    CompactionHelper,
    Probe,
}

/// <summary>Launch specification for a <c>pi --mode rpc</c> transport process.</summary>
public sealed record PiRpcLaunchSpec(
    PiRpcProcessRole Role,
    string BinaryPath,
    IReadOnlyList<string> Arguments,
    string WorkingDirectory,
    IReadOnlyDictionary<string, string> Environment,
    TimeSpan ShutdownGracePeriod,
    string RequestIdPrefix = "noe-");

/// <summary>
/// Bidirectional LF-delimited UTF-8 JSON-RPC transport abstraction for Pi.
/// Implemented by <see cref="ProcessPiRpcTransport"/> in production and by deterministic replay fakes in tests.
/// </summary>
public interface IPiRpcTransport : IAsyncDisposable
{
    /// <summary>Prefix used for request IDs issued over this transport.</summary>
    string RequestIdPrefix { get; }

    /// <summary>True once the underlying transport has exited or been closed.</summary>
    bool IsClosed { get; }

    /// <summary>Captured bounded stderr diagnostics from the process, if any.</summary>
    string StderrDiagnostics { get; }

    /// <summary>Sends a single LF-delimited JSON line to Pi stdin.</summary>
    ValueTask SendLineAsync(string jsonLine, CancellationToken ct);

    /// <summary>Reads raw LF-delimited lines from Pi stdout until EOF or cancellation.</summary>
    IAsyncEnumerable<string> ReadLinesAsync(CancellationToken ct);

    /// <summary>Requests graceful shutdown (<c>SIGTERM</c> then <c>SIGKILL</c>).</summary>
    Task CloseAsync(CancellationToken ct = default);
}

/// <summary>Factory that launches <see cref="IPiRpcTransport"/> instances for live sessions, probes, and compaction helpers.</summary>
public interface IPiRpcTransportFactory
{
    Task<IPiRpcTransport> StartAsync(PiRpcLaunchSpec spec, CancellationToken ct);
}

/// <summary>Outcome of invoking <c>pi --version</c> during capability probing.</summary>
public sealed record PiVersionCommandResult(
    bool Succeeded,
    int ExitCode,
    string StandardOutput,
    string StandardError);

/// <summary>Executes the lightweight version probe command (<c>pi --version</c>) with isolated env.</summary>
public interface IPiCliVersionRunner
{
    Task<PiVersionCommandResult> GetVersionAsync(
        string binaryPath,
        string workingDirectory,
        IReadOnlyDictionary<string, string> environment,
        CancellationToken ct);
}
