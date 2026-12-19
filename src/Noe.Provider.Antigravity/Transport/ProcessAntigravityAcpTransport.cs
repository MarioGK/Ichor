using System.Buffers;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Provider.Antigravity.Protocol;

namespace Noe.Provider.Antigravity.Transport;

/// <summary>
/// OS-process <see cref="IAntigravityAcpTransport"/> for <c>agy acp</c>: <see cref="ProcessStartInfo.ArgumentList"/>
/// (no shell), an environment rebuilt from scratch (ambient variables cleared), per-instance state directories created
/// with owner-only permissions, UTF-8 NDJSON over stdin/stdout with a bounded line reader, bounded stderr capture, and
/// <c>SIGTERM</c> → <c>SIGKILL</c> shutdown of <c>agy</c> and every descendant (language server, MCP servers).
/// </summary>
public sealed class ProcessAntigravityAcpTransport : IAntigravityAcpTransport
{
    private const int MaxCapturedStderrChars = 32 * 1024;
    private const int MaxTrackedDescendants = 4096;
    private static readonly TimeSpan DescendantSnapshotInitialDelay = TimeSpan.FromMilliseconds(50);
    private static readonly TimeSpan DescendantSnapshotInterval = TimeSpan.FromMilliseconds(500);
    private static readonly TimeSpan DescendantSnapshotMinGap = TimeSpan.FromMilliseconds(250);
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private readonly Process _process;
    private readonly TimeSpan _shutdownGracePeriod;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly Lock _stderrLock = new();
    private readonly Lock _lifecycleLock = new();
    private readonly Lock _descendantsLock = new();
    private readonly HashSet<ProcessIdentity> _knownDescendants = [];
    private readonly StringBuilder _stderr = new();
    private readonly TaskCompletionSource<int> _exitTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Task _stderrDrainTask;
    private readonly BoundedLineReader _stdout;
    private FrameWriter? _writeBuffer;
    private readonly ITimer? _descendantTimer;
    private int _closed;
    private int _snapshotInFlight;
    private int _hasSnapshotted;
    private long _lastSnapshotTimestamp;
    private Task? _closeTask;
    private Task? _disposeTask;

    private ProcessAntigravityAcpTransport(Process process, TimeSpan shutdownGracePeriod, TimeProvider timeProvider)
    {
        _process = process;
        _shutdownGracePeriod = shutdownGracePeriod;
        _timeProvider = timeProvider;
        _stdout = new BoundedLineReader(process.StandardOutput.BaseStream, AntigravityAcpConnection.MaxLineChars);
        _process.Exited += OnProcessExited;
        _stderrDrainTask = DrainStderrAsync();
        if (_process.HasExited)
        {
            OnProcessExited(_process, EventArgs.Empty);
        }
        else if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
        {
            _descendantTimer = _timeProvider.CreateTimer(
                static state => ((ProcessAntigravityAcpTransport)state!).TryRecordDescendants(force: true),
                this,
                DescendantSnapshotInitialDelay,
                DescendantSnapshotInterval);
        }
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
        if (jsonLine.AsSpan().IndexOfAny('\r', '\n') >= 0)
            throw new ArgumentException("ACP frame must be a single line.", nameof(jsonLine));
        await SendCoreAsync(jsonLine, null, ct).ConfigureAwait(false);
    }

    internal ValueTask SendFrameAsync(JsonObject frame, CancellationToken ct) => SendCoreAsync(null, frame, ct);

    private sealed class FrameWriter
    {
        public readonly ArrayBufferWriter<byte> Buffer = new(1024);
        public readonly Utf8JsonWriter Writer;

        public FrameWriter() => Writer = new Utf8JsonWriter(Buffer);
    }

    private async ValueTask SendCoreAsync(string? jsonLine, JsonObject? frame, CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _closed) != 0, this);

        // Snapshot mutable JSON before waiting for the write slot. The buffer stays leased through flush.
        var lease = Interlocked.Exchange(ref _writeBuffer, null) ?? new FrameWriter();
        var buffer = lease.Buffer;
        try
        {
            if (frame is not null)
            {
                frame.WriteTo(lease.Writer);
                lease.Writer.Flush();
                if (buffer.WrittenSpan.IndexOfAny((byte)'\r', (byte)'\n') >= 0)
                    throw new ArgumentException("ACP frame must be a single line.", nameof(jsonLine));
            }
            else
            {
                int count = Utf8NoBom.GetByteCount(jsonLine!);
                buffer.Advance(Utf8NoBom.GetBytes(jsonLine.AsSpan(), buffer.GetSpan(count + 1)));
            }
            buffer.GetSpan(1)[0] = (byte)'\n';
            buffer.Advance(1);

            await _writeLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                ObjectDisposedException.ThrowIf(Volatile.Read(ref _closed) != 0, this);
                TryRecordDescendants(force: false);
                var stdin = _process.StandardInput.BaseStream;
                await stdin.WriteAsync(buffer.WrittenMemory, ct).ConfigureAwait(false);
                await stdin.FlushAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                try
                {
                    _writeLock.Release();
                }
                catch (ObjectDisposedException)
                {
                }
            }
        }
        finally
        {
            if (buffer.Capacity <= 64 * 1024)
            {
                buffer.Clear();
                lease.Writer.Reset(buffer);
                Interlocked.CompareExchange(ref _writeBuffer, lease, null);
            }
        }
    }

    /// <summary>
    /// Reads LF/CRLF-delimited lines. A line longer than <see cref="AntigravityAcpConnection.MaxLineChars"/> fails with
    /// <see cref="AntigravityProtocolException"/> as soon as the bound is crossed: nothing past the bound is buffered.
    /// </summary>
    public async IAsyncEnumerable<string> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
    {
        await foreach (var line in ReadUtf8LinesAsync(ct).ConfigureAwait(false))
            yield return Utf8NoBom.GetString(line.Span);
    }

    // The memory is borrowed until the next MoveNextAsync. Dispatch clones only escaping JSON elements.
    internal async IAsyncEnumerable<ReadOnlyMemory<byte>> ReadUtf8LinesAsync([EnumeratorCancellation] CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            ReadOnlyMemory<byte>? line;
            try
            {
                line = await _stdout.ReadLineAsync(ct).ConfigureAwait(false);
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
            TryRecordDescendants(force: false);
            if (!line.Value.IsEmpty)
                yield return line.Value;
        }
    }

    /// <summary>
    /// Closes stdin, sends <c>SIGTERM</c>, waits the grace period, then kills the whole tree. Descendants are
    /// snapshotted before shutdown starts so the language server and MCP children are killed even when <c>agy</c>
    /// itself exits gracefully and they are reparented. Every caller awaits the same shutdown.
    /// </summary>
    public Task CloseAsync(CancellationToken ct = default)
    {
        Task closeTask;
        lock (_lifecycleLock)
            closeTask = _closeTask ??= CloseCoreAsync(ct);
        return closeTask;
    }

    public ValueTask DisposeAsync()
    {
        Task disposeTask;
        lock (_lifecycleLock)
            disposeTask = _disposeTask ??= DisposeCoreAsync();
        return new ValueTask(disposeTask);
    }

    private async Task CloseCoreAsync(CancellationToken ct)
    {
        Interlocked.Exchange(ref _closed, 1);
        StopDescendantTimer();

        // Snapshot before closing stdin: agy may exit on EOF and orphan its children immediately.
        // Merge with snapshots captured while agy was alive so orphans are still killed if agy already crashed.
        var descendants = CollectDescendantsForShutdown();

        try
        {
            try
            {
                _process.StandardInput.Close();
            }
            catch (Exception)
            {
                // E.g. InvalidOperationException if a blocked >64 KiB write still holds StandardInput.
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
                        // Escalate to SIGKILL below so no child leaks.
                    }
                }
            }
        }
        finally
        {
            try
            {
                if (!_exitTcs.Task.IsCompleted)
                {
                    TrySendSignal(_process, isKill: true);
                    try
                    {
                        await _exitTcs.Task.WaitAsync(TimeSpan.FromSeconds(5), _timeProvider, CancellationToken.None).ConfigureAwait(false);
                    }
                    catch (TimeoutException)
                    {
                        // Best-effort wait after SIGKILL.
                    }
                }
            }
            finally
            {
                // agy is gone (or was killed with its live tree); anything it started that is still running is an orphan.
                ProcessTree.KillSurvivors(descendants);
            }
        }

        try
        {
            await _stderrDrainTask.WaitAsync(TimeSpan.FromMilliseconds(500), CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception)
        {
        }
    }

    private async Task DisposeCoreAsync()
    {
        try
        {
            await CloseAsync(CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            try
            {
                _descendantTimer?.Dispose();
            }
            catch (Exception)
            {
            }

            try
            {
                _process.Exited -= OnProcessExited;
            }
            catch (Exception)
            {
            }

            try
            {
                _process.Dispose();
            }
            catch (Exception)
            {
            }

            try
            {
                _writeLock.Dispose();
            }
            catch (Exception)
            {
            }
        }
    }

    private void StopDescendantTimer()
    {
        try
        {
            _descendantTimer?.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        }
        catch (ObjectDisposedException)
        {
        }
    }

    private void TryRecordDescendants(bool force)
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;
        if (Volatile.Read(ref _closed) != 0 || _exitTcs.Task.IsCompleted)
            return;

        var now = _timeProvider.GetTimestamp();
        if (!force && Volatile.Read(ref _hasSnapshotted) != 0)
        {
            var last = Interlocked.Read(ref _lastSnapshotTimestamp);
            if (_timeProvider.GetElapsedTime(last, now) < DescendantSnapshotMinGap)
                return;
        }

        if (Interlocked.CompareExchange(ref _snapshotInFlight, 1, 0) != 0)
            return;

        try
        {
            if (Volatile.Read(ref _closed) != 0 || _exitTcs.Task.IsCompleted)
                return;

            var captured = ProcessTree.CaptureDescendants(_process);
            Interlocked.Exchange(ref _lastSnapshotTimestamp, _timeProvider.GetTimestamp());
            Volatile.Write(ref _hasSnapshotted, 1);

            if (captured.Count == 0)
                return;

            lock (_descendantsLock)
            {
                if (_knownDescendants.Count + captured.Count > MaxTrackedDescendants)
                    _knownDescendants.RemoveWhere(static id => !ProcessTree.IsSameProcessAlive(id));

                foreach (var identity in captured)
                {
                    if (_knownDescendants.Count >= MaxTrackedDescendants)
                        break;
                    _knownDescendants.Add(identity);
                }
            }
        }
        catch (Exception)
        {
        }
        finally
        {
            Volatile.Write(ref _snapshotInFlight, 0);
        }
    }

    private IReadOnlyList<ProcessIdentity> CollectDescendantsForShutdown()
    {
        var live = _exitTcs.Task.IsCompleted ? [] : ProcessTree.CaptureDescendants(_process);
        lock (_descendantsLock)
        {
            if (_knownDescendants.Count == 0)
                return live;

            var merged = new HashSet<ProcessIdentity>(_knownDescendants);
            foreach (var identity in live)
            {
                if (merged.Count >= MaxTrackedDescendants)
                    break;
                merged.Add(identity);
            }

            return [.. merged];
        }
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

    /// <summary>Captures stderr in fixed-size chunks up to the bound; the remainder is read and dropped.</summary>
    private async Task DrainStderrAsync()
    {
        var buffer = new char[4096];
        try
        {
            while (true)
            {
                var read = await _process.StandardError.ReadAsync(buffer.AsMemory(), CancellationToken.None).ConfigureAwait(false);
                if (read == 0)
                    break;

                lock (_stderrLock)
                {
                    var remaining = MaxCapturedStderrChars - _stderr.Length;
                    if (remaining > 0)
                        _stderr.Append(buffer.AsSpan(0, Math.Min(read, remaining)));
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

        StopDescendantTimer();
        _exitTcs.TrySetResult(exitCode);
    }

    private static void TrySendSignal(Process process, bool isKill)
    {
        try
        {
            if (process.HasExited)
                return;
            if (isKill)
            {
                process.Kill(entireProcessTree: true);
                return;
            }

            if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
                _ = PosixKill(process.Id, 15);
        }
        catch (Exception)
        {
        }
    }

    [DllImport("libc", EntryPoint = "kill", SetLastError = true)]
    private static extern int PosixKill(int pid, int sig);

    /// <summary>Borrow complete lines from the pipe buffer. Only split frames need separate storage.</summary>
    private sealed class BoundedLineReader(Stream reader, int maxLineChars)
    {
        private readonly byte[] _buffer = new byte[64 * 1024];
        private readonly ArrayBufferWriter<byte> _partial = new();
        private int _pos;
        private int _length;
        private bool _first = true;

        public async ValueTask<ReadOnlyMemory<byte>?> ReadLineAsync(CancellationToken ct)
        {
            _partial.ResetWrittenCount();
            Decoder? counter = null;
            int chars = 0;
            while (true)
            {
                if (_pos == _length)
                {
                    _pos = _length = 0;
                    _length = await reader.ReadAsync(_buffer.AsMemory(), ct).ConfigureAwait(false);
                    if (_length == 0)
                    {
                        if (_partial.WrittenCount == 0)
                            return null;
                        if (counter is not null)
                            CountChars(counter, [], true, ref chars);
                        return Take(_partial.WrittenMemory);
                    }
                }

                var available = _buffer.AsMemory(_pos, _length - _pos);
                int end = available.Span.IndexOfAny((byte)'\r', (byte)'\n');
                var segment = end < 0 ? available : available[..end];
                _pos += segment.Length + (end < 0 ? 0 : 1);

                // UTF-8 byte length bounds the UTF-16 length from above. Only very long lines
                // need exact incremental counting, including a scalar split between pipe reads.
                if (_partial.WrittenCount + segment.Length > maxLineChars)
                {
                    if (counter is null)
                    {
                        counter = Utf8NoBom.GetDecoder();
                        var prefix = _partial.WrittenSpan;
                        if (_first && prefix.StartsWith(Encoding.UTF8.Preamble))
                            prefix = prefix[Encoding.UTF8.Preamble.Length..];
                        CountChars(counter, prefix, false, ref chars);
                    }
                    CountChars(counter, segment.Span, end >= 0, ref chars);
                }

                if (end >= 0 && _partial.WrittenCount == 0)
                    return Take(segment);
                _partial.Write(segment.Span);
                if (end >= 0)
                    return Take(_partial.WrittenMemory);
            }
        }

        private ReadOnlyMemory<byte> Take(ReadOnlyMemory<byte> line)
        {
            if (_first)
            {
                _first = false;
                if (line.Span.StartsWith(Encoding.UTF8.Preamble))
                    return line[Encoding.UTF8.Preamble.Length..];
            }
            return line;
        }

        private void CountChars(Decoder decoder, ReadOnlySpan<byte> input, bool flush, ref int chars)
        {
            Span<char> scratch = stackalloc char[1024];
            bool completed;
            do
            {
                decoder.Convert(input, scratch, flush, out int used, out int count, out completed);
                chars += count;
                if (chars > maxLineChars)
                    throw new AntigravityProtocolException($"ACP line exceeds {maxLineChars} characters.");
                input = input[used..];
            } while (!completed);
        }
    }

    /// <summary>
    /// Descendant snapshot and orphan cleanup. <c>agy</c> is not a process-group leader (no shell wrapper), so a signal
    /// to it never reaches its children, and once it exits they are reparented where <see cref="Process.Kill(bool)"/>
    /// cannot find them. Each descendant is recorded with its start time so a recycled pid is never signalled.
    /// </summary>
    private static class ProcessTree
    {
        private const int MaxProcesses = 4096;

        public static IReadOnlyList<ProcessIdentity> CaptureDescendants(Process root)
        {
            int rootPid;
            try
            {
                if (root.HasExited)
                    return [];
                rootPid = root.Id;
            }
            catch (Exception ex) when (ex is InvalidOperationException or ObjectDisposedException)
            {
                return [];
            }

            try
            {
                if (OperatingSystem.IsLinux())
                    return CaptureLinux(rootPid);
                if (OperatingSystem.IsMacOS())
                    return CaptureMac(rootPid);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or DllNotFoundException or EntryPointNotFoundException)
            {
            }

            return [];
        }

        public static void KillSurvivors(IReadOnlyList<ProcessIdentity> descendants)
        {
            foreach (var descendant in descendants)
            {
                if (!IsSameProcessAlive(descendant))
                    continue;
                try
                {
                    using var process = Process.GetProcessById(descendant.Pid);
                    process.Kill(entireProcessTree: true);
                }
                catch (Exception)
                {
                    // Exited, became unreachable, or partially failed (e.g. AggregateException) between check and kill.
                }
            }
        }

        private static List<ProcessIdentity> CaptureLinux(int rootPid)
        {
            var children = new Dictionary<int, List<ProcessIdentity>>();
            foreach (var directory in Directory.EnumerateDirectories("/proc"))
            {
                if (!int.TryParse(Path.GetFileName(directory), NumberStyles.None, CultureInfo.InvariantCulture, out var pid))
                    continue;
                if (!TryReadLinuxStat(pid, out var parent, out var startTime, out var zombie) || zombie)
                    continue;
                if (!children.TryGetValue(parent, out var list))
                    children[parent] = list = [];
                list.Add(new ProcessIdentity(pid, startTime));
            }

            var result = new List<ProcessIdentity>();
            var seen = new HashSet<int> { rootPid };
            var queue = new Queue<int>();
            queue.Enqueue(rootPid);
            while (queue.Count > 0 && result.Count < MaxProcesses)
            {
                if (!children.TryGetValue(queue.Dequeue(), out var direct))
                    continue;
                foreach (var child in direct)
                {
                    if (!seen.Add(child.Pid))
                        continue;
                    result.Add(child);
                    queue.Enqueue(child.Pid);
                }
            }

            return result;
        }

        private static List<ProcessIdentity> CaptureMac(int rootPid)
        {
            var result = new List<ProcessIdentity>();
            var seen = new HashSet<int> { rootPid };
            var queue = new Queue<int>();
            queue.Enqueue(rootPid);
            var buffer = new int[1024];
            while (queue.Count > 0 && result.Count < MaxProcesses)
            {
                Array.Clear(buffer);
                if (ProcListChildPids(queue.Dequeue(), buffer, buffer.Length * sizeof(int)) <= 0)
                    continue;
                // The return value is a byte count on some releases and a pid count on others: read every non-zero slot.
                foreach (var pid in buffer)
                {
                    if (pid <= 0 || !seen.Add(pid) || !TryGetStartTicks(pid, out var start))
                        continue;
                    result.Add(new ProcessIdentity(pid, start));
                    queue.Enqueue(pid);
                }
            }

            return result;
        }

        public static bool IsSameProcessAlive(ProcessIdentity identity)
        {
            if (OperatingSystem.IsLinux())
                return TryReadLinuxStat(identity.Pid, out _, out var start, out var zombie) && !zombie && start == identity.StartTime;
            return TryGetStartTicks(identity.Pid, out var ticks) && ticks == identity.StartTime;
        }

        /// <summary>Parses <c>/proc/[pid]/stat</c>: field 3 state, field 4 ppid, field 22 start time (clock ticks since boot).</summary>
        private static bool TryReadLinuxStat(int pid, out int parent, out long startTime, out bool zombie)
        {
            parent = 0;
            startTime = 0;
            zombie = false;
            string text;
            try
            {
                text = File.ReadAllText($"/proc/{pid.ToString(CultureInfo.InvariantCulture)}/stat");
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                return false;
            }

            // comm (field 2) is parenthesised and may itself contain spaces or ')'.
            var close = text.LastIndexOf(')');
            if (close < 0 || close + 2 >= text.Length)
                return false;
            var fields = text[(close + 2)..].Split(' ');
            if (fields.Length < 20)
                return false;
            zombie = fields[0] is "Z" or "X";
            return int.TryParse(fields[1], NumberStyles.None, CultureInfo.InvariantCulture, out parent)
                && long.TryParse(fields[19], NumberStyles.None, CultureInfo.InvariantCulture, out startTime);
        }

        private static bool TryGetStartTicks(int pid, out long ticks)
        {
            try
            {
                using var process = Process.GetProcessById(pid);
                ticks = process.StartTime.ToUniversalTime().Ticks;
                return !process.HasExited;
            }
            catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or Win32Exception or NotSupportedException)
            {
                ticks = 0;
                return false;
            }
        }

        [DllImport("libproc", EntryPoint = "proc_listchildpids")]
        private static extern int ProcListChildPids(int ppid, [Out] int[] buffer, int bufferSize);
    }

    private readonly record struct ProcessIdentity(int Pid, long StartTime);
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
