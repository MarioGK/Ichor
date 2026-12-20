using System.Diagnostics;
using System.Text;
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
        using var db = store.Open();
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
    private const string SafePath = "/usr/bin:/bin:/run/current-system/sw/bin";
    private static string? Find(string name) => SafePath.Split(':').Select(dir => Path.Combine(dir, name)).FirstOrDefault(File.Exists);

    public async ValueTask<IPtySession> AttachAsync(PtyAttachRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();
        PtyTerminalLimits.ThrowIfInvalid(request.InitialCols, request.InitialRows);
        using var db = store.Open();
        if (request.SandboxId != "local" || !PtyIdentifierValidator.IsValidPtyId(request.PtyId) ||
            db.Thread(request.PtyId, request.WorkspaceId) is not { } thread) throw new UnauthorizedAccessException();
        string directory = thread.Repo ?? store.DataDirectory;
        if (!Directory.Exists(directory) || !File.Exists(Shell) || !_slots.Wait(0))
            throw new PtySessionUnavailableException("Local terminal unavailable.");
        try
        {
            string? script = OperatingSystem.IsLinux() && Directory.Exists("/dev/pts") ? Find("script") : null;
            if (script is not null)
            {
                try { return await StartAsync(script, directory, request, ct); }
                catch (Exception ex) when (!ct.IsCancellationRequested &&
                    ex is PtySessionUnavailableException or OperationCanceledException or IOException or System.ComponentModel.Win32Exception)
                {
                    // Some hosts ship util-linux but have no available PTY pair.
                }
            }
            return await StartAsync(null, directory, request, ct);
        }
        catch { _slots.Release(); throw; }
    }

    private async ValueTask<IPtySession> StartAsync(string? script, string directory, PtyAttachRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var info = new ProcessStartInfo(script ?? Shell)
        {
            UseShellExecute = false,
            WorkingDirectory = directory,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        info.Environment.Clear();
        info.Environment["PATH"] = SafePath;
        info.Environment["TERM"] = "xterm-256color";
        info.Environment["LANG"] = "C.UTF-8";
        info.Environment["SHELL"] = Shell;
        info.Environment["HISTFILE"] = "/dev/null";
        if (script is not null)
        {
            info.ArgumentList.Add("-qefc");
            // Publishing the device path signals readiness. Set the initial size first so a
            // resize immediately after attach cannot be overwritten by startup.
            info.ArgumentList.Add($"stty cols {request.InitialCols} rows {request.InitialRows}; tty; exec {Shell} -i");
            info.ArgumentList.Add("/dev/null");
        }
        else info.ArgumentList.Add("-i");
        Process process = Process.Start(info) ?? throw new PtySessionUnavailableException("Shell startup failed.");
        try
        {
            string? tty = null;
            if (script is not null)
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeout.CancelAfter(TimeSpan.FromSeconds(3));
                byte[] header = new byte[64];
                int n = 0;
                while (n < header.Length && await process.StandardOutput.BaseStream.ReadAsync(header.AsMemory(n, 1), timeout.Token) != 0)
                    if (header[n++] == '\n') break;
                tty = Encoding.ASCII.GetString(header, 0, n).Trim();
                if (!tty.StartsWith("/dev/pts/", StringComparison.Ordinal) || tty.Length == 9 || !tty[9..].All(char.IsAsciiDigit))
                    throw new PtySessionUnavailableException("No terminal device.");
            }
            return new Session(process, request.ReadOnly, tty, _slots, ct);
        }
        catch
        {
            Stop(process);
            process.Dispose();
            throw;
        }
    }

    private static void Stop(Process process)
    {
        try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        catch (InvalidOperationException) { }
    }

    private sealed class Session : IPtySession
    {
        private static readonly TimeSpan Idle = TimeSpan.FromMinutes(15);
        private readonly Process _process;
        private readonly string? _tty;
        private readonly bool _readOnly;
        private readonly SemaphoreSlim _slots;
        private readonly CancellationTokenSource _lifetime;
        private readonly CancellationTokenRegistration _shutdown;
        private readonly Channel<ReadOnlyMemory<byte>> _output = Channel.CreateBounded<ReadOnlyMemory<byte>>(64);
        private readonly Task _pump;
        private int _closed;

        internal Session(Process process, bool readOnly, string? tty, SemaphoreSlim slots, CancellationToken ct)
        {
            _process = process;
            _readOnly = readOnly;
            _tty = tty;
            _slots = slots;
            _lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct);
            _shutdown = _lifetime.Token.Register(() => Stop(process));
            _lifetime.CancelAfter(Idle);
            _pump = PumpAsync();
        }

        public IAsyncEnumerable<ReadOnlyMemory<byte>> Output => _output.Reader.ReadAllAsync();

        private async Task PumpAsync()
        {
            try { await Task.WhenAll(CopyAsync(_process.StandardOutput.BaseStream), CopyAsync(_process.StandardError.BaseStream)); }
            catch (Exception ex) when (ex is IOException or OperationCanceledException) { }
            finally { _output.Writer.TryComplete(); }
        }

        private async Task CopyAsync(Stream source)
        {
            byte[] buffer = new byte[8192];
            while (await source.ReadAsync(buffer, _lifetime.Token) is > 0 and var n)
                await _output.Writer.WriteAsync(buffer.AsMemory(0, n).ToArray(), _lifetime.Token);
        }

        public async ValueTask WriteInputAsync(ReadOnlyMemory<byte> data, CancellationToken ct = default)
        {
            if (_readOnly) throw new UnauthorizedAccessException("Read-only terminal.");
            if (data.Length > PtyTicketOptions.DefaultMaxInboundMessageBytes) throw new ArgumentOutOfRangeException(nameof(data));
            _lifetime.Token.ThrowIfCancellationRequested();
            _lifetime.CancelAfter(Idle);
            await _process.StandardInput.BaseStream.WriteAsync(data, ct);
        }

        public async ValueTask ResizeAsync(int cols, int rows, CancellationToken ct = default)
        {
            PtyTerminalLimits.ThrowIfInvalid(cols, rows);
            ct.ThrowIfCancellationRequested();
            if (_readOnly || _tty is null || _process.HasExited || Find("stty") is not { } stty) return;
            _lifetime.CancelAfter(Idle);
            using var resize = Process.Start(new ProcessStartInfo(stty)
            {
                UseShellExecute = false,
                ArgumentList = { "-F", _tty, "cols", cols.ToString(), "rows", rows.ToString() }
            });
            if (resize is not null) await resize.WaitForExitAsync(ct);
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
