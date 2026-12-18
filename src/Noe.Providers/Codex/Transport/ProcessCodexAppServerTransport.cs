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
    private const int MaxCapturedStderrChars = 32 * 1024;
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private readonly Process _process;
    private readonly TimeSpan _shutdownGracePeriod;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly Lock _stderrLock = new();
    private readonly StringBuilder _stderr = new();
    private readonly TaskCompletionSource<int> _exitTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Task _stderrDrainTask;
    private int _closed;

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
        while (!ct.IsCancellationRequested)
        {
            string? line;
            try
            {
                line = await _process.StandardOutput.ReadLineAsync(ct).ConfigureAwait(false);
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

    public async Task CloseAsync(CancellationToken ct = default)
    {
        if (Interlocked.Exchange(ref _closed, 1) != 0)
        {
            return;
        }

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

    public async ValueTask DisposeAsync()
    {
        await CloseAsync(CancellationToken.None).ConfigureAwait(false);
        _process.Exited -= OnProcessExited;
        _process.Dispose();
        _writeLock.Dispose();
    }

    private async Task DrainStderrAsync()
    {
        try
        {
            while (await _process.StandardError.ReadLineAsync().ConfigureAwait(false) is { } line)
            {
                lock (_stderrLock)
                {
                    var remaining = MaxCapturedStderrChars - _stderr.Length;
                    if (remaining <= 0)
                    {
                        continue;
                    }

                    if (_stderr.Length > 0 && remaining > 1)
                    {
                        _stderr.Append('\n');
                        remaining--;
                    }

                    if (line.Length <= remaining)
                    {
                        _stderr.Append(line);
                    }
                    else
                    {
                        _stderr.Append(line.AsSpan(0, remaining));
                    }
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

            if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
            {
                var sig = isKill ? 9 : 15;
                if (PosixKill(process.Id, sig) == 0)
                {
                    return;
                }
            }

            if (isKill)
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

            var stdoutTask = process.StandardOutput.ReadToEndAsync(ct);
            var stderrTask = process.StandardError.ReadToEndAsync(ct);

            try
            {
                await process.WaitForExitAsync(ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                TryKill(process);
                throw;
            }

            var stdout = await stdoutTask.ConfigureAwait(false);
            var stderr = await stderrTask.ConfigureAwait(false);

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
