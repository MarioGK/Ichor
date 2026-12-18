using System.Diagnostics;
using System.Text;

namespace Noe.Vpn;

public static class NetBirdArgGuard
{
    public const int MaxExternalIdLength = 128;

    public static void RejectLeadingDash(string value, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(value, paramName);
        if (value.Contains('\0'))
            throw new ArgumentException("Arguments cannot contain NUL characters.", paramName);
        if (value.StartsWith('-'))
            throw new ArgumentException("Arguments cannot start with a leading dash.", paramName);
    }

    public static void RejectControlOrNul(string value, string paramName)
    {
        ArgumentNullException.ThrowIfNull(value, paramName);
        foreach (char c in value)
        {
            if (c == '\0' || char.IsControl(c))
                throw new ArgumentException("Arguments cannot contain control or NUL characters.", paramName);
        }
    }

    /// <summary>
    /// Validates NetBird external IDs (peer IDs, setup key IDs) before interpolating them into
    /// REST URL paths. Rejects empty values, path traversal, separators, query/fragment delimiters,
    /// percent-encoding, whitespace, control characters, and leading dashes.
    /// </summary>
    public static void ValidateExternalId(string value, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(value, paramName);
        if (value.Length > MaxExternalIdLength)
            throw new ArgumentException($"Identifier exceeds {MaxExternalIdLength} characters.", paramName);
        if (value.StartsWith('-'))
            throw new ArgumentException("Identifier cannot start with a dash.", paramName);
        if (value is "." or "..")
            throw new ArgumentException("Identifier cannot be a path traversal segment.", paramName);

        foreach (char c in value)
        {
            bool allowed = char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.';
            if (!allowed)
                throw new ArgumentException($"Identifier contains disallowed character '{c}'.", paramName);
        }

        if (value.Contains("..", StringComparison.Ordinal))
            throw new ArgumentException("Identifier cannot contain path traversal sequences.", paramName);
    }
}

public sealed record NetBirdCliResult(
    int ExitCode,
    string Stdout,
    string Stderr,
    bool StdoutTruncated = false,
    bool StderrTruncated = false)
{
    public bool Succeeded => ExitCode == 0;
}

public interface INetBirdCliRunner
{
    Task<NetBirdCliResult> RunAsync(
        IReadOnlyList<string> arguments,
        IReadOnlyDictionary<string, string?>? environment = null,
        TimeSpan? timeout = null,
        CancellationToken ct = default);
}

/// <summary>
/// Invokes the unmodified <c>netbird</c> client CLI (BSD-3-Clause) using <see cref="ProcessStartInfo.ArgumentList"/>
/// with <c>UseShellExecute = false</c> so no shell is ever spawned.
/// </summary>
public sealed class ProcessNetBirdCliRunner : INetBirdCliRunner
{
    private readonly NetBirdClientOptions _options;

    public ProcessNetBirdCliRunner(NetBirdClientOptions options)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
        ArgumentOutOfRangeException.ThrowIfNegative(options.MaxOutputBytes);
        NetBirdArgGuard.RejectControlOrNul(options.ExecutablePath, nameof(options.ExecutablePath));
        if (string.IsNullOrWhiteSpace(options.ExecutablePath))
            throw new ArgumentException("Executable path cannot be empty.", nameof(options));
    }

    public async Task<NetBirdCliResult> RunAsync(
        IReadOnlyList<string> arguments,
        IReadOnlyDictionary<string, string?>? environment = null,
        TimeSpan? timeout = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(arguments);
        ct.ThrowIfCancellationRequested();

        var start = new ProcessStartInfo(_options.ExecutablePath)
        {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };

        foreach (string argument in arguments)
        {
            ArgumentNullException.ThrowIfNull(argument);
            if (argument.Contains('\0'))
                throw new ArgumentException("NetBird CLI arguments cannot contain NUL.", nameof(arguments));
            start.ArgumentList.Add(argument);
        }

        if (environment is not null)
        {
            foreach (var (key, value) in environment)
                start.Environment[key] = value;
        }

        using var deadline = new CancellationTokenSource(timeout ?? _options.CommandTimeout);
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct, deadline.Token);
        using var process = Process.Start(start)
            ?? throw new InvalidOperationException($"Failed to start NetBird CLI '{_options.ExecutablePath}'.");

        process.StandardInput.Close();
        var stdout = DrainAsync(process.StandardOutput.BaseStream, _options.MaxOutputBytes, stop.Token);
        var stderr = DrainAsync(process.StandardError.BaseStream, _options.MaxOutputBytes, stop.Token);
        var exit = process.WaitForExitAsync();
        var completion = Task.WhenAll(stdout, stderr, exit);

        int code;
        try
        {
            await completion.WaitAsync(stop.Token);
            stop.Token.ThrowIfCancellationRequested();
            code = process.ExitCode;
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) when (process.HasExited) { }
            await completion;
            ct.ThrowIfCancellationRequested();
            code = 124;
        }

        var output = await stdout;
        var error = await stderr;
        return new NetBirdCliResult(code, output.Text, error.Text, output.Truncated, error.Truncated);
    }

    private static async Task<(string Text, bool Truncated)> DrainAsync(
        Stream stream,
        int maxOutputBytes,
        CancellationToken ct)
    {
        using var captured = new MemoryStream();
        byte[] buffer = new byte[8192];
        bool truncated = false;
        try
        {
            int count;
            while ((count = await stream.ReadAsync(buffer, ct)) > 0)
            {
                int keep = Math.Min(count, maxOutputBytes - (int)captured.Length);
                if (keep > 0)
                    captured.Write(buffer, 0, keep);
                truncated |= keep < count;
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }

        return (Encoding.UTF8.GetString(captured.GetBuffer(), 0, (int)captured.Length), truncated);
    }
}
