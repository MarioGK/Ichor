using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Runtime.CompilerServices;
using System.Threading.Channels;
using Noe.Contracts.Ui;
using Noe.Host.Agents.Providers;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Servers;

/// <summary>A server that is allowed to run a workspace's work.</summary>
/// <param name="Managed">Started by Noe on Agent 37, and stopped again when it is idle.</param>
public sealed record ServerIdentity(WorkspaceId Workspace, string Id, string Name, bool Managed = false);

internal sealed record ServerPoolOptions
{
    /// <summary>Memory one CLI model process needs. Used to decide when a server is full.</summary>
    public double CallMemoryMb { get; init; } = 400;

    /// <summary>Processor share of one CLI model process. It mostly waits for the provider.</summary>
    public double CallCores { get; init; } = 0.25;

    /// <summary>
    /// How long work waits for a free processor before it goes to the least loaded server anyway. Short, because every step
    /// of a thread would wait again, and a model call needs little processor time. Work without free memory keeps waiting.
    /// </summary>
    public TimeSpan SaturatedWait { get; init; } = TimeSpan.FromSeconds(4);

    /// <summary>How long work waits while no server is connected. A coordinator restart takes a few seconds.</summary>
    public TimeSpan NoServerWait { get; init; } = TimeSpan.FromMinutes(2);

    /// <summary>The same wait while a new server is starting.</summary>
    public TimeSpan StartingServerWait { get; init; } = TimeSpan.FromMinutes(20);

    public TimeSpan Recheck { get; init; } = TimeSpan.FromSeconds(1);
}

/// <summary>The kind of room a call needs.</summary>
internal enum CallWeight
{
    /// <summary>A file tool or an HTTP request. Any connected server can take it.</summary>
    Light,

    /// <summary>A subscription CLI process.</summary>
    Process,
}

internal sealed class ServerLostException(string server) : Exception($"The connection to {server} was lost.")
{
    public string Server { get; } = server;
}

/// <summary>What the scaler needs to know about one workspace's demand.</summary>
internal readonly record struct ServerDemand(WorkspaceId Workspace, int Waiting, TimeSpan LongestWait);

/// <summary>
/// The connected servers and the calls running on them. The coordinator never runs work itself: every model call and
/// file tool is placed here, on the server with the most free room at that moment. Because each call is placed again,
/// a thread moves to another server between two steps when that server has more room, or when its own goes away.
/// </summary>
internal sealed class ServerPool(ServerPoolOptions? options = null, TimeProvider? time = null, ILogger<ServerPool>? logger = null)
    : IThreadServers
{
    private readonly ServerPoolOptions _options = options ?? new();
    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private readonly Lock _gate = new();
    private readonly List<Server> _servers = [];
    private readonly Dictionary<object, (WorkspaceId Workspace, NativeCliKind? Cli, DateTimeOffset Since)> _waiting = [];
    private readonly ConcurrentDictionary<string, string> _lastServer = new(StringComparer.Ordinal);
    private readonly Dictionary<object, ThreadId> _waitingThreads = [];
    private readonly HashSet<WorkspaceId> _starting = [];
    private TaskCompletionSource _changed = NewSignal();
    private long _callIds;
    private readonly CancellationTokenSource _closing = new();

    /// <summary>
    /// Ends the connections. That happens after the running turns are suspended, so a file tool that is already running
    /// can still store its result.
    /// </summary>
    public CancellationToken Closing => _closing.Token;

    public void Close() => _closing.Cancel();

    /// <summary>Raised after a server connects, reports or disconnects.</summary>
    public event Action<ServerStatus>? StatusChanged;

    private static TaskCompletionSource NewSignal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    internal sealed class Server(ServerIdentity identity, ServerLink link, WorkerHello hello)
    {
        public ServerIdentity Identity { get; } = identity;
        public ServerLink Link { get; } = link;
        public WorkerHello Hello { get; } = hello;
        public WorkerStats? Stats;
        public DateTimeOffset StatsAt;
        public bool Draining;
        public DateTimeOffset LastBusy;
        public Dictionary<long, Call> Calls { get; } = [];
    }

    internal sealed class Call(CallWeight weight, ThreadId? thread, DateTimeOffset startedAt)
    {
        public CallWeight Weight { get; } = weight;
        public ThreadId? Thread { get; } = thread;
        public DateTimeOffset StartedAt { get; } = startedAt;
        public Channel<ServerFrame> Frames { get; } = Channel.CreateUnbounded<ServerFrame>(new() { SingleReader = true });
        public Func<string, CancellationToken, ValueTask<ReadOnlyMemory<byte>?>>? Blobs;

        /// <summary>Set for a call that got no room of its own. It still counts as demand for another server.</summary>
        public (WorkspaceId Workspace, NativeCliKind? Cli, DateTimeOffset Since)? Squeezed;
    }

    /// <summary>Serves one connected server until it goes away. Returns the reason to report when it is refused.</summary>
    public async Task<string?> RunAsync(ServerIdentity identity, WebSocket socket, CancellationToken ct)
    {
        using var link = new ServerLink(socket);
        await using var frames = link.ReadAsync(ct).GetAsyncEnumerator(ct);
        WorkerHello hello;
        try
        {
            using var greeting = CancellationTokenSource.CreateLinkedTokenSource(ct);
            greeting.CancelAfter(TimeSpan.FromSeconds(20));
            if (!await frames.MoveNextAsync().AsTask().WaitAsync(greeting.Token) || frames.Current.Type != ServerProtocol.Hello)
                return "No greeting.";
            hello = frames.Current.Read<WorkerHello>();
        }
        catch (Exception ex) when (ex is OperationCanceledException or InvalidDataException or System.Text.Json.JsonException)
        {
            link.Close();
            return "No greeting.";
        }
        if (hello.Protocol != ServerProtocol.Version)
        {
            await link.CloseGracefullyAsync("update");
            return $"Protocol {hello.Protocol} is not supported.";
        }

        var server = new Server(identity, link, hello) { LastBusy = _time.GetUtcNow() };
        lock (_gate) _servers.Add(server);
        logger?.LogInformation("Server {Server} connected with {Cores} cores and {Clis}", identity.Name, hello.Cores, string.Join(", ", hello.Clis));
        try
        {
            while (await frames.MoveNextAsync()) Receive(server, frames.Current, ct);
        }
        catch (Exception ex) when (ex is InvalidDataException or System.Text.Json.JsonException)
        {
            logger?.LogWarning(ex, "Server {Server} sent an unreadable message", identity.Name);
        }
        finally
        {
            Call[] lost;
            lock (_gate)
            {
                _servers.Remove(server);
                lost = [.. server.Calls.Values];
                server.Calls.Clear();
            }
            foreach (var call in lost) call.Frames.Writer.TryComplete(new ServerLostException(identity.Name));
            logger?.LogInformation("Server {Server} disconnected with {Calls} calls running", identity.Name, lost.Length);
            Changed();
            Publish(server, connected: false);
        }
        return null;
    }

    private void Receive(Server server, ServerFrame frame, CancellationToken ct)
    {
        switch (frame.Type)
        {
            case ServerProtocol.Stats:
                lock (_gate)
                {
                    server.Stats = frame.Read<WorkerStats>();
                    server.StatsAt = _time.GetUtcNow();
                }
                Changed();
                Publish(server, connected: true);
                break;
            case ServerProtocol.Draining:
                lock (_gate) server.Draining = true;
                Changed();
                break;
            case ServerProtocol.Need:
                if (Find(server, frame.Call) is { Blobs: { } blobs })
                    _ = SendBlobsAsync(server, frame.Read<NeedBlobs>().Ids, blobs, ct);
                break;
            default:
                Find(server, frame.Call)?.Frames.Writer.TryWrite(frame);
                break;
        }
    }

    private Call? Find(Server server, long id)
    {
        lock (_gate) return server.Calls.GetValueOrDefault(id);
    }

    private async Task SendBlobsAsync(Server server, IReadOnlyList<string> ids,
        Func<string, CancellationToken, ValueTask<ReadOnlyMemory<byte>?>> blobs, CancellationToken ct)
    {
        try
        {
            foreach (var id in ids)
            {
                var content = await blobs(id, ct);
                await server.Link.SendAsync(ServerProtocol.Blob, 0, new BlobHeader(id, content is null), content ?? default, ct);
            }
        }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException or InvalidDataException)
        {
            // The connection is gone, so the call fails over by itself.
        }
    }

    /// <summary>Waits for room on a server. <paramref name="avoid"/> is only used when nothing else is connected.</summary>
    /// <exception cref="NoeModelException">No server connected in time.</exception>
    public async Task<ServerLease> AcquireAsync(WorkspaceId workspace, ThreadId? thread, CallWeight weight, NativeCliKind? cli,
        string? avoid, CancellationToken ct)
    {
        var started = _time.GetUtcNow();
        var ticket = new object();
        try
        {
            while (true)
            {
                Task changed;
                lock (_gate)
                {
                    var waited = _time.GetUtcNow() - started;
                    if (Pick(workspace, thread, weight, cli, avoid, waited >= _options.SaturatedWait) is { } server)
                    {
                        var id = ++_callIds;
                        var call = new Call(weight, thread, _time.GetUtcNow());
                        if (weight == CallWeight.Process && Room(server) < 1) call.Squeezed = (workspace, cli, started);
                        server.Calls.Add(id, call);
                        if (thread is { } t) _lastServer[t.Value] = server.Identity.Id;
                        return new(this, server, call, id);
                    }

                    var usable = _servers.Any(s => Usable(s, workspace, cli));
                    if (!usable && waited >= (_starting.Contains(workspace) ? _options.StartingServerWait : _options.NoServerWait))
                        throw new NoeModelException(NoeModelErrorKind.ModelUnavailable, cli is { } kind && _servers.Any(s => Usable(s, workspace, null))
                            ? $"No connected server has the {Name(kind)} CLI installed."
                            : "No server is connected. Connect one on the Fleet page, then try again.")
                            { Cause = _servers.Any(s => Usable(s, workspace, null)) ? NoeFailureCause.CliMissing : NoeFailureCause.NoServer };
                    _waiting.TryAdd(ticket, (workspace, cli, started));
                    if (thread is { } waits) _waitingThreads[ticket] = waits;
                    changed = _changed.Task;
                }
                await Task.WhenAny(changed, Task.Delay(_options.Recheck, _time, ct));
                ct.ThrowIfCancellationRequested();
            }
        }
        finally
        {
            lock (_gate)
            {
                _waiting.Remove(ticket);
                _waitingThreads.Remove(ticket);
            }
        }
    }

    /// <summary>Waits for a server that publishes the project. Unpublished work of the thread is only on <paramref name="home"/>.</summary>
    /// <param name="thread">Null for a person, who sees the same server each time.</param>
    /// <exception cref="RepositoryUnavailableException">None connected in time.</exception>
    public async Task<ServerLease> AcquireRepositoryAsync(WorkspaceId workspace, ProjectId project, ThreadId? thread, string? home, CancellationToken ct,
        TimeSpan? patience = null)
    {
        var hosted = new HostedProject(workspace.Value, project.Value);
        var started = _time.GetUtcNow();
        while (true)
        {
            Task changed;
            lock (_gate)
            {
                var able = _servers.Where(s => Usable(s, workspace, null) && s.Hello.Projects?.Contains(hosted) == true && (home is null || s.Identity.Id == home));
                // During an update both programs of a server are connected. The newer one stays.
                if ((thread is null ? able.OrderBy(s => s.Identity.Name, StringComparer.Ordinal).ThenBy(s => s.Hello.Checkouts ? 0 : 1).FirstOrDefault() : able.MaxBy(Room)) is { } server)
                {
                    var id = ++_callIds;
                    var call = new Call(CallWeight.Light, thread, _time.GetUtcNow());
                    server.Calls.Add(id, call);
                    if (thread is { } t) _lastServer.TryAdd(t.Value, server.Identity.Id);
                    return new(this, server, call, id);
                }
                changed = _changed.Task;
            }
            if (_time.GetUtcNow() - started >= (patience ?? _options.NoServerWait))
                throw new RepositoryUnavailableException(home is null ? "No connected server publishes this project."
                    : "The server that holds this thread's unpublished work is not connected.");
            await Task.WhenAny(changed, Task.Delay(_options.Recheck, _time, ct));
            ct.ThrowIfCancellationRequested();
        }
    }

    /// <summary>
    /// Waits for the server that has a project's files. Another one is chosen when there is none yet, or when
    /// <paramref name="home"/> stayed away for <paramref name="patience"/> and the files may move.
    /// </summary>
    /// <exception cref="RepositoryUnavailableException">None connected in time.</exception>
    public async Task<ServerLease> AcquireCheckoutAsync(WorkspaceId workspace, ThreadId? thread, string? home, TimeSpan patience, bool mayMove, CancellationToken ct)
    {
        var started = _time.GetUtcNow();
        while (true)
        {
            Task changed;
            lock (_gate)
            {
                var waited = _time.GetUtcNow() - started;
                var able = _servers.Where(s => Usable(s, workspace, null) && s.Hello.Checkouts).ToArray();
                // During an update both programs of a server are connected. The newer one stays.
                var server = home is null ? null : able.LastOrDefault(s => s.Identity.Id == home);
                // A server that Noe started stops when it is idle, so the files are better somewhere else.
                if (server is null && (home is null || mayMove && waited >= patience))
                    server = able.OrderBy(s => s.Identity.Managed).ThenByDescending(s => Room(s) - Turns(s)).FirstOrDefault();
                if (server is not null)
                {
                    var id = ++_callIds;
                    var call = new Call(CallWeight.Light, thread, _time.GetUtcNow());
                    server.Calls.Add(id, call);
                    if (thread is { } t) _lastServer.TryAdd(t.Value, server.Identity.Id);
                    return new(this, server, call, id);
                }
                if (waited >= patience && (!mayMove || waited >= (_starting.Contains(workspace) ? _options.StartingServerWait : _options.NoServerWait)))
                    throw new RepositoryUnavailableException(home is null || mayMove ? "No connected server can open the project files."
                        : "The server that has the project files is not connected.");
                changed = _changed.Task;
            }
            await Task.WhenAny(changed, Task.Delay(_options.Recheck, _time, ct));
            ct.ThrowIfCancellationRequested();
        }
    }

    /// <summary>
    /// Waits for one server that can run commands. Null when it did not connect in time or <paramref name="giveUp"/> says so
    /// while it is away.
    /// </summary>
    public async Task<ServerLease?> AcquireShellAsync(ServerIdentity wanted, ThreadId thread, Func<bool> giveUp, CancellationToken ct)
    {
        var started = _time.GetUtcNow();
        while (true)
        {
            Task changed;
            lock (_gate)
            {
                // During an update both programs of a server are connected. The newer one stays.
                if (_servers.LastOrDefault(s => s.Identity.Id == wanted.Id && Usable(s, wanted.Workspace, null) && s.Hello.Shell is not null) is { } server)
                {
                    var id = ++_callIds;
                    var call = new Call(CallWeight.Light, thread, _time.GetUtcNow());
                    server.Calls.Add(id, call);
                    return new(this, server, call, id);
                }
                changed = _changed.Task;
            }
            if (giveUp() || _time.GetUtcNow() - started >= _options.NoServerWait) return null;
            await Task.WhenAny(changed, Task.Delay(_options.Recheck, _time, ct));
            ct.ThrowIfCancellationRequested();
        }
    }

    /// <summary>The connected servers on which this workspace can run commands.</summary>
    public IReadOnlyList<(ServerIdentity Server, WorkerHello Hello)> Shells(WorkspaceId workspace)
    {
        lock (_gate)
            return _servers.Where(s => Usable(s, workspace, null) && s.Hello.Shell is not null).GroupBy(s => s.Identity.Id)
                .Select(g => (g.Last().Identity, g.Last().Hello)).OrderBy(s => s.Identity.Name, StringComparer.Ordinal).ToArray();
    }

    private static string Name(NativeCliKind kind) => kind switch
    {
        NativeCliKind.ClaudeCode => "Claude Code",
        NativeCliKind.OpenCode => "OpenCode",
        _ => kind.ToString(),
    };

    private static bool Usable(Server server, WorkspaceId workspace, NativeCliKind? cli) =>
        server.Identity.Workspace == workspace && !server.Draining && server.Stats is not null &&
        (cli is not { } kind || server.Hello.Clis.Contains(kind));

    private Server? Pick(WorkspaceId workspace, ThreadId? thread, CallWeight weight, NativeCliKind? cli, string? avoid, bool saturated)
    {
        var usable = _servers.Where(s => Usable(s, workspace, cli)).Select(s => (Server: s, Room: Room(s))).ToArray();
        if (avoid is not null && usable.Any(s => s.Server.Identity.Id != avoid))
            usable = usable.Where(s => s.Server.Identity.Id != avoid).ToArray();
        if (usable.Length == 0) return null;
        var best = usable.MaxBy(s => s.Room);
        if (weight == CallWeight.Process && best.Room < 1)
        {
            if (!saturated) return null;
            var spare = usable.Where(s => FreeMemory(s.Server) >= 1024).ToArray();
            return spare.Length == 0 ? null : spare.MaxBy(s => s.Room).Server;
        }

        // Staying put keeps the project copy warm. Move once another server has clearly more room.
        if (thread is { } t && _lastServer.TryGetValue(t.Value, out var last) &&
            usable.FirstOrDefault(s => s.Server.Identity.Id == last) is { Server: { } current } same &&
            (weight == CallWeight.Light || same.Room >= 1 && same.Room >= best.Room * 0.6))
            return current;
        return best.Server;
    }

    /// <summary>How many more CLI processes fit. Calls the last report cannot show yet are counted separately.</summary>
    private double Room(Server server)
    {
        var stats = server.Stats!;
        var cores = server.Hello.Cores * (0.95 - stats.CpuPercent / 100) - Unreported(server) * _options.CallCores;
        return Math.Min(FreeMemory(server) / _options.CallMemoryMb, cores / _options.CallCores);
    }

    /// <summary>Turns that hold their files there and are between two steps. Each one needs room for its next step.</summary>
    private static int Turns(Server server) => server.Calls.Values.Count(c => c.Weight == CallWeight.Light && c.Thread is not null);

    private double FreeMemory(Server server) =>
        server.Stats!.MemoryAvailableMb - Math.Max(1024, server.Stats.MemoryTotalMb * 0.08) - Unreported(server) * _options.CallMemoryMb;

    private static int Unreported(Server server) =>
        server.Calls.Values.Count(c => c.Weight == CallWeight.Process && c.StartedAt > server.StatsAt - TimeSpan.FromSeconds(6));

    internal void Release(Server server, long id)
    {
        lock (_gate)
        {
            server.Calls.Remove(id);
            server.LastBusy = _time.GetUtcNow();
        }
        Changed();
    }

    private void Changed()
    {
        TaskCompletionSource signal;
        lock (_gate) (signal, _changed) = (_changed, NewSignal());
        signal.TrySetResult();
    }

    private void Publish(Server server, bool connected)
    {
        try { StatusChanged?.Invoke(Status(server, connected)); }
        catch (Exception ex) when (ex is not OutOfMemoryException) { logger?.LogWarning(ex, "Could not publish a server status"); }
    }

    private ServerStatus Status(Server server, bool connected)
    {
        lock (_gate)
            return new(server.Identity, server.Hello, server.Stats, connected && !server.Draining, server.Calls.Count,
                server.Calls.Values.Select(c => c.Thread).OfType<ThreadId>().Distinct().Count(), server.LastBusy);
    }

    public IReadOnlyList<ServerStatus> Servers()
    {
        Server[] servers;
        lock (_gate) servers = [.. _servers];
        return servers.Select(s => Status(s, true)).ToArray();
    }

    /// <summary>Work that is waiting for room or runs without enough of it, per workspace. Only counts work a server with <paramref name="clis"/> can do.</summary>
    public IReadOnlyList<ServerDemand> Demand(IReadOnlyCollection<NativeCliKind> clis)
    {
        var now = _time.GetUtcNow();
        lock (_gate)
        {
            var squeezed = _servers.SelectMany(s => s.Calls.Values).Where(c => c.Squeezed is not null).Select(c => c.Squeezed!.Value);
            return _waiting.Values.Concat(squeezed).Where(w => w.Cli is not { } cli || clis.Contains(cli)).GroupBy(w => w.Workspace)
                .Select(g => new ServerDemand(g.Key, g.Count(), g.Max(w => now - w.Since))).ToArray();
        }
    }

    /// <summary>While a server is starting, work without any server waits longer instead of failing.</summary>
    public void SetStarting(WorkspaceId workspace, bool starting)
    {
        lock (_gate)
            if (starting) _starting.Add(workspace);
            else _starting.Remove(workspace);
    }

    /// <summary>Takes no more work, so the server can stop once its running calls finish.</summary>
    public bool TryDrainIdle(ServerIdentity identity)
    {
        lock (_gate)
        {
            if (_servers.FirstOrDefault(s => s.Identity == identity) is not { Calls.Count: 0 } server) return false;
            server.Draining = true;
            return true;
        }
    }

    // ---- Shown in the UI ----

    public string? ServerOf(ThreadId thread)
    {
        lock (_gate)
            return (_servers.FirstOrDefault(s => s.Calls.Values.Any(c => c.Thread == thread)) ??
                (_lastServer.TryGetValue(thread.Value, out var last) ? _servers.FirstOrDefault(s => s.Identity.Id == last) : null))
                ?.Identity.Name;
    }

    /// <summary>
    /// A turn holds no call between two steps, but it still belongs to its last server. While a step waits for room it
    /// belongs to none.
    /// </summary>
    public string? NodeOf(ThreadId thread)
    {
        lock (_gate)
        {
            // The model runs where the thread was placed last. A repository call only holds the checkout.
            var server = _servers.LastOrDefault(s => s.Calls.Values.Any(c => c.Thread == thread && c.Weight == CallWeight.Process));
            if (server is null && !_waitingThreads.ContainsValue(thread) && _lastServer.TryGetValue(thread.Value, out var last))
                server = _servers.LastOrDefault(s => s.Identity.Id == last);
            return server is null ? null : NodeId(server.Identity);
        }
    }

    private static string NodeId(ServerIdentity identity) => identity.Managed ? identity.Id : IThreadServers.PairedNode(identity.Id);

    /// <summary>Why Noe cannot start more servers by itself right now.</summary>
    public string? Notice { get; set; }

    public IReadOnlyList<FleetNodeUtilizationDto> Connected(WorkspaceId workspace)
    {
        var now = _time.GetUtcNow();
        // During an update a server is connected twice. The newer program reports the machine, both run threads.
        return Servers().Where(s => s.Identity.Workspace == workspace && s.Stats is not null).GroupBy(s => s.Identity.Id).Select(g =>
        {
            var (identity, hello, stats) = (g.Last().Identity, g.Last().Hello, g.Last().Stats!);
            return new FleetNodeUtilizationDto(NodeId(identity), identity.Name,
                identity.Managed ? "agent 37" : "worker", true, Math.Clamp(stats.CpuPercent, 0, 100),
                stats.MemoryTotalMb - stats.MemoryAvailableMb, stats.MemoryTotalMb, stats.DiskUsedGb, stats.DiskTotalGb,
                stats.Load1m, g.Sum(s => s.Threads), 0, 0, stats.UptimeSeconds, now, $"{hello.Os} {hello.Arch}, {hello.Cores} cores");
        }).ToArray();
    }

    internal async IAsyncEnumerable<ServerFrame> RunCallAsync(Server server, Call call, long id, string type, object body,
        Func<string, CancellationToken, ValueTask<ReadOnlyMemory<byte>?>> blobs, [EnumeratorCancellation] CancellationToken ct)
    {
        call.Blobs = blobs;
        var finished = false;
        try
        {
            try { await server.Link.SendAsync(type, id, body, ct: ct); }
            catch (Exception ex) when (ex is WebSocketException or IOException || ex is OperationCanceledException && !ct.IsCancellationRequested)
            {
                throw new ServerLostException(server.Identity.Name);
            }

            await foreach (var frame in call.Frames.Reader.ReadAllAsync(ct))
            {
                if (frame.Type == ServerProtocol.Fail)
                {
                    finished = true;
                    var failure = frame.Read<CallFailure>();
                    // The agent loop reports model calls together with their turn.
                    if (type != ServerProtocol.Model)
                        logger?.LogWarning("A {Type} call failed ({Kind}). Thread {Thread}, server {Server}: {Reason}", type, failure.Kind, call.Thread, server.Identity.Name, failure.Message);
                    throw new NoeModelException(failure.Kind, failure.Message,
                        failure.RetryAfterSeconds is { } seconds ? TimeSpan.FromSeconds(seconds) : null)
                        { Cause = failure.Cause, ExitCode = failure.ExitCode, ErrorOutput = failure.ErrorOutput, Server = server.Identity.Name };
                }
                if (frame.Type == ServerProtocol.Done) finished = true;
                yield return frame;
                if (finished) yield break;
            }
            throw new ServerLostException(server.Identity.Name);
        }
        finally
        {
            if (!finished && !server.Link.Closed.IsCancellationRequested) _ = CancelAsync(server, id);
        }
    }

    private static async Task CancelAsync(Server server, long id)
    {
        try { await server.Link.SendAsync(ServerProtocol.Cancel, id); }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException) { }
    }
}

internal sealed record ServerStatus(ServerIdentity Identity, WorkerHello Hello, WorkerStats? Stats, bool Online, int Calls,
    int Threads, DateTimeOffset LastBusy);

/// <summary>One placed call. Disposing it frees the room.</summary>
internal sealed class ServerLease(ServerPool pool, ServerPool.Server server, ServerPool.Call call, long id) : IDisposable
{
    private int _released;

    public ServerIdentity Server => server.Identity;

    /// <summary>Frames of the call, ending with <see cref="ServerProtocol.Done"/>.</summary>
    /// <exception cref="ServerLostException">The server went away first. The call can run again elsewhere.</exception>
    public IAsyncEnumerable<ServerFrame> RunAsync(string type, object body,
        Func<string, CancellationToken, ValueTask<ReadOnlyMemory<byte>?>> blobs, CancellationToken ct) =>
        pool.RunCallAsync(server, call, id, type, body, blobs, ct);

    /// <summary>Sends a message into the running call.</summary>
    /// <exception cref="IOException">The server went away.</exception>
    public async Task SendAsync(string type, object body, CancellationToken ct, ReadOnlyMemory<byte> payload = default)
    {
        try { await server.Link.SendAsync(type, id, body, payload, ct); }
        catch (Exception ex) when (ex is WebSocketException || ex is OperationCanceledException && !ct.IsCancellationRequested)
        {
            throw new IOException("Disconnected.", ex);
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _released, 1) == 0) pool.Release(server, id);
    }
}
