namespace Noe.Providers.Codex.Transport;

/// <summary>Identifies why a Codex app-server transport was launched.</summary>
public enum CodexProcessRole
{
    LiveSession,
    Probe,
}

/// <summary>Launch specification for a <c>codex app-server</c> transport process.</summary>
public sealed record CodexAppServerLaunchSpec(
    CodexProcessRole Role,
    string BinaryPath,
    IReadOnlyList<string> Arguments,
    string WorkingDirectory,
    IReadOnlyDictionary<string, string> Environment,
    TimeSpan ShutdownGracePeriod);

/// <summary>
/// Bidirectional LF-delimited UTF-8 JSON-RPC 2.0 transport abstraction for Codex app-server.
/// Implemented by <see cref="ProcessCodexAppServerTransport"/> in production and by deterministic
/// replay fakes in tests.
/// </summary>
public interface ICodexAppServerTransport : IAsyncDisposable
{
    /// <summary>True once the underlying transport has exited or been closed.</summary>
    bool IsClosed { get; }

    /// <summary>Captured bounded stderr diagnostics from the child process, if any.</summary>
    string StderrDiagnostics { get; }

    /// <summary>Sends a single LF-delimited JSON-RPC frame to child stdin.</summary>
    ValueTask SendLineAsync(string jsonLine, CancellationToken ct);

    /// <summary>Reads raw LF-delimited lines from child stdout until EOF or cancellation.</summary>
    IAsyncEnumerable<string> ReadLinesAsync(CancellationToken ct);

    /// <summary>Requests graceful shutdown (<c>SIGTERM</c> then <c>SIGKILL</c>).</summary>
    Task CloseAsync(CancellationToken ct = default);
}

/// <summary>Factory that launches <see cref="ICodexAppServerTransport"/> instances.</summary>
public interface ICodexAppServerTransportFactory
{
    Task<ICodexAppServerTransport> StartAsync(CodexAppServerLaunchSpec spec, CancellationToken ct);
}

/// <summary>Outcome of invoking <c>codex --version</c> during capability probing.</summary>
public sealed record CodexVersionCommandResult(
    bool Succeeded,
    int ExitCode,
    string StandardOutput,
    string StandardError);

/// <summary>Executes the lightweight version probe command (<c>codex --version</c>) with isolated env.</summary>
public interface ICodexCliVersionRunner
{
    Task<CodexVersionCommandResult> GetVersionAsync(
        string binaryPath,
        string workingDirectory,
        IReadOnlyDictionary<string, string> environment,
        CancellationToken ct);
}
