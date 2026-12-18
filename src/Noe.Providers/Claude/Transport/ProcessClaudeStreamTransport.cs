using System.Buffers;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Text;

namespace Noe.Providers.Claude.Transport;

/// <summary>
/// OS-process <see cref="IClaudeStreamTransport"/>: launches the CLI through <see cref="ProcessStartInfo.ArgumentList"/>
/// (no shell) with a cleared, isolated environment, speaks LF-delimited UTF-8 JSONL over stdin/stdout with a per-line
/// ceiling, drains stderr into a bounded buffer, and tears down the whole process tree on close.
/// </summary>
public sealed class ProcessClaudeStreamTransport : IClaudeStreamTransport
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private readonly Process _process;
    private readonly ClaudeStreamLaunchSpec _spec;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly Lock _stderrLock = new();
    private readonly StringBuilder _stderr = new();
    private readonly TaskCompletionSource<int> _exit = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Task _stderrDrain;
    private int _closed;
    private int _disposed;

    private ProcessClaudeStreamTransport(Process process, ClaudeStreamLaunchSpec spec, TimeProvider timeProvider)
    {
        _process = process;
        _spec = spec;
        _timeProvider = timeProvider;
        _process.Exited += OnExited;
        _stderrDrain = DrainStderrAsync();
        if (_process.HasExited)
            OnExited(_process, EventArgs.Empty);
    }

    private Task ExitTask => _exit.Task;

    public bool IsClosed => Volatile.Read(ref _closed) != 0 || _exit.Task.IsCompleted;

    public int? ExitCode => _exit.Task.IsCompletedSuccessfully ? _exit.Task.Result : null;

    public string StderrDiagnostics
    {
        get
        {
            lock (_stderrLock)
                return _stderr.ToString();
        }
    }

    /// <summary>Builds a validated start info. The inherited environment is cleared before the isolated one is applied.</summary>
    public static ProcessStartInfo BuildStartInfo(ClaudeStreamLaunchSpec spec)
    {
        ArgumentNullException.ThrowIfNull(spec);
        var startInfo = new ProcessStartInfo
        {
            FileName = ClaudeArgumentGuard.RequireSafeBinary(spec.BinaryPath, nameof(spec.BinaryPath)),
            WorkingDirectory = string.IsNullOrWhiteSpace(spec.WorkingDirectory)
                ? Directory.GetCurrentDirectory()
                : ClaudeArgumentGuard.RequireSafePath(spec.WorkingDirectory, nameof(spec.WorkingDirectory)),
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = Utf8NoBom,
            StandardOutputEncoding = Utf8NoBom,
            StandardErrorEncoding = Utf8NoBom,
            CreateNoWindow = true,
        };
        foreach (var argument in spec.Arguments)
        {
            ArgumentNullException.ThrowIfNull(argument, nameof(spec.Arguments));
            if (argument.Contains('\0', StringComparison.Ordinal))
                throw new ArgumentException("Argument contains NUL.", nameof(spec));
            startInfo.ArgumentList.Add(argument);
        }
        startInfo.Environment.Clear();
        foreach (var (key, value) in spec.Environment)
            startInfo.Environment[key] = value;
        return startInfo;
    }

    /// <summary>Starts the process.</summary>
    public static ProcessClaudeStreamTransport Start(ClaudeStreamLaunchSpec spec, TimeProvider? timeProvider = null)
    {
        var process = new Process { StartInfo = BuildStartInfo(spec), EnableRaisingEvents = true };
        try
        {
            if (!process.Start())
                throw new InvalidOperationException("The Claude CLI process did not start.");
        }
        catch
        {
            process.Dispose();
            throw;
        }
        return new ProcessClaudeStreamTransport(process, spec, timeProvider ?? TimeProvider.System);
    }

    /// <summary>
    /// Writes one line. <paramref name="ct"/> is honored only while waiting for the write slot: once the write begins the
    /// whole line (and its LF) is written and flushed without the caller's token, so cancellation can never leave a
    /// partial frame on the CLI's stdin. An <see cref="OperationCanceledException"/> therefore means nothing was written.
    /// </summary>
    public async ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(jsonLine);
        if (jsonLine.AsSpan().IndexOfAny('\r', '\n') >= 0)
            throw new ArgumentException("A stream-json frame must be a single line.", nameof(jsonLine));
        ct.ThrowIfCancellationRequested();
        ObjectDisposedException.ThrowIf(IsClosed, this);
        await _writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(IsClosed, this);
            ct.ThrowIfCancellationRequested();
            var line = string.Concat(jsonLine, "\n").AsMemory();
            await _process.StandardInput.WriteAsync(line, CancellationToken.None).ConfigureAwait(false);
            await _process.StandardInput.FlushAsync(CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public async IAsyncEnumerable<ClaudeStreamLine> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
    {
        var splitter = new ClaudeLineSplitter(_spec.MaxLineBytes);
        var completed = new List<ClaudeStreamLine>();
        var buffer = ArrayPool<byte>.Shared.Rent(64 * 1024);
        try
        {
            var stream = _process.StandardOutput.BaseStream;
            while (true)
            {
                int read = await ReadChunkAsync(stream, buffer, ct).ConfigureAwait(false);
                if (read <= 0)
                {
                    splitter.Finish(completed);
                    foreach (var line in completed)
                        yield return line;
                    yield break;
                }
                completed.Clear();
                splitter.Push(buffer.AsSpan(0, read), completed);
                foreach (var line in completed)
                    yield return line;
                completed.Clear();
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

    public async Task<bool> WaitForExitAsync(TimeSpan timeout, CancellationToken ct)
    {
        if (_exit.Task.IsCompleted)
            return true;
        try
        {
            await _exit.Task.WaitAsync(timeout, _timeProvider, ct).ConfigureAwait(false);
            return true;
        }
        catch (TimeoutException)
        {
            return false;
        }
    }

    public async Task CloseAsync(CancellationToken ct = default)
    {
        if (Interlocked.Exchange(ref _closed, 1) != 0)
        {
            await ExitTask.WaitAsync(TimeSpan.FromSeconds(5), _timeProvider, CancellationToken.None)
                .ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            return;
        }

        // stream-json input mode exits on stdin EOF; this is the graceful path.
        TryCloseStandardInput(() => _process.StandardInput.Close());

        if (!_exit.Task.IsCompleted && _spec.ShutdownGracePeriod > TimeSpan.Zero)
        {
            await ExitTask.WaitAsync(_spec.ShutdownGracePeriod, _timeProvider, ct)
                .ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }

        if (!_exit.Task.IsCompleted)
        {
            KillTree();
            await ExitTask.WaitAsync(TimeSpan.FromSeconds(5), _timeProvider, CancellationToken.None)
                .ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }

        await _stderrDrain.WaitAsync(TimeSpan.FromMilliseconds(500), _timeProvider, CancellationToken.None)
            .ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;
        try
        {
            await CloseAsync(CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            _process.Exited -= OnExited;
            _process.Dispose();
            _writeLock.Dispose();
        }
    }

    /// <summary>
    /// Closes stdin on a best-effort basis, absorbing <see cref="InvalidOperationException"/> (raised on .NET when a
    /// write is blocked on a full pipe), <see cref="IOException"/>, and <see cref="ObjectDisposedException"/> so close
    /// always continues through the grace period and <see cref="KillTree"/>.
    /// </summary>
    internal static bool TryCloseStandardInput(Action close)
    {
        ArgumentNullException.ThrowIfNull(close);
        try
        {
            close();
            return true;
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException)
        {
            return false;
        }
    }

    private void KillTree() => TryKill(() =>
    {
        if (!_process.HasExited)
            _process.Kill(entireProcessTree: true);
    });

    /// <summary>
    /// Runs a process kill and absorbs every failure <see cref="Process.Kill(bool)"/> reports, including the
    /// <see cref="AggregateException"/> raised when some descendants could not be killed, so close and dispose always
    /// go on to cancel the read loop and release the process. Returns false when the kill reported a failure.
    /// </summary>
    internal static bool TryKill(Action kill)
    {
        ArgumentNullException.ThrowIfNull(kill);
        try
        {
            kill();
            return true;
        }
        catch (Exception ex) when (ex is InvalidOperationException or Win32Exception or AggregateException or NotSupportedException)
        {
            return false;
        }
    }

    private async Task DrainStderrAsync()
    {
        var chunk = new char[4096];
        try
        {
            var reader = _process.StandardError;
            int read;
            while ((read = await reader.ReadAsync(chunk.AsMemory(), CancellationToken.None).ConfigureAwait(false)) > 0)
            {
                lock (_stderrLock)
                {
                    int room = _spec.MaxStderrChars - _stderr.Length;
                    if (room > 0)
                        _stderr.Append(chunk, 0, Math.Min(room, read));
                }
            }
        }
        catch (IOException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
        catch (InvalidOperationException)
        {
        }
    }

    private void OnExited(object? sender, EventArgs e)
    {
        int code;
        try
        {
            code = _process.ExitCode;
        }
        catch (InvalidOperationException)
        {
            code = -1;
        }
        _exit.TrySetResult(code);
    }
}

/// <summary>Default factory that starts <see cref="ProcessClaudeStreamTransport"/> instances.</summary>
public sealed class ProcessClaudeStreamTransportFactory(TimeProvider? timeProvider = null) : IClaudeStreamTransportFactory
{
    private readonly TimeProvider _timeProvider = timeProvider ?? TimeProvider.System;

    public Task<IClaudeStreamTransport> StartAsync(ClaudeStreamLaunchSpec spec, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        IClaudeStreamTransport transport = ProcessClaudeStreamTransport.Start(spec, _timeProvider);
        return Task.FromResult(transport);
    }
}

/// <summary>Default runner for <c>claude --version</c>: bounded output, timeout, process-tree kill on timeout.</summary>
public sealed class ProcessClaudeCliVersionRunner : IClaudeCliVersionRunner
{
    private const int MaxOutputChars = 16 * 1024;

    public async Task<ClaudeVersionCommandResult> GetVersionAsync(
        string binaryPath,
        string workingDirectory,
        IReadOnlyDictionary<string, string> environment,
        TimeSpan timeout,
        CancellationToken ct)
    {
        var spec = new ClaudeStreamLaunchSpec(ClaudeStreamProcessRole.LiveSession, binaryPath, ["--version"],
            workingDirectory, environment, TimeSpan.Zero, 1024, MaxOutputChars);
        Process process;
        try
        {
            process = new Process { StartInfo = ProcessClaudeStreamTransport.BuildStartInfo(spec) };
            if (!process.Start())
            {
                process.Dispose();
                return new ClaudeVersionCommandResult(false, -1, string.Empty, "The Claude CLI process did not start.");
            }
        }
        catch (Win32Exception ex)
        {
            return new ClaudeVersionCommandResult(false, -1, string.Empty, ex.Message);
        }
        catch (FileNotFoundException ex)
        {
            return new ClaudeVersionCommandResult(false, -1, string.Empty, ex.Message);
        }

        using (process)
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
            linked.CancelAfter(timeout);
            try
            {
                process.StandardInput.Close();
                var stdout = ReadBoundedAsync(process.StandardOutput, linked.Token);
                var stderr = ReadBoundedAsync(process.StandardError, linked.Token);
                await process.WaitForExitAsync(linked.Token).ConfigureAwait(false);
                return new ClaudeVersionCommandResult(process.ExitCode == 0, process.ExitCode,
                    await stdout.ConfigureAwait(false), await stderr.ConfigureAwait(false));
            }
            catch (OperationCanceledException)
            {
                ProcessClaudeStreamTransport.TryKill(() => process.Kill(entireProcessTree: true));
                ct.ThrowIfCancellationRequested();
                return new ClaudeVersionCommandResult(false, -1, string.Empty, "claude --version timed out.");
            }
        }
    }

    private static async Task<string> ReadBoundedAsync(StreamReader reader, CancellationToken ct)
    {
        var sb = new StringBuilder();
        var chunk = new char[1024];
        int read;
        while ((read = await reader.ReadAsync(chunk.AsMemory(), ct).ConfigureAwait(false)) > 0)
        {
            int room = MaxOutputChars - sb.Length;
            if (room > 0)
                sb.Append(chunk, 0, Math.Min(room, read));
        }
        return sb.ToString();
    }
}
