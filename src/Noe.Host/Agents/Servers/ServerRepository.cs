using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using Noe.Contracts.Ui;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Servers;

/// <summary>No server can hold the repository of this turn. Nothing was changed.</summary>
internal sealed class RepositoryUnavailableException(string message, Exception? inner = null) : Exception(message, inner);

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
/// A thread stays on one server for as long as that server holds unpublished work of it.
/// </summary>
internal sealed partial class ServerRepository : IAsyncDisposable
{
    private const string Lost = "The server disconnected. File and repository tools are unavailable for the rest of this turn.";
    private static readonly TimeSpan OpenTimeout = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan CloseTimeout = TimeSpan.FromSeconds(30);

    private sealed record OptIn(string? Workspace, string? Project);

    private readonly ServerLease _lease;
    private readonly NoeToolContext _context;
    private readonly IReadOnlyCollection<string> _secrets;
    private readonly string _note;
    private readonly Channel<RepositoryMessage> _incoming = Channel.CreateUnbounded<RepositoryMessage>(new() { SingleReader = true });
    private readonly CancellationTokenSource _life = new();
    private readonly SemaphoreSlim _gate = new(1, 1);
    private Task _pump = Task.CompletedTask;
    private bool _broken;

    private ServerRepository(ServerLease lease, NoeToolContext context, IReadOnlyCollection<string> secrets, string note) =>
        (_lease, _context, _secrets, _note) = (lease, context, secrets, note);

    public string Directory { get; private set; } = "";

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
        var repository = new ServerRepository(
            await pool.AcquireRepositoryAsync(context.Workspace, context.Project, context.Thread, home, ct), context, secrets, note);
        try
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
            limit.CancelAfter(OpenTimeout);
            repository._pump = repository.PumpAsync(new("begin")
            {
                Workspace = context.Workspace.Value, Project = context.Project.Value, Thread = context.Thread.Value,
                Flag = context.AllowWrites, Scope = scope?.ToArray(),
            });
            var ready = await repository.ReceiveAsync(limit.Token);
            if (ready is { Op: "refused", Flag: true })
            {
                repository._broken = true;
                await repository.DisposeAsync();
                return null;
            }
            if (ready is not { Op: "ready", Text: { Length: > 0 } directory })
                throw new RepositoryUnavailableException(ready.Text ?? "The server gave an unexpected answer.");
            (repository.Directory, repository.CanPublish) = (directory, ready.Flag);
            System.IO.Directory.CreateDirectory(Path.GetDirectoryName(note)!);
            await File.WriteAllTextAsync(note, repository._lease.Server.Id, CancellationToken.None);
            return repository;
        }
        catch (Exception ex)
        {
            repository._broken = true;
            await repository.DisposeAsync();
            if (ex is IOException || ex is OperationCanceledException && !ct.IsCancellationRequested)
                throw new RepositoryUnavailableException($"{repository._lease.Server.Name} did not open the repository.", ex);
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
            return await ExchangeAsync(new("tool") { Name = name, Text = arguments }, ct) is { Op: "result" } result
                ? new(result.Text ?? "", result.Flag) : throw new IOException("Unexpected answer.");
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
        try { return (await ExchangeAsync(new("publish-remaining"), ct)).Text; }
        catch (IOException)
        {
            _broken = true;
            return $"{_lease.Server.Name} disconnected before the remaining edits were published. They are kept there for the next turn.";
        }
    }

    /// <summary>Send one request and answer the server's questions until its result arrives.</summary>
    private async Task<RepositoryMessage> ExchangeAsync(RepositoryMessage request, CancellationToken ct)
    {
        await _gate.WaitAsync(ct);
        try
        {
            if (_broken) throw new IOException("Disconnected.");
            await _lease.SendAsync(ServerProtocol.Pipe, request, ct);
            return await ReceiveAsync(ct, steerable: request.Name == "repo_status");
        }
        catch (OperationCanceledException)
        {
            // The server may still be answering, so this call is out of step.
            _broken = true;
            throw;
        }
        finally { _gate.Release(); }
    }

    private async Task<RepositoryMessage> ReceiveAsync(CancellationToken ct, bool steerable = false)
    {
        try
        {
            while (true)
            {
                var reading = _incoming.Reader.ReadAsync(ct).AsTask();
                // Only a wait for CI lasts long. A message from the user ends it.
                while (steerable && !reading.IsCompleted)
                {
                    await Task.WhenAny(reading, Task.Delay(500, ct));
                    if (reading.IsCompleted || !HasSteering()) continue;
                    steerable = false;
                    await _lease.SendAsync(ServerProtocol.Pipe, new RepositoryMessage("steer"), ct);
                }
                var message = await reading;
                if (message.Op != "ask") return message;
                await _lease.SendAsync(ServerProtocol.Pipe, await AnswerAsync(message, ct), ct);
            }
        }
        catch (ChannelClosedException ex) { throw new IOException("Disconnected.", ex); }
    }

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
            if (_broken) return;
            using var limit = new CancellationTokenSource(CloseTimeout);
            // The flag says that the server still holds work of this thread.
            if (await ExchangeAsync(new("end"), limit.Token) is { Op: "result", Flag: false }) File.Delete(_note);
        }
        catch (Exception ex) when (ex is IOException or OperationCanceledException or UnauthorizedAccessException) { }
        finally
        {
            await _life.CancelAsync();
            await _pump;
            _lease.Dispose();
            _life.Dispose();
        }
    }

    // A thread's name becomes a file name.
    [GeneratedRegex(@"\A[A-Za-z0-9][A-Za-z0-9_-]{0,127}\z")]
    private static partial Regex SafeName();
}

/// <summary>
/// The server's end. The machine decides by itself which projects it publishes, through <c>projects.json</c> in
/// <paramref name="folder"/>. It keeps their clones there and pushes with its own Git sign-in.
/// </summary>
internal sealed class WorkerRepositories(string? folder)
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
                await send(new("refused") { Flag = deployment is null, Text = "The repository could not be fetched on this server." }, turn.Token);
                return;
            }
            deployment.HasSteering = () => link.Steered;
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
