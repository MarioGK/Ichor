using System.Buffers;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;

namespace Noe.Providers.Codex.Transport;

/// <summary>
/// OS-process implementation of <see cref="ICodexAppServerTransport"/> launching <c>codex app-server</c>
/// via <see cref="ProcessStartInfo.ArgumentList"/> (no shell), isolated environment, UTF-8 LF-delimited
/// JSON-RPC 2.0 over stdin/stdout, bounded stderr draining, and clean <c>SIGTERM</c> → <c>SIGKILL</c> shutdown.
/// </summary>
public sealed class ProcessCodexAppServerTransport : ICodexAppServerTransport
{
    public const int MaxJsonLineChars = 4 * 1024 * 1024;
    private const int MaxCapturedStderrChars = 32 * 1024;
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private readonly Process _process;
    private readonly TimeSpan _shutdownGracePeriod;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly Lock _stderrLock = new();
    private readonly Lock _lifecycleLock = new();
    private readonly StringBuilder _stderr = new();
    private readonly TaskCompletionSource<int> _exitTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Task _stderrDrainTask;
    private int _closed;
    private Task? _closeTask;
    private Task? _disposeTask;

    private ProcessCodexAppServerTransport(
        Process process,
        TimeSpan shutdownGracePeriod,
        TimeProvider timeProvider)
    {
        _process = process;
        _shutdownGracePeriod = shutdownGracePeriod;
        _timeProvider = timeProvider;

        _process.Exited += OnProcessExited;
        _stderrDrainTask = DrainStderrAsync();

        if (_process.HasExited)
        {
            OnProcessExited(_process, EventArgs.Empty);
        }
    }

    public bool IsClosed => Volatile.Read(ref _closed) != 0 || _exitTcs.Task.IsCompleted;

    public string StderrDiagnostics
    {
        get
        {
            lock (_stderrLock)
            {
                return _stderr.ToString();
            }
        }
    }

    /// <summary>
    /// Builds a validated <see cref="ProcessStartInfo"/> without invoking a shell.
    /// Ambient host environment variables are cleared before applying <see cref="CodexAppServerLaunchSpec.Environment"/>.
    /// </summary>
    public static ProcessStartInfo BuildStartInfo(CodexAppServerLaunchSpec spec)
    {
        ArgumentNullException.ThrowIfNull(spec);
        var binary = CodexArgumentGuard.RequireSafeBinary(spec.BinaryPath, nameof(spec.BinaryPath));

        var workingDir = string.IsNullOrWhiteSpace(spec.WorkingDirectory)
            ? Directory.GetCurrentDirectory()
            : CodexArgumentGuard.RequireSafePath(spec.WorkingDirectory, nameof(spec.WorkingDirectory));

        var startInfo = new ProcessStartInfo
        {
            FileName = binary,
            WorkingDirectory = workingDir,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = Utf8NoBom,
            StandardOutputEncoding = Utf8NoBom,
            StandardErrorEncoding = Utf8NoBom,
            CreateNoWindow = true,
        };

        foreach (var arg in spec.Arguments)
        {
            startInfo.ArgumentList.Add(CodexArgumentGuard.RequireSafeToken(arg, nameof(spec.Arguments)));
        }

        startInfo.Environment.Clear();
        foreach (var (key, value) in spec.Environment)
        {
            startInfo.Environment[key] = value;
        }

        return startInfo;
    }

    /// <summary>Starts the managed <c>codex app-server</c> subprocess.</summary>
    public static ProcessCodexAppServerTransport Start(CodexAppServerLaunchSpec spec, TimeProvider? timeProvider = null)
    {
        var startInfo = BuildStartInfo(spec);
        var process = new Process
        {
            StartInfo = startInfo,
            EnableRaisingEvents = true,
        };

        if (!process.Start())
        {
            process.Dispose();
            throw new InvalidOperationException($"Failed to launch Codex app-server process '{spec.BinaryPath}'.");
        }

        return new ProcessCodexAppServerTransport(
            process,
            spec.ShutdownGracePeriod,
            timeProvider ?? TimeProvider.System);
    }

    public async ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(jsonLine);

        if (jsonLine.AsSpan().IndexOfAny('\r', '\n') >= 0)
        {
            throw new ArgumentException("JSON-RPC frame must be single-line without embedded CR/LF.", nameof(jsonLine));
        }

        ObjectDisposedException.ThrowIf(Volatile.Read(ref _closed) != 0, this);

        var maxBytes = Utf8NoBom.GetMaxByteCount(jsonLine.Length) + 1;
        var rented = ArrayPool<byte>.Shared.Rent(maxBytes);
        try
        {
            var byteCount = Utf8NoBom.GetBytes(jsonLine.AsSpan(), rented.AsSpan());
            rented[byteCount] = (byte)'\n';

            await _writeLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                ObjectDisposedException.ThrowIf(Volatile.Read(ref _closed) != 0, this);

                var stream = _process.StandardInput.BaseStream;
                await stream.WriteAsync(rented.AsMemory(0, byteCount + 1), ct).ConfigureAwait(false);
                await stream.FlushAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                _writeLock.Release();
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    public async IAsyncEnumerable<string> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
    {
        var buffer = ArrayPool<byte>.Shared.Rent(64 * 1024);
        var partial = new ArrayBufferWriter<byte>();
        var nextPartialCharCheck = MaxJsonLineChars;
        try
        {
            var stream = _process.StandardOutput.BaseStream;
            while (!ct.IsCancellationRequested)
            {
                var read = await ReadChunkAsync(stream, buffer, ct).ConfigureAwait(false);
                if (read <= 0)
                {
                    if (partial.WrittenCount > 0)
                    {
                        var tail = DecodeAndValidateLine(partial.WrittenSpan, MaxJsonLineChars);
                        partial.ResetWrittenCount();
                        nextPartialCharCheck = MaxJsonLineChars;
                        if (tail.Length > 0)
                        {
                            yield return tail;
                        }
                    }

                    yield break;
                }

                var offset = 0;
                while (offset < read && !ct.IsCancellationRequested)
                {
                    if (TryReadNextLine(
                            buffer.AsSpan(0, read),
                            ref offset,
                            partial,
                            ref nextPartialCharCheck,
                            MaxJsonLineChars,
                            out var line)
                        && line.Length > 0)
                    {
                        yield return line;
                    }
                }
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    private static async ValueTask<int> ReadChunkAsync(Stream stream, byte[] buffer, CancellationToken ct)
    {
        try
        {
            return await stream.ReadAsync(buffer.AsMemory(), ct).ConfigureAwait(false);
        }
        catch (IOException)
        {
            return 0;
        }
        catch (ObjectDisposedException)
        {
            return 0;
        }
    }

    internal static bool TryReadNextLine(
        ReadOnlySpan<byte> chunk,
        ref int offset,
        ArrayBufferWriter<byte> partial,
        ref int nextPartialCharCheck,
        int maxLineChars,
        out string line)
    {
        var remaining = chunk[offset..];
        var newlineIdx = remaining.IndexOf((byte)'\n');
        if (newlineIdx >= 0)
        {
            var segment = remaining[..newlineIdx];
            offset += newlineIdx + 1;

            if (partial.WrittenCount == 0)
            {
                line = DecodeAndValidateLine(segment, maxLineChars);
                return true;
            }

            var combinedBytes = (long)partial.WrittenCount + segment.Length;
            var hasTrailingCr = segment.Length > 0
                ? segment[^1] == (byte)'\r'
                : partial.WrittenSpan[^1] == (byte)'\r';
            var effectiveBytes = combinedBytes - (hasTrailingCr ? 1 : 0);
            var hardMaxBytes = (long)maxLineChars * 3;
            if (effectiveBytes > hardMaxBytes)
            {
                partial.ResetWrittenCount();
                nextPartialCharCheck = maxLineChars;
                throw CreateLineTooLongException(maxLineChars);
            }

            partial.Write(segment);
            try
            {
                line = DecodeAndValidateLine(partial.WrittenSpan, maxLineChars);
                return true;
            }
            finally
            {
                partial.ResetWrittenCount();
                nextPartialCharCheck = maxLineChars;
            }
        }

        offset = chunk.Length;
        AppendPartialBytes(remaining, partial, ref nextPartialCharCheck, maxLineChars);
        line = string.Empty;
        return false;
    }

    private static void AppendPartialBytes(
        ReadOnlySpan<byte> chunk,
        ArrayBufferWriter<byte> partial,
        ref int nextPartialCharCheck,
        int maxLineChars)
    {
        if (chunk.IsEmpty)
        {
            return;
        }

        // Allow one trailing '\r' in case the next chunk begins with '\n'.
        var hasTrailingCr = chunk[^1] == (byte)'\r';
        var effectiveBytes = (long)partial.WrittenCount + chunk.Length - (hasTrailingCr ? 1 : 0);
        var hardMaxBytes = (long)maxLineChars * 3;
        if (effectiveBytes > hardMaxBytes)
        {
            partial.ResetWrittenCount();
            nextPartialCharCheck = maxLineChars;
            throw CreateLineTooLongException(maxLineChars);
        }

        partial.Write(chunk);

        if (effectiveBytes > nextPartialCharCheck)
        {
            var span = partial.WrittenSpan;
            if (!span.IsEmpty && span[^1] == (byte)'\r')
            {
                span = span[..^1];
            }

            var completeLen = TrimTrailingIncompleteUtf8(span);
            if (completeLen > maxLineChars)
            {
                var charCount = Encoding.UTF8.GetCharCount(span[..completeLen]);
                if (charCount > maxLineChars)
                {
                    partial.ResetWrittenCount();
                    nextPartialCharCheck = maxLineChars;
                    throw CreateLineTooLongException(maxLineChars);
                }

                // Every subsequent byte can decode to at most 1 UTF-16 char.
                var nextCheck = (long)completeLen + (maxLineChars - charCount);
                nextPartialCharCheck = nextCheck > int.MaxValue ? int.MaxValue : (int)nextCheck;
            }
        }
    }

    internal static string DecodeAndValidateLine(ReadOnlySpan<byte> line, int maxLineChars)
    {
        if (!line.IsEmpty && line[^1] == (byte)'\r')
        {
            line = line[..^1];
        }

        if (line.IsEmpty)
        {
            return string.Empty;
        }

        if (line.Length > maxLineChars)
        {
            var hardMaxBytes = (long)maxLineChars * 3;
            if (line.Length > hardMaxBytes || Encoding.UTF8.GetCharCount(line) > maxLineChars)
            {
                throw CreateLineTooLongException(maxLineChars);
            }
        }

        return Utf8NoBom.GetString(line);
    }

    private static int TrimTrailingIncompleteUtf8(ReadOnlySpan<byte> span)
    {
        var len = span.Length;
        var back = Math.Min(3, len);
        for (var i = 1; i <= back; i++)
        {
            var b = span[len - i];
            if ((b & 0x80) == 0)
            {
                return len;
            }

            if ((b & 0xC0) != 0x80)
            {
                var expectedLen = (b & 0xE0) == 0xC0 ? 2
                    : (b & 0xF0) == 0xE0 ? 3
                    : (b & 0xF8) == 0xF0 ? 4
                    : 1;
                return i < expectedLen ? len - i : len;
            }
        }

        return len;
    }

    private static InvalidDataException CreateLineTooLongException(int maxLineChars) =>
        new($"Codex JSONL line exceeded maximum allowed length of {maxLineChars} characters.");

    public Task CloseAsync(CancellationToken ct = default)
    {
        Task closeTask;
        lock (_lifecycleLock)
        {
            closeTask = _closeTask ??= CloseCoreAsync(ct);
        }

        return closeTask;
    }

    private async Task CloseCoreAsync(CancellationToken ct)
    {
        Interlocked.Exchange(ref _closed, 1);

        try
        {
            _process.StandardInput.Close();
        }
        catch (IOException)
        {
        }
        catch (ObjectDisposedException)
        {
        }

        if (!_exitTcs.Task.IsCompleted)
        {
            TrySendSignal(_process, isKill: false);

            if (_shutdownGracePeriod > TimeSpan.Zero)
            {
                try
                {
                    await _exitTcs.Task.WaitAsync(_shutdownGracePeriod, _timeProvider, ct).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    // Escalate to SIGKILL below.
                }
                catch (OperationCanceledException)
                {
                    // Escalate to SIGKILL below so child never leaks.
                }
            }
        }

        if (!_exitTcs.Task.IsCompleted)
        {
            TrySendSignal(_process, isKill: true);
            try
            {
                await _exitTcs.Task.WaitAsync(TimeSpan.FromSeconds(5), _timeProvider, CancellationToken.None)
                    .ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                // Best-effort wait after SIGKILL.
            }
        }

        try
        {
            await _stderrDrainTask.WaitAsync(TimeSpan.FromMilliseconds(500), CancellationToken.None).ConfigureAwait(false);
        }
        catch
        {
            // Ignore drain errors on teardown.
        }
    }

    public ValueTask DisposeAsync()
    {
        Task disposeTask;
        lock (_lifecycleLock)
        {
            disposeTask = _disposeTask ??= DisposeCoreAsync();
        }

        return new ValueTask(disposeTask);
    }

    private async Task DisposeCoreAsync()
    {
        await CloseAsync(CancellationToken.None).ConfigureAwait(false);
        _process.Exited -= OnProcessExited;
        _process.Dispose();
        _writeLock.Dispose();
    }

    private async Task DrainStderrAsync()
    {
        var buffer = new char[4096];
        try
        {
            while (true)
            {
                var read = await _process.StandardError.ReadAsync(buffer.AsMemory(), CancellationToken.None)
                    .ConfigureAwait(false);
                if (read == 0)
                {
                    break;
                }

                lock (_stderrLock)
                {
                    var remaining = MaxCapturedStderrChars - _stderr.Length;
                    if (remaining <= 0)
                    {
                        continue;
                    }

                    var toCopy = Math.Min(read, remaining);
                    _stderr.Append(buffer.AsSpan(0, toCopy));
                }
            }
        }
        catch (IOException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
    }

    private void OnProcessExited(object? sender, EventArgs e)
    {
        int exitCode;
        try
        {
            exitCode = _process.ExitCode;
        }
        catch (InvalidOperationException)
        {
            exitCode = -1;
        }

        _exitTcs.TrySetResult(exitCode);
    }

    private static void TrySendSignal(Process process, bool isKill)
    {
        try
        {
            if (process.HasExited)
            {
                return;
            }

            if (isKill)
            {
                process.Kill(entireProcessTree: true);
                return;
            }

            if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
            {
                _ = PosixKill(process.Id, 15);
            }
        }
        catch (InvalidOperationException)
        {
        }
        catch (Win32Exception)
        {
        }
    }

    [DllImport("libc", EntryPoint = "kill", SetLastError = true)]
    private static extern int PosixKill(int pid, int sig);
}

/// <summary>Default OS-process factory for <see cref="ProcessCodexAppServerTransport"/>.</summary>
public sealed class ProcessCodexAppServerTransportFactory(TimeProvider? timeProvider = null) : ICodexAppServerTransportFactory
{
    private readonly TimeProvider _timeProvider = timeProvider ?? TimeProvider.System;

    public Task<ICodexAppServerTransport> StartAsync(CodexAppServerLaunchSpec spec, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ICodexAppServerTransport transport = ProcessCodexAppServerTransport.Start(spec, _timeProvider);
        return Task.FromResult(transport);
    }
}

/// <summary>Default OS-process runner for <c>codex --version</c>.</summary>
public sealed class ProcessCodexCliVersionRunner : ICodexCliVersionRunner
{
    private const int MaxProbeOutputChars = 64 * 1024;
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public async Task<CodexVersionCommandResult> GetVersionAsync(
        string binaryPath,
        string workingDirectory,
        IReadOnlyDictionary<string, string> environment,
        CancellationToken ct)
    {
        var spec = new CodexAppServerLaunchSpec(
            Role: CodexProcessRole.Probe,
            BinaryPath: binaryPath,
            Arguments: ["--version"],
            WorkingDirectory: workingDirectory,
            Environment: environment,
            ShutdownGracePeriod: TimeSpan.FromSeconds(1));

        var startInfo = ProcessCodexAppServerTransport.BuildStartInfo(spec);
        startInfo.StandardOutputEncoding = Utf8NoBom;
        startInfo.StandardErrorEncoding = Utf8NoBom;

        try
        {
            using var process = new Process { StartInfo = startInfo };
            if (!process.Start())
            {
                return new CodexVersionCommandResult(false, -1, string.Empty, "Failed to start process.");
            }

            process.StandardInput.Close();

            var stdoutTask = ReadToEndBoundedAsync(process.StandardOutput, MaxProbeOutputChars, ct);
            var stderrTask = ReadToEndBoundedAsync(process.StandardError, MaxProbeOutputChars, ct);

            string stdout;
            string stderr;
            try
            {
                await process.WaitForExitAsync(ct).ConfigureAwait(false);
                stdout = await stdoutTask.ConfigureAwait(false);
                stderr = await stderrTask.ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                TryKill(process);
                await WaitForExitAndObserveAsync(process, stdoutTask, stderrTask).ConfigureAwait(false);
                throw;
            }

            return new CodexVersionCommandResult(process.ExitCode == 0, process.ExitCode, stdout, stderr);
        }
        catch (Win32Exception ex)
        {
            return new CodexVersionCommandResult(false, -1, string.Empty, ex.Message);
        }
        catch (FileNotFoundException ex)
        {
            return new CodexVersionCommandResult(false, -1, string.Empty, ex.Message);
        }
    }

    internal static async Task<string> ReadToEndBoundedAsync(StreamReader reader, int maxChars, CancellationToken ct)
    {
        var buffer = new char[4096];
        var sb = new StringBuilder();
        while (true)
        {
            var read = await reader.ReadAsync(buffer.AsMemory(), ct).ConfigureAwait(false);
            if (read == 0)
            {
                break;
            }

            var remaining = maxChars - sb.Length;
            if (remaining > 0)
            {
                sb.Append(buffer.AsSpan(0, Math.Min(read, remaining)));
            }
        }

        return sb.ToString();
    }

    private static async Task WaitForExitAndObserveAsync(Process process, Task stdoutTask, Task stderrTask)
    {
        try
        {
            await process.WaitForExitAsync(CancellationToken.None)
                .WaitAsync(TimeSpan.FromSeconds(2), CancellationToken.None)
                .ConfigureAwait(false);
        }
        catch
        {
            // Best-effort bounded wait after kill.
        }

        try
        {
            await Task.WhenAll(stdoutTask, stderrTask)
                .WaitAsync(TimeSpan.FromMilliseconds(500), CancellationToken.None)
                .ConfigureAwait(false);
        }
        catch
        {
            // Observe cancellation/IO errors without masking OperationCanceledException.
        }
    }

    private static void TryKill(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
        catch (InvalidOperationException)
        {
        }
        catch (Win32Exception)
        {
        }
    }
}
