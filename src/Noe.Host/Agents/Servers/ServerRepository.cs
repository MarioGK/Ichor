using System.Text.Json;
using System.Text.RegularExpressions;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// The coordinator's end of one turn's files. They live on a connected server, with Git and every file tool. Sign-ins,
/// permission checks and the credential list stay here, and the server asks about them.
/// <para>A project that publishes itself opts in through <c>auto-deploy.json</c>. Each thread has its own worktree there and
/// stays on that server for as long as it holds unpublished work. When the connection is lost, the turn waits for it.</para>
/// <para>In every other project all threads share one checkout. After each step this host has a copy of it, see
/// <see cref="ProjectCheckouts"/>. When the server stays away, the turn goes on with that copy on another one.</para>
/// </summary>
internal sealed partial class ServerRepository : IAsyncDisposable
{
    private const string Lost = "The server disconnected and did not come back. File and repository tools are unavailable for the rest of this turn. " +
        "Your edits are kept there for the next turn.";
    private const string LostFiles = "The server disconnected and no other server could take over. File tools are unavailable for the rest of this turn. " +
        "Noe has the project files as they were after your last completed step.";
    private const string Unknown = "The server disconnected during this call and is connected again. The change may or may not have been made. " +
        "Read the file, then continue.";
    private const int MaxReconnects = 3;
    private const int MaxOpens = 3;
    private static readonly TimeSpan OpenTimeout = TimeSpan.FromMinutes(5);

    /// <summary>The first time all files have to be sent.</summary>
    private static readonly TimeSpan CheckoutTimeout = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan CloseTimeout = TimeSpan.FromSeconds(30);

    private sealed record OptIn(string? Workspace, string? Project);

    private readonly ServerPool _pool;
    private readonly RepositoryMessage _begin;
    private readonly NoeToolContext _context;
    private readonly IReadOnlyCollection<string> _secrets;
    private readonly string _note;
    private readonly ProjectCheckouts? _checkouts;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private RepositoryConnection _connection = null!;
    private bool _broken;

    /// <summary>What the model has to know since the files are on another server.</summary>
    private string? _moved;

    private ServerRepository(ServerPool pool, RepositoryMessage begin, NoeToolContext context, IReadOnlyCollection<string> secrets, string note, ProjectCheckouts? checkouts) =>
        (_pool, _begin, _context, _secrets, _note, _checkouts) = (pool, begin, context, secrets, note, checkouts);

    public string Directory { get; private set; } = "";

    /// <summary>The server that holds the files.</summary>
    public ServerIdentity Server => _connection.Server;

    /// <summary>The thread has its own worktree, and its work goes to main from there.</summary>
    public bool Publishes => _checkouts is null;

    /// <summary>The other repositories of the project, relative to the working directory.</summary>
    public IReadOnlyList<string> Siblings { get; private set; } = [];

    public bool CanPublish { get; private set; }

    internal Func<bool> HasSteering { get; set; } = static () => false;

    internal static bool Handles(string tool) => tool is "read_file" or "list_files" or "search" or "write_file" or
        "edit_file" or "delete_file" or "repo_status" or "repo_publish";

    /// <summary>Opens the files of the thread's project on a server.</summary>
    /// <param name="checkouts">Null opens only a project that publishes itself.</param>
    /// <returns>Null when there is nothing that this viewer may open.</returns>
    internal static async Task<ServerRepository?> OpenAsync(ServerPool pool, ProjectCheckouts? checkouts, string dataDir, NoeToolContext context,
        IReadOnlyList<string>? scope, IReadOnlyCollection<string> secrets, CancellationToken ct)
    {
        if (!SafeName().IsMatch(context.Thread.Value)) throw new RepositoryUnavailableException("The thread cannot have a worktree.");
        // Only an owner may leave edits in a worktree that is published. Everybody else works in the shared checkout.
        return (await PublishesAsync(dataDir, context.Workspace, context.Project, ct) ? await OpenAsync(null) : null) ?? (checkouts is null ? null : await OpenAsync(checkouts));

        async Task<ServerRepository?> OpenAsync(ProjectCheckouts? shared)
        {
            var note = Path.Combine(dataDir, "agent-repositories", context.Thread.Value);
            var home = File.Exists(note) ? (await File.ReadAllTextAsync(note, ct)).Trim() : null;
            var repository = new ServerRepository(pool, new("begin")
            {
                Workspace = context.Workspace.Value, Project = context.Project.Value, Thread = context.Thread.Value,
                Flag = context.AllowWrites, Scope = scope?.ToArray(),
            }, context, secrets, note, shared);
            for (var attempt = 1; ; attempt++)
            {
                try { return await repository.ConnectAsync(home, ct) ? repository : null; }
                // Nothing ran yet, so opening it again is safe.
                catch (RepositoryUnavailableException ex) when (ex.Retry && attempt < MaxOpens) { await Task.Delay(TimeSpan.FromSeconds(2 * attempt), ct); }
            }
        }
    }

    /// <summary>Opens the thread's worktree. False when the server says that this viewer may not work in it.</summary>
    /// <exception cref="RepositoryUnavailableException">The server did not connect or could not open it.</exception>
    private async Task<bool> ConnectAsync(string? home, CancellationToken ct)
    {
        var files = _checkouts is null ? null : await _checkouts.PlaceAsync(_context.Workspace, _context.Project, _context.Thread, ct);
        var connection = new RepositoryConnection(files?.Lease ?? await _pool.AcquireRepositoryAsync(_context.Workspace, _context.Project, _context.Thread, home, ct),
            _begin with { Checkout = files?.Request }, files);
        try
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
            limit.CancelAfter(files is null ? OpenTimeout : CheckoutTimeout);
            var ready = await ReceiveAsync(connection, limit.Token);
            if (ready is { Op: "refused", Flag: true })
            {
                await connection.DisposeAsync();
                return false;
            }
            if (ready is not { Op: "ready", Text: { Length: > 0 } directory })
                throw new RepositoryUnavailableException(ready.Text ?? "The server gave an unexpected answer.") { Retry = true };
            if (files is not null)
            {
                await files.ReadyAsync();
                Siblings = files.Request.Repositories.Skip(1).Select(r => "../" + r.Folder).ToArray();
            }
            else
            {
                System.IO.Directory.CreateDirectory(Path.GetDirectoryName(_note)!);
                await File.WriteAllTextAsync(_note, connection.Server.Id, CancellationToken.None);
            }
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

    /// <summary>The project publishes itself, so each thread has a worktree of its own.</summary>
    internal static async Task<bool> PublishesAsync(string dataDir, WorkspaceId workspace, ProjectId project, CancellationToken ct)
    {
        var path = Path.Combine(dataDir, "auto-deploy.json");
        if (!File.Exists(path)) return false;
        try
        {
            var target = JsonSerializer.Deserialize<OptIn>(await File.ReadAllTextAsync(path, ct), JsonSerializerOptions.Web);
            return target?.Workspace == workspace.Value && target.Project == project.Value;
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
                null => new(Moved(Unknown), true),
                { Op: "result" } => new(Moved(result.Text ?? ""), result.Flag),
                _ => throw new IOException("Unexpected answer."),
            };
        }
        catch (IOException)
        {
            _broken = true;
            return new(Publishes ? Lost : LostFiles, true);
        }
    }

    private string Moved(string text) => Interlocked.Exchange(ref _moved, null) is { } moved ? moved + "\n\n" + text : text;

    /// <summary>Copies what a command changed. Null, or what the model has to know.</summary>
    public async Task<string?> SaveAsync(CancellationToken ct)
    {
        if (Publishes) return null;
        try { return Moved((await ExchangeAsync(new("save"), ct))!.Text ?? "") is { Length: > 0 } text ? text.Trim() : null; }
        catch (IOException)
        {
            _broken = true;
            return LostFiles;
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
                    if (_connection.IsLost) throw new IOException("Disconnected.");
                    sent = true;
                    await _connection.SendAsync(request, ct);
                    var answer = await ReceiveAsync(_connection, ct, steerable: request.Name == "repo_status");
                    return answer.Op == "moved" ? throw new IOException("The project is on another server now.") : answer;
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

    /// <summary>Only its server has the edits of a thread with a worktree. Shared files can move.</summary>
    private async Task ReconnectAsync(CancellationToken ct)
    {
        var (home, name) = (_connection.Server.Id, _connection.Server.Name);
        await _connection.DisposeAsync();
        using var open = CancellationTokenSource.CreateLinkedTokenSource(ct, _pool.Closing);
        try
        {
            if (!await ConnectAsync(home, open.Token)) throw new IOException("The run lost its access.");
            if (_connection.Server.Id != home)
                _moved = $"{name} disconnected and did not come back. The project files are now on {_connection.Server.Name} in {Directory}, as they were after the last completed step. " +
                    $"Commands that ran on {name} are lost, and so are changes that were not saved yet. Check the files before you continue.";
        }
        catch (RepositoryUnavailableException ex) { throw new IOException("Disconnected.", ex); }
    }

    private async Task<RepositoryMessage> ReceiveAsync(RepositoryConnection connection, CancellationToken ct, bool steerable = false)
    {
        var receiving = connection.ReceiveAsync(ct, AnswerAsync);
        // Only a wait for CI lasts long. A message from the user ends it.
        while (steerable && await Task.WhenAny(receiving, Task.Delay(500, ct)) != receiving)
        {
            if (!HasSteering()) continue;
            steerable = false;
            await connection.SendAsync(new("steer"), ct);
        }
        return await receiving;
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
            if (_broken || _connection.IsLost) return;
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
