using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;

namespace Noe.Provider.Antigravity.Transport;

/// <summary>
/// OS-process <see cref="IAntigravityAcpTransport"/> for <c>agy acp</c>: <see cref="ProcessStartInfo.ArgumentList"/>
/// (no shell), an environment rebuilt from scratch (ambient variables cleared), per-instance state directories created
/// with owner-only permissions, UTF-8 NDJSON over stdin/stdout, bounded stderr capture, and
/// <c>SIGTERM</c> → <c>SIGKILL</c> shutdown.
/// </summary>
public sealed class ProcessAntigravityAcpTransport : IAntigravityAcpTransport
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

    private ProcessAntigravityAcpTransport(Process process, TimeSpan shutdownGracePeriod, TimeProvider timeProvider)
    {
        _process = process;
        _shutdownGracePeriod = shutdownGracePeriod;
        _timeProvider = timeProvider;
        _process.Exited += OnProcessExited;
        _stderrDrainTask = DrainStderrAsync();
        if (_process.HasExited)
            OnProcessExited(_process, EventArgs.Empty);
    }

    public bool IsClosed => Volatile.Read(ref _closed) != 0 || _exitTcs.Task.IsCompleted;

    public string StderrDiagnostics
    {
        get
        {
            lock (_stderrLock)
                return _stderr.ToString();
        }
    }

    /// <summary>Builds a validated <see cref="ProcessStartInfo"/> with a cleared environment. Spawns nothing.</summary>
    public static ProcessStartInfo BuildStartInfo(AntigravityAcpLaunchSpec spec)
    {
        ArgumentNullException.ThrowIfNull(spec);
        var startInfo = new ProcessStartInfo
        {
            FileName = AntigravityArgumentGuard.RequireSafePath(spec.BinaryPath, nameof(spec.BinaryPath)),
            WorkingDirectory = AntigravityArgumentGuard.RequireSafePath(spec.WorkingDirectory, nameof(spec.WorkingDirectory)),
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
            startInfo.ArgumentList.Add(AntigravityArgumentGuard.RequireSafeToken(arg, nameof(spec.Arguments)));

        // Never inherit the host environment: it may carry OAuth tokens, API keys and the host's agy profile paths.
        startInfo.Environment.Clear();
        foreach (var (key, value) in spec.Environment)
            startInfo.Environment[key] = value;

        return startInfo;
    }

    /// <summary>Creates the isolated state directories (mode 0700 on Unix) and starts <c>agy acp</c>.</summary>
    public static ProcessAntigravityAcpTransport Start(AntigravityAcpLaunchSpec spec, TimeProvider? timeProvider = null)
    {
        var startInfo = BuildStartInfo(spec);
        foreach (var directory in spec.StateDirectories)
            EnsurePrivateDirectory(directory);
        EnsurePrivateDirectory(spec.WorkingDirectory);

        var process = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
        if (!process.Start())
        {
            process.Dispose();
            throw new InvalidOperationException($"Failed to launch Antigravity ACP process '{spec.BinaryPath}'.");
        }

        return new ProcessAntigravityAcpTransport(process, spec.ShutdownGracePeriod, timeProvider ?? TimeProvider.System);
    }

    public async ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(jsonLine);
        if (jsonLine.IndexOfAny(['\r', '\n']) >= 0)
            throw new ArgumentException("ACP frame must be a single line.", nameof(jsonLine));
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _closed) != 0, this);

        await _writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(Volatile.Read(ref _closed) != 0, this);
            await _process.StandardInput.WriteAsync(string.Concat(jsonLine, "\n").AsMemory(), ct).ConfigureAwait(false);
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
                yield break;
            if (line.Length == 0)
                continue;
            yield return line;
        }
    }

    public async Task CloseAsync(CancellationToken ct = default)
    {
        if (Interlocked.Exchange(ref _closed, 1) != 0)
            return;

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
                }
                catch (OperationCanceledException)
                {
                }
            }
        }

        if (!_exitTcs.Task.IsCompleted)
        {
            TrySendSignal(_process, isKill: true);
            try
            {
                await _exitTcs.Task.WaitAsync(TimeSpan.FromSeconds(5), _timeProvider, CancellationToken.None).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
            }
        }

        try
        {
            await _stderrDrainTask.WaitAsync(TimeSpan.FromMilliseconds(500), CancellationToken.None).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
        }
    }

    public async ValueTask DisposeAsync()
    {
        await CloseAsync(CancellationToken.None).ConfigureAwait(false);
        _process.Exited -= OnProcessExited;
        _process.Dispose();
        _writeLock.Dispose();
    }

    private static void EnsurePrivateDirectory(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(path);
            return;
        }

        Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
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
                    if (remaining <= 1)
                        continue;
                    if (_stderr.Length > 0)
                    {
                        _stderr.Append('\n');
                        remaining--;
                    }

                    _stderr.Append(line.AsSpan(0, Math.Min(line.Length, remaining)));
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
                return;
            if ((OperatingSystem.IsLinux() || OperatingSystem.IsMacOS()) && PosixKill(process.Id, isKill ? 9 : 15) == 0)
                return;
            if (isKill)
                process.Kill(entireProcessTree: true);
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

/// <summary>Default OS-process factory for <see cref="ProcessAntigravityAcpTransport"/>.</summary>
public sealed class ProcessAntigravityAcpTransportFactory(TimeProvider? timeProvider = null) : IAntigravityAcpTransportFactory
{
    private readonly TimeProvider _timeProvider = timeProvider ?? TimeProvider.System;

    public Task<IAntigravityAcpTransport> StartAsync(AntigravityAcpLaunchSpec spec, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        IAntigravityAcpTransport transport = ProcessAntigravityAcpTransport.Start(spec, _timeProvider);
        return Task.FromResult(transport);
    }
}
