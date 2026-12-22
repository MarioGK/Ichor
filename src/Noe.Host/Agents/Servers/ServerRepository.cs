using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using Noe.Contracts.Ui;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Servers;

/// <summary>No server can hold the repository of this turn. Nothing was changed.</summary>
internal sealed class RepositoryUnavailableException(string message, Exception? inner = null) : Exception(message, inner)
{
    /// <summary>A server was there but did not open it this time. A worker update or a busy machine can cause that.</summary>
    public bool Retry { get; init; }
}

/// <summary>One message about a turn's repository. It travels in both directions while the call runs.</summary>
internal sealed record RepositoryMessage(string Op)
{
    public string? Name { get; init; }
    public string? Text { get; init; }
    public bool Flag { get; init; }
    public WorkspaceRole? Role { get; init; }
    public string? Workspace { get; init; }
    public string? Project { get; init; }
    public string? Thread { get; init; }
    public string[]? Scope { get; init; }
}

/// <summary>
/// The coordinator's end of one turn in a project that publishes itself. The thread's worktree, Git and the push live on a
/// connected server. Sign-ins, permission checks and the credential list stay here, and the server asks about them.
/// A project opts in through <c>auto-deploy.json</c>. Its files are then never changed on the coordinator.
/// A thread stays on one server for as long as that server holds unpublished work of it. When the connection to it is lost,
/// the turn waits for it to come back and goes on with the same worktree.
/// </summary>
internal sealed partial class ServerRepository : IAsyncDisposable
{
    private const string Lost = "The server disconnected and did not come back. File and repository tools are unavailable for the rest of this turn. " +
        "Your edits are kept there for the next turn.";
    private const string Unknown = "The server disconnected during this call and is connected again. The change may or may not have been made. " +
        "Read the file, then continue.";
    private const int MaxReconnects = 3;
    private const int MaxOpens = 3;
    private static readonly TimeSpan OpenTimeout = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan CloseTimeout = TimeSpan.FromSeconds(30);

    private sealed record OptIn(string? Workspace, string? Project);

    private readonly ServerPool _pool;
    private readonly RepositoryMessage _begin;
    private readonly NoeToolContext _context;
    private readonly IReadOnlyCollection<string> _secrets;
    private readonly string _note;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private Connection _connection = null!;
    private bool _broken;

    private ServerRepository(ServerPool pool, RepositoryMessage begin, NoeToolContext context, IReadOnlyCollection<string> secrets, string note) =>
        (_pool, _begin, _context, _secrets, _note) = (pool, begin, context, secrets, note);

    /// <summary>The call that keeps the repository open on one server.</summary>
    private sealed class Connection : IAsyncDisposable
    {
        private readonly CancellationTokenSource _life = new();
        private readonly Channel<RepositoryMessage> _incoming = Channel.CreateUnbounded<RepositoryMessage>(new() { SingleReader = true });
        private readonly ServerLease _lease;
        private readonly Task _pump;
        private int _disposed;

        public Connection(ServerLease lease, RepositoryMessage begin)
        {
            _lease = lease;
            _pump = PumpAsync(begin);
        }

        public ServerIdentity Server => _lease.Server;

        public ChannelReader<RepositoryMessage> Incoming => _incoming.Reader;

        public Task SendAsync(RepositoryMessage message, CancellationToken ct) => _lease.SendAsync(ServerProtocol.Pipe, message, ct);

        private async Task PumpAsync(RepositoryMessage begin)
        {
            Exception? error = null;
            try
            {
                await foreach (var frame in _lease.RunAsync(ServerProtocol.Repository, begin, static (_, _) => default, _life.Token))
                    if (frame.Type == ServerProtocol.Pipe) _incoming.Writer.TryWrite(frame.Read<RepositoryMessage>());
            }
            catch (Exception ex) when (ex is ServerLostException or NoeModelException or OperationCanceledException or JsonException or InvalidDataException)
            {
                error = ex;
            }
            _incoming.Writer.TryComplete(error);
        }

        public async ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
            await _life.CancelAsync();
            await _pump;
            _lease.Dispose();
            _life.Dispose();
        }
    }

    public string Directory { get; private set; } = "";

    /// <summary>The server that holds the worktree.</summary>
    public ServerIdentity Server => _connection.Server;

    public bool CanPublish { get; private set; }

    internal Func<bool> HasSteering { get; set; } = static () => false;

    internal static bool Handles(string tool) => tool is "read_file" or "list_files" or "search" or "write_file" or
        "edit_file" or "delete_file" or "repo_status" or "repo_publish";

    /// <summary>Opens the project on a server. Null when it does not publish itself, or not for this viewer.</summary>
    internal static async Task<ServerRepository?> OpenAsync(ServerPool pool, string dataDir, NoeToolContext context,
        IReadOnlyList<string>? scope, IReadOnlyCollection<string> secrets, CancellationToken ct)
    {
        if (!await PublishesAsync(dataDir, context, ct)) return null;
        if (!SafeName().IsMatch(context.Thread.Value)) throw new RepositoryUnavailableException("The thread cannot have a worktree.");
        var note = Path.Combine(dataDir, "agent-repositories", context.Thread.Value);
        var home = File.Exists(note) ? (await File.ReadAllTextAsync(note, ct)).Trim() : null;
        var repository = new ServerRepository(pool, new("begin")
        {
            Workspace = context.Workspace.Value, Project = context.Project.Value, Thread = context.Thread.Value,
            Flag = context.AllowWrites, Scope = scope?.ToArray(),
        }, context, secrets, note);
        for (var attempt = 1; ; attempt++)
        {
            try { return await repository.ConnectAsync(home, ct) ? repository : null; }
            // Nothing ran yet, so opening it again is safe.
            catch (RepositoryUnavailableException ex) when (ex.Retry && attempt < MaxOpens) { await Task.Delay(TimeSpan.FromSeconds(2 * attempt), ct); }
        }
    }

    /// <summary>Opens the thread's worktree. False when the server says that this viewer may not work in it.</summary>
    /// <exception cref="RepositoryUnavailableException">The server did not connect or could not open it.</exception>
    private async Task<bool> ConnectAsync(string? home, CancellationToken ct)
    {
        var connection = new Connection(await _pool.AcquireRepositoryAsync(_context.Workspace, _context.Project, _context.Thread, home, ct), _begin);
        try
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
            limit.CancelAfter(OpenTimeout);
            var ready = await ReceiveAsync(connection, limit.Token);
            if (ready is { Op: "refused", Flag: true })
            {
                await connection.DisposeAsync();
                return false;
            }
            if (ready is not { Op: "ready", Text: { Length: > 0 } directory })
                throw new RepositoryUnavailableException(ready.Text ?? "The server gave an unexpected answer.") { Retry = true };
            System.IO.Directory.CreateDirectory(Path.GetDirectoryName(_note)!);
            await File.WriteAllTextAsync(_note, connection.Server.Id, CancellationToken.None);
            (_connection, Directory, CanPublish) = (connection, directory, ready.Flag);
            return true;
        }
        catch (Exception ex)
        {
            await connection.DisposeAsync();
            if (ex is IOException || ex is OperationCanceledException && !ct.IsCancellationRequested)
                throw new RepositoryUnavailableException($"{connection.Server.Name} did not open the repository.", ex) { Retry = ex is IOException };
            throw;
        }
    }

    private static async Task<bool> PublishesAsync(string dataDir, NoeToolContext context, CancellationToken ct)
    {
        var path = Path.Combine(dataDir, "auto-deploy.json");
        if (!File.Exists(path)) return false;
        try
        {
            var project = JsonSerializer.Deserialize<OptIn>(await File.ReadAllTextAsync(path, ct), JsonSerializerOptions.Web);
            return project?.Workspace == context.Workspace.Value && project.Project == context.Project.Value;
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            // Unknown is not "no": that would let the turn edit the coordinator's checkout.
            throw new RepositoryUnavailableException("auto-deploy.json cannot be read.", ex);
        }
    }

    /// <summary>Run one file or repository tool on the server.</summary>
    public async Task<NoeToolResult> CallAsync(string name, string arguments, CancellationToken ct)
    {
        try
        {
            // The other tools give the same result when they run twice. Publishing again finds the pushed commit on main.
            var result = await ExchangeAsync(new("tool") { Name = name, Text = arguments }, ct, repeat: name is not ("edit_file" or "delete_file"));
            return result switch
            {
                null => new(Unknown, true),
                { Op: "result" } => new(result.Text ?? "", result.Flag),
                _ => throw new IOException("Unexpected answer."),
            };
        }
        catch (IOException)
        {
            _broken = true;
            return new(Lost, true);
        }
    }

    /// <summary>Publish what a successful turn left behind. Null when there is nothing to report.</summary>
    public async Task<string?> PublishRemainingAsync(CancellationToken ct)
    {
        if (!CanPublish) return null;
        try { return (await ExchangeAsync(new("publish-remaining"), ct))!.Text; }
        catch (IOException)
        {
            _broken = true;
            return $"{_connection.Server.Name} disconnected before the remaining edits were published. They are kept there for the next turn.";
        }
    }

    /// <summary>
    /// Send one request and answer the server's questions until its result arrives. When the connection is lost, the server
    /// gets time to come back. The request is then sent again, or the result is null if it must not run twice.
    /// </summary>
    /// <exception cref="IOException">The server did not come back.</exception>
    private async Task<RepositoryMessage?> ExchangeAsync(RepositoryMessage request, CancellationToken ct, bool repeat = true)
    {
        await _gate.WaitAsync(ct);
        try
        {
            if (_broken) throw new IOException("Disconnected.");
            for (var attempt = 0; ; attempt++)
            {
                // The connection can be lost between two calls. The server never saw this request then.
                var sent = false;
                try
                {
                    if (_connection.Incoming.Completion.IsCompleted) throw new IOException("Disconnected.");
                    sent = true;
                    await _connection.SendAsync(request, ct);
                    return await ReceiveAsync(_connection, ct, steerable: request.Name == "repo_status");
                }
                catch (IOException) when (attempt < MaxReconnects)
                {
                    await ReconnectAsync(ct);
                    if (sent && !repeat) return null;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // The server may still be answering, so this call is out of step.
            _broken = true;
            throw;
        }
        finally { _gate.Release(); }
    }

    /// <summary>Only this server has the thread's edits.</summary>
    private async Task ReconnectAsync(CancellationToken ct)
    {
        var home = _connection.Server.Id;
        await _connection.DisposeAsync();
        using var open = CancellationTokenSource.CreateLinkedTokenSource(ct, _pool.Closing);
        try
        {
            if (!await ConnectAsync(home, open.Token)) throw new IOException("The run lost its access.");
        }
        catch (RepositoryUnavailableException ex) { throw new IOException("Disconnected.", ex); }
    }

    private async Task<RepositoryMessage> ReceiveAsync(Connection connection, CancellationToken ct, bool steerable = false)
    {
        try
        {
            while (true)
            {
                var reading = connection.Incoming.ReadAsync(ct).AsTask();
                // Only a wait for CI lasts long. A message from the user ends it.
                while (steerable && !reading.IsCompleted)
                {
                    await Task.WhenAny(reading, Task.Delay(500, ct));
                    if (reading.IsCompleted || !HasSteering()) continue;
                    steerable = false;
                    await connection.SendAsync(new("steer"), ct);
                }
                var message = await reading;
                if (message.Op != "ask") return message;
                await connection.SendAsync(await AnswerAsync(message, ct), ct);
            }
        }
        catch (ChannelClosedException ex) { throw new IOException("Disconnected.", ex); }
    }

    private async Task<RepositoryMessage> AnswerAsync(RepositoryMessage question, CancellationToken ct)
    {
        var no = new RepositoryMessage("answer");
        try
        {
            switch (question.Name)
            {
                case "viewer":
                    return await _context.AuthorizeAsync(ct) is { } viewer && viewer.WorkspaceId == _context.Workspace
                        ? no with { Flag = true, Role = viewer.Role } : no;
                case "write":
                    if (!_context.AllowWrites) return no;
                    await _context.RequireWriteAsync(ct);
                    return no with { Flag = true };
                case "credential":
                    return no with { Flag = _secrets.Any(s => s.Length >= 6 && question.Text?.Contains(s, StringComparison.Ordinal) != false) };
                default:
                    return no;
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            // The authority check refuses by throwing.
            return no;
        }
    }

    public async ValueTask DisposeAsync()
    {
        try
        {
            // Nothing is left to do that is worth waiting for a lost server.
            if (_broken || _connection.Incoming.Completion.IsCompleted) return;
            using var limit = new CancellationTokenSource(CloseTimeout);
            await _connection.SendAsync(new("end"), limit.Token);
            // The flag says that the server still holds work of this thread.
            if (await ReceiveAsync(_connection, limit.Token) is { Op: "result", Flag: false }) File.Delete(_note);
        }
        catch (Exception ex) when (ex is IOException or OperationCanceledException or UnauthorizedAccessException) { }
        finally { await _connection.DisposeAsync(); }
    }

    // A thread's name becomes a file name.
    [GeneratedRegex(@"\A[A-Za-z0-9][A-Za-z0-9_-]{0,127}\z")]
    private static partial Regex SafeName();
}

/// <summary>
/// The server's end. The machine decides by itself which projects it publishes, through <c>projects.json</c> in
/// <paramref name="folder"/>. It keeps their clones there and pushes with its own Git sign-in.
/// </summary>
internal sealed class WorkerRepositories(string? folder, WorkerShell shell)
{
    /// <summary>The projects this machine may publish. Read again for each connection and each turn.</summary>
    public IReadOnlyList<PublishedProject> Projects()
    {
        if (folder is null) return [];
        try
        {
            return JsonSerializer.Deserialize<PublishedProject[]>(File.ReadAllText(Path.Combine(folder, "projects.json")), JsonSerializerOptions.Web) ?? [];
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException) { return []; }
    }

    /// <summary>Serves one turn until the coordinator ends it.</summary>
    public async Task ServeAsync(RepositoryMessage begin, ChannelReader<RepositoryMessage> input,
        Func<RepositoryMessage, CancellationToken, Task> send, CancellationToken ct)
    {
        using var turn = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var link = new Link(send);
        var requests = Channel.CreateUnbounded<RepositoryMessage>();
        var pump = PumpAsync();
        BotAutoDeploy? deployment = null;
        try
        {
            if (folder is null || begin is not { Workspace: { } workspace, Project: { } project, Thread: { } thread } ||
                Projects().FirstOrDefault(p => p.Workspace == workspace && p.Project == project) is not { } target)
            {
                await send(new("refused") { Text = "This server does not publish the project." }, turn.Token);
                return;
            }

            async Task RequireWriteAsync(CancellationToken token)
            {
                if (!(await link.AskAsync("write", null, token)).Flag) throw new InvalidOperationException("The run lost its write authority.");
            }
            var context = new NoeToolContext(new(workspace), new(project), new(thread), begin.Flag,
                async token => await link.AskAsync("viewer", null, token) is { Flag: true, Role: { } role }
                    ? new ViewerContext(new("server"), "Server", "server", new(workspace), role) : null,
                RequireWriteAsync);
            deployment = await BotAutoDeploy.BeginAsync(folder, target, context, turn.Token);
            if (deployment is not { IsReady: true })
            {
                // Without an owner there is no worktree, and the coordinator handles the turn like any other project's.
                await send(new("refused") { Flag = deployment is null, Text = $"The repository could not be opened on this server. {deployment?.Problem}" }, turn.Token);
                return;
            }
            deployment.HasSteering = () => link.Steered;
            deployment.IsBusy = () => shell.IsBusy(thread);
            deployment.HoldsCredential = async (text, token) => (await link.AskAsync("credential", text, token)).Flag;

            var tools = new NoeAgentTools(NoOpSecretRedactor.Instance);
            var authority = new NoeToolAuthority(deployment.WorkDirectory, begin.Flag, RequireWriteAsync, [], begin.Scope)
                { Deployment = deployment };
            await send(new("ready") { Text = authority.Root, Flag = deployment.CanPublish }, turn.Token);

            await foreach (var request in requests.Reader.ReadAllAsync(turn.Token))
            {
                switch (request)
                {
                    case { Op: "tool", Name: { } name } when ServerRepository.Handles(name):
                        var result = await tools.ExecuteAsync(authority, name, request.Text ?? "{}", turn.Token);
                        await send(new("result") { Text = result.Content, Flag = result.IsError }, turn.Token);
                        break;
                    case { Op: "publish-remaining" }:
                        await send(new("result") { Text = await deployment.PublishRemainingAsync([], turn.Token) }, turn.Token);
                        break;
                    case { Op: "end" }:
                        await deployment.DisposeAsync();
                        var holds = deployment.HoldsWork;
                        deployment = null;
                        await send(new("result") { Flag = holds }, turn.Token);
                        return;
                    default:
                        await send(new("result") { Text = "Unknown request.", Flag = true }, turn.Token);
                        break;
                }
            }
        }
        finally
        {
            if (deployment is not null) await deployment.DisposeAsync();
            await turn.CancelAsync();
            await pump;
        }

        async Task PumpAsync()
        {
            try
            {
                await foreach (var message in input.ReadAllAsync(turn.Token))
                {
                    if (message.Op == "answer") link.Answer(message);
                    else if (message.Op == "steer") link.Steered = true;
                    else
                    {
                        link.Steered = false;
                        requests.Writer.TryWrite(message);
                    }
                }
            }
            catch (OperationCanceledException) { }
        }
    }

    /// <summary>Questions go out one at a time, inside a request of the coordinator.</summary>
    private sealed class Link(Func<RepositoryMessage, CancellationToken, Task> send)
    {
        private TaskCompletionSource<RepositoryMessage>? _question;

        public volatile bool Steered;

        public async Task<RepositoryMessage> AskAsync(string name, string? text, CancellationToken ct)
        {
            var question = new TaskCompletionSource<RepositoryMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
            Volatile.Write(ref _question, question);
            await send(new("ask") { Name = name, Text = text }, ct);
            return await question.Task.WaitAsync(ct);
        }

        public void Answer(RepositoryMessage message) => Interlocked.Exchange(ref _question, null)?.TrySetResult(message);
    }
}
