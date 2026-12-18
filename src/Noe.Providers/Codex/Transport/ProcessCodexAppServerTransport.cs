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

        if (jsonLine.IndexOfAny(['\r', '\n']) >= 0)
        {
            throw new ArgumentException("JSON-RPC frame must be single-line without embedded CR/LF.", nameof(jsonLine));
        }

        ObjectDisposedException.ThrowIf(Volatile.Read(ref _closed) != 0, this);

        await _writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(Volatile.Read(ref _closed) != 0, this);

            var payload = string.Concat(jsonLine, "\n");
            await _process.StandardInput.WriteAsync(payload.AsMemory(), ct).ConfigureAwait(false);
            await _process.StandardInput.FlushAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public async IAsyncEnumerable<string> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
    {
        var buffer = new char[8192];
        var pos = 0;
        var length = 0;
        var skipNextLf = false;
        var eof = false;

        while (!ct.IsCancellationRequested)
        {
            string? line;
            try
            {
                (line, pos, length, skipNextLf, eof) = await ReadBoundedLineAsync(
                    _process.StandardOutput,
                    MaxJsonLineChars,
                    buffer,
                    pos,
                    length,
                    skipNextLf,
                    eof,
                    ct).ConfigureAwait(false);
            }
            catch (IOException)
            {
                yield break;
            }
            catch (ObjectDisposedException)
            {
                yield break;
            }

            if (line is null)
            {
                yield break;
            }

            if (line.Length == 0)
            {
                continue;
            }

            yield return line;
        }
    }

    internal static async ValueTask<(string? Line, int Pos, int Length, bool SkipNextLf, bool Eof)> ReadBoundedLineAsync(
        TextReader reader,
        int maxLineChars,
        char[] buffer,
        int pos,
        int length,
        bool skipNextLf,
        bool eof,
        CancellationToken ct)
    {
        StringBuilder? sb = null;
        while (true)
        {
            if (pos >= length)
            {
                if (eof)
                {
                    return (sb is { Length: > 0 } ? sb.ToString() : null, pos, length, skipNextLf, eof);
                }

                pos = 0;
                length = await reader.ReadAsync(buffer.AsMemory(), ct).ConfigureAwait(false);
                if (length == 0)
                {
                    eof = true;
                    return (sb is { Length: > 0 } ? sb.ToString() : null, pos, length, skipNextLf, eof);
                }
            }

            if (skipNextLf)
            {
                skipNextLf = false;
                if (buffer[pos] == '\n')
                {
                    pos++;
                    continue;
                }
            }

            var span = buffer.AsSpan(pos, length - pos);
            var newlineIdx = span.IndexOfAny('\r', '\n');
            if (newlineIdx >= 0)
            {
                var segment = span[..newlineIdx];
                var ch = span[newlineIdx];
                pos += newlineIdx + 1;
                if (ch == '\r')
                {
                    if (pos < length)
                    {
                        if (buffer[pos] == '\n')
                        {
                            pos++;
                        }
                    }
                    else
                    {
                        skipNextLf = true;
                    }
                }

                if (sb is null)
                {
                    if (segment.Length > maxLineChars)
                    {
                        throw new InvalidDataException($"Codex JSONL line exceeded maximum allowed length of {maxLineChars} characters.");
                    }

                    return (segment.ToString(), pos, length, skipNextLf, eof);
                }

                if ((long)sb.Length + segment.Length > maxLineChars)
                {
                    throw new InvalidDataException($"Codex JSONL line exceeded maximum allowed length of {maxLineChars} characters.");
                }

                sb.Append(segment);
                return (sb.ToString(), pos, length, skipNextLf, eof);
            }

            sb ??= new StringBuilder(Math.Min(span.Length, maxLineChars));
            if ((long)sb.Length + span.Length > maxLineChars)
            {
                throw new InvalidDataException($"Codex JSONL line exceeded maximum allowed length of {maxLineChars} characters.");
            }

            sb.Append(span);
            pos = length;
        }
    }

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
