using System.Runtime.CompilerServices;
using System.Text;
using System.Threading.Channels;
using Noe.Primitives;

namespace Noe.Web.Pty;

public sealed record PtyAttachRequest(
    UserId UserId,
    WorkspaceId WorkspaceId,
    string SandboxId,
    string PtyId,
    bool ReadOnly,
    int InitialCols = 80,
    int InitialRows = 24);

/// <summary>Active PTY stream attached to a WebSocket connection.</summary>
public interface IPtySession : IAsyncDisposable
{
    IAsyncEnumerable<ReadOnlyMemory<byte>> Output { get; }

    ValueTask WriteInputAsync(ReadOnlyMemory<byte> data, CancellationToken ct = default);

    ValueTask ResizeAsync(int cols, int rows, CancellationToken ct = default);
}

/// <summary>Bridge that attaches an authorized WebSocket ticket to a sandbox PTY session.</summary>
public interface IPtySessionBridge
{
    ValueTask<IPtySession> AttachAsync(PtyAttachRequest request, CancellationToken ct = default);
}

/// <summary>Raised when no sandbox PTY backend is available for the requested attachment.</summary>
public sealed class PtySessionUnavailableException : InvalidOperationException
{
    public PtySessionUnavailableException(string message)
        : base(message)
    {
    }
}

/// <summary>
/// Default production fallback <see cref="IPtySessionBridge"/>.
/// Always fails closed without ever spawning a local host shell.
/// </summary>
public sealed class UnavailablePtySessionBridge : IPtySessionBridge
{
    public ValueTask<IPtySession> AttachAsync(PtyAttachRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        return ValueTask.FromException<IPtySession>(
            new PtySessionUnavailableException("No sandbox PTY session bridge is configured."));
    }
}

/// <summary>
/// Deterministic, zero-shell-execution read-only PTY bridge for <c>--demo</c> mode.
/// Emits a static ANSI OLED terminal banner, NEVER spawns an OS process, and ignores/blocks all input writes
/// (emitting at most one <c>[read-only]</c> notice if input is attempted).
/// </summary>
public sealed class DemoReadOnlyPtySessionBridge : IPtySessionBridge
{
    public const string ReadOnlyNoticeAnsi =
        "\r\n\x1b[33m[read-only]\x1b[0m demo terminal ignores input — no host shell is attached.\r\n";

    public ValueTask<IPtySession> AttachAsync(PtyAttachRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        if (!PtyIdentifierValidator.IsValidSandboxId(request.SandboxId)
            || !PtyIdentifierValidator.IsValidPtyId(request.PtyId))
        {
            throw new ArgumentException("Invalid sandboxId or ptyId.", nameof(request));
        }

        IPtySession session = new DemoReadOnlyPtySession(request.SandboxId, request.PtyId, request.InitialCols, request.InitialRows);
        return ValueTask.FromResult(session);
    }

    public static string BuildBanner(string sandboxId, string ptyId) =>
        string.Concat(
            "\x1b[1;35mNoe\x1b[0m \x1b[90m·\x1b[0m \x1b[36mDemo Terminal\x1b[0m \x1b[90m(OLED · read-only · zero-shell)\x1b[0m\r\n",
            "\x1b[90m──────────────────────────────────────────────────────────\x1b[0m\r\n",
            $"\x1b[90msandbox\x1b[0m  \x1b[37m{sandboxId}\x1b[0m\r\n",
            $"\x1b[90mpty\x1b[0m      \x1b[37m{ptyId}\x1b[0m\r\n",
            "\x1b[90mmode\x1b[0m     \x1b[32mverified demo stream\x1b[0m \x1b[90m(no OS process spawned)\x1b[0m\r\n",
            "\x1b[90m──────────────────────────────────────────────────────────\x1b[0m\r\n",
            "\x1b[32m$\x1b[0m noe status --sandbox ", sandboxId, "\r\n",
            "\x1b[32m●\x1b[0m worktree clean · tests green · waiting in read-only demo mode\r\n");

    private sealed class DemoReadOnlyPtySession : IPtySession
    {
        private readonly Channel<ReadOnlyMemory<byte>> _channel;
        private int _disposed;
        private int _notifiedReadOnly;
        private int _cols;
        private int _rows;

        public DemoReadOnlyPtySession(string sandboxId, string ptyId, int initialCols, int initialRows)
        {
            _cols = PtyTerminalLimits.IsValid(initialCols, initialRows) ? initialCols : 80;
            _rows = PtyTerminalLimits.IsValid(initialCols, initialRows) ? initialRows : 24;

            _channel = Channel.CreateBounded<ReadOnlyMemory<byte>>(new BoundedChannelOptions(16)
            {
                SingleReader = true,
                SingleWriter = false,
                FullMode = BoundedChannelFullMode.DropOldest,
            });

            byte[] bannerBytes = Encoding.UTF8.GetBytes(BuildBanner(sandboxId, ptyId));
            _channel.Writer.TryWrite(bannerBytes);
        }

        public IAsyncEnumerable<ReadOnlyMemory<byte>> Output => ReadOutputAsync(CancellationToken.None);

        public ValueTask WriteInputAsync(ReadOnlyMemory<byte> data, CancellationToken ct = default)
        {
            ct.ThrowIfCancellationRequested();
            if (Volatile.Read(ref _disposed) != 0 || data.IsEmpty)
            {
                return ValueTask.CompletedTask;
            }

            // Never execute input; emit at most a single read-only notice.
            if (Interlocked.Exchange(ref _notifiedReadOnly, 1) == 0)
            {
                _channel.Writer.TryWrite(Encoding.UTF8.GetBytes(ReadOnlyNoticeAnsi));
            }

            return ValueTask.CompletedTask;
        }

        public ValueTask ResizeAsync(int cols, int rows, CancellationToken ct = default)
        {
            ct.ThrowIfCancellationRequested();
            PtyTerminalLimits.ThrowIfInvalid(cols, rows);
            if (Volatile.Read(ref _disposed) != 0)
            {
                return ValueTask.CompletedTask;
            }

            Volatile.Write(ref _cols, cols);
            Volatile.Write(ref _rows, rows);
            return ValueTask.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0)
            {
                return ValueTask.CompletedTask;
            }

            _channel.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }

        private async IAsyncEnumerable<ReadOnlyMemory<byte>> ReadOutputAsync(
            [EnumeratorCancellation] CancellationToken ct)
        {
            while (await _channel.Reader.WaitToReadAsync(ct).ConfigureAwait(false))
            {
                while (_channel.Reader.TryRead(out ReadOnlyMemory<byte> chunk))
                {
                    yield return chunk;
                }
            }
        }
    }
}
