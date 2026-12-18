using System.Globalization;

namespace Noe.Providers.Claude.Transport;

/// <summary>Why a Claude CLI process was launched.</summary>
public enum ClaudeStreamProcessRole
{
    LiveSession,
    CompactionHelper,
}

/// <summary>Launch specification for one <c>claude … --input-format stream-json --output-format stream-json</c> process.</summary>
public sealed record ClaudeStreamLaunchSpec(
    ClaudeStreamProcessRole Role,
    string BinaryPath,
    IReadOnlyList<string> Arguments,
    string WorkingDirectory,
    IReadOnlyDictionary<string, string> Environment,
    TimeSpan ShutdownGracePeriod,
    int MaxLineBytes,
    int MaxStderrChars)
{
    /// <summary>Redacted rendering: credential values in <see cref="Environment"/> are never printed.</summary>
    public override string ToString() => string.Create(CultureInfo.InvariantCulture,
        $"ClaudeStreamLaunchSpec {{ Role = {Role}, BinaryPath = {BinaryPath}, Arguments = [{string.Join(' ', Arguments.Select(RedactArgument))}], WorkingDirectory = {WorkingDirectory}, Environment = [{ClaudeEnvironmentBuilder.Describe(Environment)}] }}");

    // Free-text arguments (system prompts) can be long and personal; render only their size.
    private static string RedactArgument(string argument) =>
        argument.Length > 128 || argument.Contains('\n', StringComparison.Ordinal)
            ? string.Create(CultureInfo.InvariantCulture, $"<{argument.Length} chars>")
            : argument;
}

/// <summary>One stdout frame. An oversized frame carries no text: its bytes were discarded while reading.</summary>
public readonly record struct ClaudeStreamLine(string Text, long ByteLength, bool Oversized)
{
    public static ClaudeStreamLine Of(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        return new(text, System.Text.Encoding.UTF8.GetByteCount(text), false);
    }

    public static ClaudeStreamLine TooLong(long byteLength) => new(string.Empty, byteLength, true);
}

/// <summary>
/// LF-delimited UTF-8 JSONL transport to one Claude CLI process. Implemented by <see cref="ProcessClaudeStreamTransport"/>
/// in production and by deterministic replay fakes in tests.
/// </summary>
public interface IClaudeStreamTransport : IAsyncDisposable
{
    /// <summary>True once the process exited or the transport was closed.</summary>
    bool IsClosed { get; }

    /// <summary>Exit code once the process exited; null while it runs or when unknown.</summary>
    int? ExitCode { get; }

    /// <summary>Bounded stderr captured from the process.</summary>
    string StderrDiagnostics { get; }

    /// <summary>
    /// Writes one single-line JSON frame followed by LF. <paramref name="ct"/> is honored only until the write begins:
    /// once begun, the line is written whole, so an <see cref="OperationCanceledException"/> means nothing was written.
    /// </summary>
    ValueTask SendLineAsync(string jsonLine, CancellationToken ct);

    /// <summary>Reads stdout frames until EOF or cancellation. Called by exactly one reader.</summary>
    IAsyncEnumerable<ClaudeStreamLine> ReadLinesAsync(CancellationToken ct);

    /// <summary>Waits up to <paramref name="timeout"/> for the process to exit. Returns true when it has exited.</summary>
    Task<bool> WaitForExitAsync(TimeSpan timeout, CancellationToken ct);

    /// <summary>Closes stdin, waits for the grace period, then kills the whole process tree.</summary>
    Task CloseAsync(CancellationToken ct = default);
}

/// <summary>Starts transports for live sessions and compaction helpers.</summary>
public interface IClaudeStreamTransportFactory
{
    Task<IClaudeStreamTransport> StartAsync(ClaudeStreamLaunchSpec spec, CancellationToken ct);
}

/// <summary>Outcome of <c>claude --version</c>.</summary>
public sealed record ClaudeVersionCommandResult(bool Succeeded, int ExitCode, string StandardOutput, string StandardError);

/// <summary>Runs <c>claude --version</c> with the isolated environment.</summary>
public interface IClaudeCliVersionRunner
{
    Task<ClaudeVersionCommandResult> GetVersionAsync(
        string binaryPath,
        string workingDirectory,
        IReadOnlyDictionary<string, string> environment,
        TimeSpan timeout,
        CancellationToken ct);
}
