using System.Diagnostics;
using System.Text;

namespace Noe.Git.Runner;

public sealed record GitProcessResult(int ExitCode, string Stdout, string Stderr,
    bool StdoutTruncated = false, bool StderrTruncated = false)
{
    internal string RequireOutput()
    {
        if (ExitCode != 0)
            throw new InvalidOperationException($"Git exited with code {ExitCode}: {Stderr}");
        if (StdoutTruncated)
            throw new InvalidDataException("Git output exceeded the capture limit.");
        return Stdout;
    }
}

public sealed class GitProcessRunner
{
    private static readonly string[] ClearedEnvironmentVariables =
    [
        "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
        "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_PREFIX"
    ];

    private readonly int _maxOutputBytes;

    public GitProcessRunner(int maxOutputBytes = 4 * 1024 * 1024)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(maxOutputBytes);
        _maxOutputBytes = maxOutputBytes;
    }

    public Task<GitProcessResult> RunAsync(string repo, IReadOnlyList<string> arguments,
        IReadOnlyDictionary<string, string?>? environment = null, TimeSpan? timeout = null,
        CancellationToken cancellationToken = default) =>
        RunAsync(repo, arguments, ReadOnlyMemory<byte>.Empty, environment, timeout, cancellationToken);

    public async Task<GitProcessResult> RunAsync(string repo, IReadOnlyList<string> arguments,
        ReadOnlyMemory<byte> standardInput, IReadOnlyDictionary<string, string?>? environment = null,
        TimeSpan? timeout = null, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var start = new ProcessStartInfo("git")
        {
            WorkingDirectory = repo,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        foreach (var argument in arguments)
        {
            if (argument.Contains('\0'))
                throw new ArgumentException("Git arguments cannot contain NUL.", nameof(arguments));
            start.ArgumentList.Add(argument);
        }

        // A parent Git hook, for example, may have exported paths for a different worktree.
        foreach (var name in ClearedEnvironmentVariables)
            start.Environment.Remove(name);
        start.Environment["GIT_TERMINAL_PROMPT"] = "0";
        if (environment != null)
            foreach (var (name, value) in environment)
                start.Environment[name] = value;

        using var deadline = new CancellationTokenSource(timeout ?? TimeSpan.FromMinutes(2));
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Cannot start Git.");
        Task? writeInput = null;
        if (standardInput.IsEmpty)
            process.StandardInput.Close();
        var stdout = DrainAsync(process.StandardOutput.BaseStream, stop.Token);
        var stderr = DrainAsync(process.StandardError.BaseStream, stop.Token);
        if (!standardInput.IsEmpty)
            writeInput = WriteInputAsync(process.StandardInput.BaseStream, standardInput, stop.Token);
        var exit = process.WaitForExitAsync();
        var completion = writeInput == null
            ? Task.WhenAll(stdout, stderr, exit)
            : Task.WhenAll(writeInput, stdout, stderr, exit);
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
            cancellationToken.ThrowIfCancellationRequested();
            code = 124;
        }
        var output = await stdout;
        var error = await stderr;
        return new(code, output.Text, error.Text, output.Truncated, error.Truncated);
    }

    private static async Task WriteInputAsync(Stream stream, ReadOnlyMemory<byte> input, CancellationToken token)
    {
        try
        {
            await stream.WriteAsync(input, token);
        }
        catch (IOException)
        {
            // Git may exit early on error before reading all of stdin.
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
        }
        finally
        {
            try { stream.Close(); }
            catch (IOException) { }
        }
    }

    private async Task<(string Text, bool Truncated)> DrainAsync(Stream stream, CancellationToken token)
    {
        using var captured = new MemoryStream();
        var buffer = new byte[8192];
        var truncated = false;
        try
        {
            // Keep draining both pipes even after the limit so Git can always finish writing.
            int count;
            while ((count = await stream.ReadAsync(buffer, token)) > 0)
            {
                var keep = Math.Min(count, _maxOutputBytes - (int)captured.Length);
                captured.Write(buffer, 0, keep);
                truncated |= keep < count;
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        return (Encoding.UTF8.GetString(captured.GetBuffer(), 0, (int)captured.Length), truncated);
    }
}
