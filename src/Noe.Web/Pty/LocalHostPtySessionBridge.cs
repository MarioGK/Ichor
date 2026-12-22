using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.Versioning;
using System.Threading.Channels;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;

namespace Noe.Web.Pty;

internal sealed class LocalPtyAccessAuthorizer(DefaultPtyAccessAuthorizer standard, SqliteLiveWorkspaceStore store) : IPtyAccessAuthorizer
{
    public async ValueTask<PtyAccessDecision> AuthorizeAsync(PtyAccessRequest request, CancellationToken ct = default)
    {
        var result = await standard.AuthorizeAsync(request, ct);
        if (!result.Allowed) return result;
        using var db = store.OpenRead();
        if (request.HttpContext.IsNoeAnonymousDemo() || request.SandboxId != "local" || db.Thread(request.PtyId, result.WorkspaceId) is null)
            return PtyAccessDecision.Deny(403, "Local terminal unavailable.");
        // A local process runs as the service user. Neither role claims nor sandbox leases grant host access.
        var actor = request.HttpContext.GetNoePrincipal();
        bool writable = actor is { IsInstanceAdmin: true, WorkspaceRole: WorkspaceRole.Owner, SessionId: not null } &&
            actor.UserId == result.UserId && actor.WorkspaceId == result.WorkspaceId;
        return result with { ReadOnly = result.ReadOnly || !writable };
    }
}

public sealed class LocalHostPtySessionBridge(SqliteLiveWorkspaceStore store) : IPtySessionBridge
{
    private readonly SemaphoreSlim _slots = new(16, 16);
    internal static string Shell => File.Exists("/bin/bash") ? "/bin/bash" : "/bin/sh";
    private const string SafePath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/run/current-system/sw/bin";

    public ValueTask<IPtySession> AttachAsync(PtyAttachRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();
        PtyTerminalLimits.ThrowIfInvalid(request.InitialCols, request.InitialRows);
        using var db = store.OpenRead();
        if (request.SandboxId != "local" || !PtyIdentifierValidator.IsValidPtyId(request.PtyId) ||
            db.Thread(request.PtyId, request.WorkspaceId) is not { } thread)
            throw new UnauthorizedAccessException();

        string directory = thread.Repo ?? store.DataDirectory;
        if (!Directory.Exists(directory) || !File.Exists(Shell) || !_slots.Wait(0))
            throw new PtySessionUnavailableException("Local terminal unavailable.");

        try
        {
            var env = BuildEnvironment(store.DataDirectory);
            if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
            {
                try
                {
                    var pty = UnixPtyProcess.Launch(Shell, ["-i"], directory, env, request.InitialCols, request.InitialRows);
                    return ValueTask.FromResult<IPtySession>(new NativePtySession(pty, request.ReadOnly, _slots, ct));
                }
                catch (Exception ex) when (!ct.IsCancellationRequested &&
                    ex is PtySessionUnavailableException or PlatformNotSupportedException or IOException)
                {
                    // Fall back to pipes only when the host container has no usable /dev/ptmx or /dev/pts.
                }
            }

            return ValueTask.FromResult<IPtySession>(StartPipeFallback(directory, env, request.ReadOnly, ct));
        }
        catch
        {
            _slots.Release();
            throw;
        }
    }

    private static Dictionary<string, string> BuildEnvironment(string homeDirectory) => new(StringComparer.Ordinal)
    {
        ["PATH"] = SafePath,
        ["TERM"] = "xterm-256color",
        ["COLORTERM"] = "truecolor",
        ["LANG"] = "C.UTF-8",
        ["HOME"] = homeDirectory,
        ["SHELL"] = Shell,
        ["HISTFILE"] = "/dev/null",
    };

    private IPtySession StartPipeFallback(string directory, Dictionary<string, string> env, bool readOnly, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var info = new ProcessStartInfo(Shell)
        {
            UseShellExecute = false,
            WorkingDirectory = directory,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        info.Environment.Clear();
        foreach (var (key, value) in env)
            info.Environment[key] = value;
        info.ArgumentList.Add("-i");

        Process process = Process.Start(info) ?? throw new PtySessionUnavailableException("Shell startup failed.");
        return new PipeFallbackSession(process, readOnly, _slots, ct);
    }

    private static void Stop(Process process)
    {
        try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        catch (InvalidOperationException) { }
    }

    /// <summary>Normalizes bare LF to CRLF when running without a PTY line discipline so output never staircases.</summary>
    internal static byte[] NormalizeLineEndings(ReadOnlySpan<byte> input, ref bool previousWasCr)
    {
        int bareLineFeeds = 0;
        bool prevCr = previousWasCr;
        for (int i = 0; i < input.Length; i++)
        {
            byte b = input[i];
            if (b == (byte)'\n' && !prevCr)
                bareLineFeeds++;
            prevCr = b == (byte)'\r';
        }

        if (bareLineFeeds == 0)
        {
            previousWasCr = prevCr;
            return input.ToArray();
        }

        byte[] normalized = new byte[input.Length + bareLineFeeds];
        int dst = 0;
        prevCr = previousWasCr;
        for (int i = 0; i < input.Length; i++)
        {
            byte b = input[i];
            if (b == (byte)'\n' && !prevCr)
                normalized[dst++] = (byte)'\r';
            normalized[dst++] = b;
            prevCr = b == (byte)'\r';
        }

        previousWasCr = prevCr;
        return normalized;
    }

    [UnsupportedOSPlatform("windows")]
    private sealed class NativePtySession : IPtySession
    {
        private static readonly TimeSpan Idle = TimeSpan.FromMinutes(15);
        private readonly UnixPtyProcess _pty;
        private readonly bool _readOnly;
        private readonly SemaphoreSlim _slots;
        private readonly CancellationTokenSource _lifetime;
        private readonly CancellationTokenRegistration _shutdown;
        private readonly Channel<ReadOnlyMemory<byte>> _output = Channel.CreateBounded<ReadOnlyMemory<byte>>(
            new BoundedChannelOptions(128) { SingleReader = true, SingleWriter = true });
        private readonly Task _pump;
        private int _closed;

        internal NativePtySession(UnixPtyProcess pty, bool readOnly, SemaphoreSlim slots, CancellationToken ct)
        {
            _pty = pty;
            _readOnly = readOnly;
            _slots = slots;
            _lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct);
            _shutdown = _lifetime.Token.Register(pty.Dispose);
            _lifetime.CancelAfter(Idle);
            _pump = Task.Factory.StartNew(PumpLoop, TaskCreationOptions.LongRunning);
        }

        public IAsyncEnumerable<ReadOnlyMemory<byte>> Output => ReadCoalescedAsync(CancellationToken.None);

        private async IAsyncEnumerable<ReadOnlyMemory<byte>> ReadCoalescedAsync([EnumeratorCancellation] CancellationToken ct)
        {
            const int maxCoalescedBytes = 65536;
            while (await _output.Reader.WaitToReadAsync(ct).ConfigureAwait(false))
            {
                if (!_output.Reader.TryRead(out ReadOnlyMemory<byte> first))
                    continue;

                if (first.Length >= maxCoalescedBytes || !_output.Reader.TryPeek(out _))
                {
                    yield return first;
                    continue;
                }

                // Coalesce already-queued burst chunks into one frame with zero added latency.
                using var batch = new MemoryStream(Math.Min(maxCoalescedBytes, first.Length * 2));
                batch.Write(first.Span);
                while (batch.Length < maxCoalescedBytes
                    && _output.Reader.TryPeek(out ReadOnlyMemory<byte> next)
                    && batch.Length + next.Length <= maxCoalescedBytes
                    && _output.Reader.TryRead(out next))
                {
                    batch.Write(next.Span);
                }

                yield return batch.TryGetBuffer(out ArraySegment<byte> seg) ? seg.AsMemory() : batch.ToArray();
            }
        }

        private void PumpLoop()
        {
            byte[] buffer = new byte[16384];
            try
            {
                while (!_lifetime.IsCancellationRequested)
                {
                    int n = _pty.Read(buffer);
                    if (n <= 0)
                        break;

                    byte[] copy = GC.AllocateUninitializedArray<byte>(n);
                    buffer.AsSpan(0, n).CopyTo(copy);
                    if (!_output.Writer.TryWrite(copy))
                        _output.Writer.WriteAsync(copy, _lifetime.Token).AsTask().GetAwaiter().GetResult();
                }
            }
            catch (Exception ex) when (ex is IOException or OperationCanceledException)
            {
            }
            finally
            {
                _output.Writer.TryComplete();
            }
        }

        public ValueTask WriteInputAsync(ReadOnlyMemory<byte> data, CancellationToken ct = default)
        {
            if (_readOnly) throw new UnauthorizedAccessException("Read-only terminal.");
            if (data.Length > PtyTicketOptions.DefaultMaxInboundMessageBytes) throw new ArgumentOutOfRangeException(nameof(data));
            ct.ThrowIfCancellationRequested();
            _lifetime.Token.ThrowIfCancellationRequested();
            _lifetime.CancelAfter(Idle);
            _pty.Write(data.Span);
            return ValueTask.CompletedTask;
        }

        public ValueTask ResizeAsync(int cols, int rows, CancellationToken ct = default)
        {
            PtyTerminalLimits.ThrowIfInvalid(cols, rows);
            ct.ThrowIfCancellationRequested();
            if (_readOnly || _pty.HasExited) return ValueTask.CompletedTask;
            _lifetime.CancelAfter(Idle);
            _pty.Resize(cols, rows);
            return ValueTask.CompletedTask;
        }

        public async ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _closed, 1) != 0) return;
            try
            {
                await _lifetime.CancelAsync().ConfigureAwait(false);
                _pty.Dispose();
                await _pump.ConfigureAwait(false);
            }
            finally
            {
                _shutdown.Dispose();
                _lifetime.Dispose();
                _slots.Release();
            }
        }
    }

    private sealed class PipeFallbackSession : IPtySession
    {
        private static readonly TimeSpan Idle = TimeSpan.FromMinutes(15);
        private readonly Process _process;
        private readonly bool _readOnly;
        private readonly SemaphoreSlim _slots;
        private readonly CancellationTokenSource _lifetime;
        private readonly CancellationTokenRegistration _shutdown;
        private readonly Channel<ReadOnlyMemory<byte>> _output = Channel.CreateBounded<ReadOnlyMemory<byte>>(64);
        private readonly Task _pump;
        private int _closed;

        internal PipeFallbackSession(Process process, bool readOnly, SemaphoreSlim slots, CancellationToken ct)
        {
            _process = process;
            _readOnly = readOnly;
            _slots = slots;
            _lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct);
            _shutdown = _lifetime.Token.Register(() => Stop(process));
            _lifetime.CancelAfter(Idle);
            _pump = PumpAsync();
        }

        public IAsyncEnumerable<ReadOnlyMemory<byte>> Output => ReadCoalescedAsync(CancellationToken.None);

        private async IAsyncEnumerable<ReadOnlyMemory<byte>> ReadCoalescedAsync([EnumeratorCancellation] CancellationToken ct)
        {
            const int maxCoalescedBytes = 65536;
            while (await _output.Reader.WaitToReadAsync(ct).ConfigureAwait(false))
            {
                if (!_output.Reader.TryRead(out ReadOnlyMemory<byte> first))
                    continue;

                if (first.Length >= maxCoalescedBytes || !_output.Reader.TryPeek(out _))
                {
                    yield return first;
                    continue;
                }

                // Coalesce already-queued burst chunks into one frame with zero added latency.
                using var batch = new MemoryStream(Math.Min(maxCoalescedBytes, first.Length * 2));
                batch.Write(first.Span);
                while (batch.Length < maxCoalescedBytes
                    && _output.Reader.TryPeek(out ReadOnlyMemory<byte> next)
                    && batch.Length + next.Length <= maxCoalescedBytes
                    && _output.Reader.TryRead(out next))
                {
                    batch.Write(next.Span);
                }

                yield return batch.TryGetBuffer(out ArraySegment<byte> seg) ? seg.AsMemory() : batch.ToArray();
            }
        }

        private async Task PumpAsync()
        {
            try { await Task.WhenAll(CopyAsync(_process.StandardOutput.BaseStream), CopyAsync(_process.StandardError.BaseStream)); }
            catch (Exception ex) when (ex is IOException or OperationCanceledException) { }
            finally { _output.Writer.TryComplete(); }
        }

        private async Task CopyAsync(Stream source)
        {
            byte[] buffer = new byte[16384];
            bool prevCr = false;
            while (await source.ReadAsync(buffer, _lifetime.Token) is > 0 and var n)
                await _output.Writer.WriteAsync(NormalizeLineEndings(buffer.AsSpan(0, n), ref prevCr), _lifetime.Token);
        }

        public async ValueTask WriteInputAsync(ReadOnlyMemory<byte> data, CancellationToken ct = default)
        {
            if (_readOnly) throw new UnauthorizedAccessException("Read-only terminal.");
            if (data.Length > PtyTicketOptions.DefaultMaxInboundMessageBytes) throw new ArgumentOutOfRangeException(nameof(data));
            _lifetime.Token.ThrowIfCancellationRequested();
            _lifetime.CancelAfter(Idle);
            await _process.StandardInput.BaseStream.WriteAsync(data, ct);
        }

        public ValueTask ResizeAsync(int cols, int rows, CancellationToken ct = default)
        {
            PtyTerminalLimits.ThrowIfInvalid(cols, rows);
            ct.ThrowIfCancellationRequested();
            return ValueTask.CompletedTask;
        }

        public async ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _closed, 1) != 0) return;
            try
            {
                await _lifetime.CancelAsync();
                await _process.WaitForExitAsync();
                await _pump;
            }
            finally
            {
                _shutdown.Dispose();
                _lifetime.Dispose();
                _process.Dispose();
                _slots.Release();
            }
        }
    }
}
