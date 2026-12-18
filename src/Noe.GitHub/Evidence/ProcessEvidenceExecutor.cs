using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using Noe.Git.Guards;
using Noe.Primitives;
using Noe.Secrets.Masking;

namespace Noe.GitHub.Evidence;

public sealed record EvidenceProcessRequest(
    string WorkingDirectory, IReadOnlyList<string> Command,
    IReadOnlyDictionary<string, string> Environment, TimeSpan Timeout);

public sealed record EvidenceProcessResult(
    int ExitCode, string Stdout = "", string Stderr = "",
    bool StdoutTruncated = false, bool StderrTruncated = false,
    bool TimedOut = false, bool Cancelled = false);

public interface IEvidenceProcessExecutor
{
    Task<EvidenceProcessResult> ExecuteAsync(EvidenceProcessRequest request, CancellationToken ct);
}

public sealed class ProcessEvidenceExecutor(
    EvidenceRunnerOptions options, Func<StreamingSecretMasker> createMasker) : IEvidenceProcessExecutor
{
    public async Task<EvidenceProcessResult> ExecuteAsync(EvidenceProcessRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var start = new ProcessStartInfo(ResolveExecutable(request))
        {
            WorkingDirectory = request.WorkingDirectory,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        foreach (var argument in request.Command.Skip(1))
            start.ArgumentList.Add(argument);
        start.Environment.Clear();
        foreach (var (key, value) in request.Environment)
            start.Environment.Add(key, value);

        var stdoutMasker = createMasker();
        var stderrMasker = createMasker();
        using var timeout = new CancellationTokenSource(request.Timeout);
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Cannot start check.");
        process.StandardInput.Close();
        var stdout = CaptureAsync(process.StandardOutput, stdoutMasker, stop.Token);
        var stderr = CaptureAsync(process.StandardError, stderrMasker, stop.Token);
        var completion = Task.WhenAll(stdout, stderr, process.WaitForExitAsync());
        try
        {
            await completion.WaitAsync(stop.Token);
            stop.Token.ThrowIfCancellationRequested();
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            try { process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) when (process.HasExited) { }
            await completion;
            return Result(-1, await stdout, await stderr) with
            {
                Cancelled = ct.IsCancellationRequested,
                TimedOut = !ct.IsCancellationRequested
            };
        }
        return Result(process.ExitCode, await stdout, await stderr);

        static EvidenceProcessResult Result(int code, (string Text, bool Truncated) output,
            (string Text, bool Truncated) error) => new(code, output.Text, error.Text, output.Truncated, error.Truncated);
    }

    // Process.Start can search the parent's PATH even when the child's environment was cleared.
    private static string ResolveExecutable(EvidenceProcessRequest request)
    {
        var name = request.Command[0];
        if (Path.GetFileNameWithoutExtension(name).ToLowerInvariant() is
            "sh" or "bash" or "dash" or "zsh" or "ksh" or "fish" or "cmd" or "powershell" or "pwsh" ||
            Path.GetExtension(name).ToLowerInvariant() is ".cmd" or ".bat")
            throw new ArgumentException("Shell commands are not check definitions.");
        if (Path.IsPathFullyQualified(name))
            return name;
        if (Path.GetFileName(name) != name)
        {
            SymlinkGuard.EnsureNoEscapingSymlinks(request.WorkingDirectory, name);
            return Path.GetFullPath(name, request.WorkingDirectory);
        }

        if (OperatingSystem.IsWindows() && !name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            name += ".exe";
        foreach (var directory in request.Environment["PATH"].Split(Path.PathSeparator))
        {
            if (!Path.IsPathFullyQualified(directory)) continue;
            var candidate = Path.Combine(directory, name);
            if (File.Exists(candidate)) return candidate;
        }
        throw new FileNotFoundException("Check executable not found.");
    }

    private async Task<(string Text, bool Truncated)> CaptureAsync(
        StreamReader reader, StreamingSecretMasker masker, CancellationToken ct)
    {
        var buffer = new char[4096];
        using var stream = new MemoryStream();
        var encoder = Encoding.UTF8.GetEncoder();
        var bytes = new byte[Encoding.UTF8.GetMaxByteCount(buffer.Length)];
        var truncated = false;
        try
        {
            // Mask before applying the byte cap, so it cannot split a secret. Always drain the pipe.
            int read;
            while ((read = await reader.ReadAsync(buffer.AsMemory(), ct)) > 0)
            {
                if (!truncated)
                    Append(masker.ProcessChunk(buffer.AsSpan(0, read)), final: false);
            }
            if (!truncated)
                Append(masker.Flush(), final: true);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Never flush an incomplete secret at the cancellation boundary.
            truncated = true;
        }
        return (Encoding.UTF8.GetString(stream.GetBuffer(), 0, (int)stream.Length), truncated);

        void Append(ReadOnlySpan<char> text, bool final)
        {
            do
            {
                encoder.Convert(text, bytes, final, out var consumed, out var count, out var complete);
                var keep = Math.Min(count, options.MaxBytesPerStream - (int)stream.Length);
                if (keep < count)
                {
                    truncated = true;
                    while (keep > 0 && (bytes[keep] & 0xc0) == 0x80) keep--;
                }
                stream.Write(bytes, 0, keep);
                if (complete || truncated) return;
                text = text[consumed..];
            } while (true);
        }
    }
}

internal static class EvidenceFaultClassifier
{
    public static FaultKind? Classify(EvidenceProcessResult process)
    {
        if (process.TimedOut || process.Cancelled || process.ExitCode == 137)
            return FaultKind.Environment;
        if (process.ExitCode == 0) return null;
        return ResourceFailure(process.Stderr) ? FaultKind.Environment : FaultKind.Work;
    }

    public static FaultKind Classify(Exception error) => error switch
    {
        OperationCanceledException or TimeoutException or OutOfMemoryException or FileNotFoundException
            or DirectoryNotFoundException => FaultKind.Environment,
        Win32Exception { NativeErrorCode: 2 or 3 or 8 or 12 or 28 or 39 or 112 } => FaultKind.Environment,
        IOException io when (io.HResult & 0xffff) is 28 or 39 or 112 => FaultKind.Environment,
        _ when ResourceFailure(error.Message) => FaultKind.Environment,
        _ => FaultKind.Check
    };

    private static bool ResourceFailure(string text) =>
        text.Contains("ENOSPC", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("no space left on device", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("disk full", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("not enough space on the disk", StringComparison.OrdinalIgnoreCase) ||
        text.Contains("out of memory", StringComparison.OrdinalIgnoreCase);
}
