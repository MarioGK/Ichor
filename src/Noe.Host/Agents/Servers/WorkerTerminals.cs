using System.Buffers.Binary;
using System.Diagnostics;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;

namespace Noe.Host.Agents.Servers;

/// <param name="Thread">The thread whose files the terminal starts in.</param>
/// <param name="Start">Start it when it does not exist.</param>
internal sealed record TerminalCall(string Thread, string Name, int Cols, int Rows, bool Start = false);

/// <summary>
/// The terminals of people on this machine. Each one is kept open by a small program of its own (<c>noe-terminal.py</c>), so
/// it goes on while the worker updates itself. The next worker finds it through its folder.
/// </summary>
internal sealed partial class WorkerTerminals
{
    /// <summary>Output that may be on its way to the coordinator. A page that reads slowly must not fill its memory.</summary>
    private const int MaxUnread = 1024 * 1024;

    /// <summary>A path of a socket has at most 104 bytes on macOS.</summary>
    private const int MaxSocketPath = 100;
    private const int FrameHeader = 5;
    private static readonly TimeSpan StartPatience = TimeSpan.FromSeconds(15);

    private sealed record Details(string Thread, string Name, string Directory);

    private readonly string _root;
    private readonly string? _python;
    private readonly string _bash;
    private readonly ILogger? _logger;

    public WorkerTerminals(string folder, ILogger? logger = null)
    {
        _root = Path.Combine(Path.GetFullPath(folder), "terminals");
        if (Encoding.UTF8.GetByteCount(SocketPath("0123456789abcdef")) > MaxSocketPath)
            _root = Path.Combine(Path.GetTempPath(), "noe-terminals-" + ServerProtocol.Hash(Encoding.UTF8.GetBytes(_root))[..16]);
        _logger = logger;
        _bash = Find("bash") ?? "/bin/sh";
        _python = OperatingSystem.IsWindows() ? null : Find("python3");
    }

    public bool Available => _python is not null;

    private static string? Find(string program) => (Environment.GetEnvironmentVariable("PATH") ?? "").Split(':')
        .Append("/bin").Append("/usr/bin").Append("/run/current-system/sw/bin")
        .Where(p => p.Length > 0).Select(p => Path.Combine(p, program)).FirstOrDefault(File.Exists);

    private string Folder(string id) => Path.Combine(_root, id);

    private string SocketPath(string id) => Path.Combine(Folder(id), "s");

    private static string Id(string thread, string name) => ServerProtocol.Hash(Encoding.UTF8.GetBytes(thread + "." + name))[..16];

    /// <summary>The names of the terminals of a thread that are open.</summary>
    public async Task<string[]> ListAsync(string thread, CancellationToken ct)
    {
        if (!Directory.Exists(_root)) return [];
        var names = new List<string>();
        foreach (var folder in Directory.GetDirectories(_root))
            if (ReadDetails(folder) is { } details && details.Thread == thread && await ConnectAsync(Path.GetFileName(folder), ct) is { } socket)
            {
                socket.Dispose();
                names.Add(details.Name);
            }
        return [.. names];
    }

    public async Task CloseAsync(string thread, string name, CancellationToken ct)
    {
        using var socket = await ConnectAsync(Id(thread, name), ct);
        if (socket is null) return;
        await using var stream = new NetworkStream(socket);
        await WriteAsync(stream, 'k', default, ct);
        var rest = new byte[65536];
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(TimeSpan.FromSeconds(10));
        try { while (await stream.ReadAsync(rest, limit.Token) > 0) { } }
        catch (Exception ex) when (ex is IOException || ex is OperationCanceledException && !ct.IsCancellationRequested) { }
        Delete(Folder(Id(thread, name)));
    }

    /// <summary>Shows one terminal until it ends, the viewer leaves or this worker stops.</summary>
    /// <param name="written">Called when the terminal wrote something.</param>
    /// <param name="stopping">The worker ends for an update. The terminal stays.</param>
    /// <returns>Null when the terminal itself ended, or why it is not shown any more.</returns>
    public async Task<string?> ServeAsync(TerminalCall call, string directory, ChannelReader<RepositoryMessage> input,
        Func<RepositoryMessage, CancellationToken, Task> send, Action written, CancellationToken stopping, CancellationToken ct)
    {
        if (_python is null) return "This server has no terminals, because Python 3 is missing.";
        if (!SafeName().IsMatch(call.Name) || call.Cols is < 1 or > 1000 || call.Rows is < 1 or > 500) return "The terminal is not valid.";
        var id = Id(call.Thread, call.Name);
        var socket = await ConnectAsync(id, ct);
        if (socket is null)
        {
            if (!call.Start) return "This terminal is not open.";
            if (await StartAsync(id, call, directory, ct) is { } problem) return problem;
            socket = await ConnectAsync(id, ct);
            if (socket is null) return "The terminal could not be started.";
        }

        using (socket)
        {
            await using var stream = new NetworkStream(socket);
            using var life = CancellationTokenSource.CreateLinkedTokenSource(ct, stopping);
            var unread = new Unread();
            var typing = TypeAsync();
            try
            {
                if (call.Start) await SizeAsync(call.Cols, call.Rows);
                await send(new("opened"), life.Token);
                var header = new byte[8];
                await stream.ReadExactlyAsync(header, life.Token);
                var history = new byte[BinaryPrimitives.ReadUInt64BigEndian(header)];
                await stream.ReadExactlyAsync(history, life.Token);
                if (history.Length > 0) await SendAsync(WithoutQuestions(history));
                var buffer = new byte[65536];
                while (await stream.ReadAsync(buffer, life.Token) is > 0 and var count) await SendAsync(buffer.AsMemory(0, count).ToArray());
                Delete(Folder(id));
                return null;
            }
            catch (Exception ex) when (ex is IOException or OperationCanceledException && !ct.IsCancellationRequested)
            {
                return "The connection to the terminal ended.";
            }
            finally
            {
                await life.CancelAsync();
                await typing.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            }

            async Task SendAsync(byte[] data)
            {
                written();
                await unread.WaitAsync(data.Length, life.Token);
                await send(new("output") { Payload = data }, life.Token);
            }

            Task SizeAsync(int cols, int rows)
            {
                var size = new byte[4];
                BinaryPrimitives.WriteUInt16BigEndian(size, (ushort)cols);
                BinaryPrimitives.WriteUInt16BigEndian(size.AsSpan(2), (ushort)rows);
                return WriteAsync(stream, 's', size, life.Token);
            }

            async Task TypeAsync()
            {
                await foreach (var message in input.ReadAllAsync(life.Token))
                {
                    if (message.Op == "read") unread.Read((int)message.Offset);
                    else if (message.Op == "end") await life.CancelAsync();
                    else if (!call.Start) continue;
                    else if (message.Op == "input") await WriteAsync(stream, 'i', message.Payload, life.Token);
                    else if (message is { Op: "size", Terminal: { Cols: > 0 and <= 1000 and var cols, Rows: > 0 and <= 500 and var rows } }) await SizeAsync(cols, rows);
                }
            }
        }
    }

    private async Task<string?> StartAsync(string id, TerminalCall call, string directory, CancellationToken ct)
    {
        using var held = await MachineLock.AcquireAsync(Folder(id) + ".lock", StartPatience, ct);
        using (var running = await ConnectAsync(id, ct))
            if (running is not null) return null;
        Delete(Folder(id));
        WorkerFiles.CreatePrivate(_root);
        WorkerFiles.CreatePrivate(Folder(id));
        await File.WriteAllTextAsync(Path.Combine(Folder(id), "details.json"), JsonSerializer.Serialize(new Details(call.Thread, call.Name, directory)), ct);
        var program = Path.Combine(Folder(id), "noe-terminal.py");
        await using (var source = typeof(WorkerTerminals).Assembly.GetManifestResourceStream("noe-terminal.py")!)
        await using (var target = File.Create(program)) await source.CopyToAsync(target, ct);

        var start = new ProcessStartInfo(_python!, ["-I", program, Folder(id), directory, $"{call.Cols}x{call.Rows}", _bash])
        {
            UseShellExecute = false, WorkingDirectory = _root, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
        };
        foreach (var name in start.Environment.Keys.Where(k => k.StartsWith("NOE_", StringComparison.Ordinal)).ToArray()) start.Environment.Remove(name);
        using var process = Process.Start(start) ?? throw new IOException("Cannot start Python.");
        process.StandardInput.Close();
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(StartPatience);
        await process.WaitForExitAsync(limit.Token);
        if (process.ExitCode == 0) return null;
        var error = await process.StandardError.ReadToEndAsync(ct);
        _logger?.LogWarning("A terminal did not start: {Error}", error);
        return "The terminal could not be started.";
    }

    private async Task<Socket?> ConnectAsync(string id, CancellationToken ct)
    {
        if (!File.Exists(SocketPath(id))) return null;
        var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        try
        {
            await socket.ConnectAsync(new UnixDomainSocketEndPoint(SocketPath(id)), ct);
            return socket;
        }
        catch (Exception ex)
        {
            socket.Dispose();
            if (ex is SocketException) return null;
            throw;
        }
    }

    private static async Task WriteAsync(NetworkStream stream, char kind, ReadOnlyMemory<byte> body, CancellationToken ct)
    {
        var frame = new byte[FrameHeader + body.Length];
        frame[0] = (byte)kind;
        BinaryPrimitives.WriteInt32BigEndian(frame.AsSpan(1), body.Length);
        body.CopyTo(frame.AsMemory(FrameHeader));
        await stream.WriteAsync(frame, ct);
    }

    /// <summary>Programs ask the terminal about its type and colors. A copy of old output must not make the page answer again.</summary>
    private static byte[] WithoutQuestions(byte[] history) => Encoding.Latin1.GetBytes(Questions().Replace(Encoding.Latin1.GetString(history), ""));

    private static Details? ReadDetails(string folder)
    {
        try { return JsonSerializer.Deserialize<Details>(File.ReadAllText(Path.Combine(folder, "details.json"))); }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException) { return null; }
    }

    private static void Delete(string folder)
    {
        try { if (Directory.Exists(folder)) Directory.Delete(folder, recursive: true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Deletes the folders of terminals that ended without a viewer.</summary>
    public async Task CleanAsync(CancellationToken ct)
    {
        if (!Directory.Exists(_root)) return;
        foreach (var folder in Directory.GetDirectories(_root))
        {
            if (DateTime.UtcNow - Directory.GetLastWriteTimeUtc(folder) < TimeSpan.FromMinutes(5)) continue;
            using var socket = await ConnectAsync(Path.GetFileName(folder), ct);
            if (socket is null) Delete(folder);
        }
    }

    /// <summary>Counts what the viewer has not read yet.</summary>
    private sealed class Unread
    {
        private readonly Lock _gate = new();
        private long _bytes;
        private TaskCompletionSource _changed = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public async Task WaitAsync(int add, CancellationToken ct)
        {
            while (true)
            {
                Task changed;
                lock (_gate)
                {
                    if (_bytes < MaxUnread)
                    {
                        _bytes += add;
                        return;
                    }
                    changed = _changed.Task;
                }
                await changed.WaitAsync(ct);
            }
        }

        public void Read(int count)
        {
            lock (_gate)
            {
                _bytes = Math.Max(0, _bytes - Math.Max(0, count));
                _changed.TrySetResult();
                _changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
            }
        }
    }

    [GeneratedRegex(@"\A[1-9][0-9]{0,3}-[1-9][0-9]{0,3}\z")]
    private static partial Regex SafeName();

    /// <summary>Device attributes, cursor position, version, keyboard mode, single modes, colors and capabilities.</summary>
    [GeneratedRegex(@"\x1b(?:\[(?:[>=]?[0-9;]*c|\??[56]n|>[0-9]*q|\?u|\??[0-9;]*\$p|[0-9;]*t)|\][0-9;]*;\?(?:\x07|\x1b\\)|P[+$]q[^\x1b]*\x1b\\)")]
    private static partial Regex Questions();
}
