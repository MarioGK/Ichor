using System.Net.WebSockets;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Features.Projects;
using Noe.Web.Pty;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// The panels of a person and the server that has the project's files. Each action is one short call. A person does not wait
/// long, and looking at a project never moves its files.
/// </summary>
internal sealed class ServerProjects(ServerPool pool, ProjectCheckouts checkouts, string dataDir,
    Func<WorkspaceId, ProjectId, IReadOnlyList<ProjectRepoSummary>> repositories, ILogger<ServerProjects>? logger = null) : IProjectServer, IProjectTerminals
{
    private static readonly TimeSpan ServerPatience = TimeSpan.FromSeconds(5), OpenPatience = TimeSpan.FromSeconds(10), ReadPatience = TimeSpan.FromSeconds(45),
        WritePatience = TimeSpan.FromMinutes(5), PreparePatience = TimeSpan.FromMinutes(30), LeavePatience = TimeSpan.FromSeconds(20);

    public bool HasFiles(WorkspaceId workspace, ProjectId project) => checkouts.Knows(project) || repositories(workspace, project).Count > 0;

    public async Task<T?> CallAsync<T>(WorkspaceId workspace, ProjectId project, ProjectCall call, CancellationToken ct)
    {
        // Not worth bringing a whole project to a server for.
        if (call.Operation is ProjectOperation.Icon or ProjectOperation.Origin && !checkouts.Knows(project) && !await PublishesAsync(workspace, project, ct))
            return default;
        await using var connection = await OpenAsync(workspace, project, call.Thread, ct);
        // An action that changes files is finished, also when the page is closed.
        var answer = await AskAsync(connection, new("call") { Call = call }, call.Writes ? WritePatience : ReadPatience, call.Writes ? CancellationToken.None : ct);
        return JsonSerializer.Deserialize<T>(answer.Payload.Span, ServerProtocol.Json);
    }

    /// <exception cref="ProjectUnavailableException">The server did not do it.</exception>
    private static async Task<RepositoryMessage> AskAsync(RepositoryConnection connection, RepositoryMessage request, TimeSpan patience, CancellationToken ct)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(patience);
        try
        {
            await connection.SendAsync(request, limit.Token);
            var answer = await connection.ReceiveAsync(limit.Token);
            return answer switch
            {
                { Op: "result", Flag: true } or { Op: "opened" } => answer,
                { Op: "moved" } => throw new ProjectUnavailableException("The project has just moved to another server. Try again."),
                _ => throw new ProjectUnavailableException(answer.Text ?? "The server could not do it."),
            };
        }
        catch (Exception ex) when (ex is IOException or WebSocketException) { throw new ProjectUnavailableException($"{connection.Server.Name} disconnected. Try again.", ex); }
        catch (OperationCanceledException ex) when (!ct.IsCancellationRequested) { throw new ProjectUnavailableException($"{connection.Server.Name} did not answer in time.", ex); }
    }

    private Task<bool> PublishesAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct) =>
        ServerRepository.PublishesAsync(dataDir, workspace, project, ct);

    private async Task<RepositoryConnection> OpenAsync(WorkspaceId workspace, ProjectId project, ThreadId? thread, CancellationToken ct)
    {
        var opening = ConnectAsync(workspace, project, thread);
        if (await Task.WhenAny(opening, Task.Delay(OpenPatience, ct)) == opening) return await opening;
        // It goes on. The first time, a server needs all files.
        _ = FinishAsync();
        ct.ThrowIfCancellationRequested();
        throw new ProjectUnavailableException(ProjectCheckouts.BeingPrepared);

        async Task FinishAsync()
        {
            try { await (await opening).DisposeAsync(); }
            catch (Exception ex) when (ex is not OutOfMemoryException) { logger?.LogWarning(ex, "The files of project {Project} could not be prepared", project); }
        }
    }

    private async Task<RepositoryConnection> ConnectAsync(WorkspaceId workspace, ProjectId project, ThreadId? thread)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(pool.Closing);
        limit.CancelAfter(PreparePatience);
        try
        {
            var files = await PublishesAsync(workspace, project, limit.Token) ? null : await checkouts.PlaceAsync(workspace, project, null, limit.Token, ServerPatience);
            // A thread's own files are only on the server that it worked on.
            var note = Path.Combine(dataDir, "agent-repositories", thread?.Value ?? "none");
            var home = File.Exists(note) ? (await File.ReadAllTextAsync(note, limit.Token)).Trim() : null;
            var connection = new RepositoryConnection(files?.Lease ?? await pool.AcquireRepositoryAsync(workspace, project, null, home, limit.Token, ServerPatience), new("panel")
            {
                Workspace = workspace.Value, Project = project.Value, Name = repositories(workspace, project).FirstOrDefault()?.Alias, Checkout = files?.Request,
            }, files);
            try
            {
                var ready = await connection.ReceiveAsync(limit.Token);
                if (ready.Op != "ready") throw new ProjectUnavailableException(ready.Text ?? "The server could not open the project files.");
                if (files is not null) await files.ReadyAsync();
                connection.Directory = ready.Text;
                return connection;
            }
            catch
            {
                await connection.DisposeAsync();
                throw;
            }
        }
        catch (RepositoryUnavailableException ex) { throw new ProjectUnavailableException(ex.Message, ex); }
        catch (Exception ex) when (ex is IOException or OperationCanceledException or UnauthorizedAccessException)
        {
            throw new ProjectUnavailableException("The connection to the server was lost. Try again.", ex);
        }
    }

    public async Task<ProjectTerminalList> ListAsync(WorkspaceId workspace, ProjectId project, ThreadId thread, CancellationToken ct)
    {
        try
        {
            if (!checkouts.Knows(project) && !await PublishesAsync(workspace, project, ct)) return new([]);
            await using var connection = await OpenAsync(workspace, project, thread, ct);
            var answer = await AskAsync(connection, new("terminals") { Thread = thread.Value }, ReadPatience, ct);
            return new(JsonSerializer.Deserialize<string[]>(answer.Payload.Span, ServerProtocol.Json) ?? [], connection.Server.Name, connection.Directory);
        }
        catch (Exception ex) when (ex is ProjectUnavailableException or RepositoryUnavailableException) { return new([], Problem: ex.Message); }
    }

    public async Task CloseAsync(WorkspaceId workspace, ProjectId project, ThreadId thread, string name, CancellationToken ct)
    {
        await using var connection = await OpenAsync(workspace, project, thread, ct);
        await AskAsync(connection, new("close-terminal") { Terminal = new(thread.Value, name, 80, 24) }, ReadPatience, ct);
    }

    public async Task<IPtySession> OpenAsync(WorkspaceId workspace, ProjectId project, ThreadId thread, string name, bool writable, int cols, int rows, CancellationToken ct)
    {
        try
        {
            var connection = await OpenAsync(workspace, project, thread, ct);
            try { await AskAsync(connection, new("terminal") { Terminal = new(thread.Value, name, cols, rows, writable) }, ReadPatience, ct); }
            catch
            {
                await connection.DisposeAsync();
                throw;
            }
            return new Session(connection, thread, name);
        }
        catch (ProjectUnavailableException ex) { throw new PtySessionUnavailableException(ex.Message); }
    }

    private sealed class Session(RepositoryConnection connection, ThreadId thread, string name) : IPtySession
    {
        private bool _ended;
        private int _disposed;

        public IAsyncEnumerable<ReadOnlyMemory<byte>> Output => ReadAsync();

        private async IAsyncEnumerable<ReadOnlyMemory<byte>> ReadAsync([System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct = default)
        {
            while (true)
            {
                RepositoryMessage message;
                try { message = await connection.ReceiveAsync(ct); }
                catch (IOException)
                {
                    _ended = true;
                    throw new PtySessionUnavailableException("The connection to the server was lost.");
                }
                if (message.Op != "output")
                {
                    _ended = true;
                    if (message.Flag) yield break;
                    throw new PtySessionUnavailableException(message.Text ?? "The terminal is not available.");
                }
                yield return message.Payload;
                await SendAsync(new("read") { Offset = message.Payload.Length }, ct);
            }
        }

        public ValueTask WriteInputAsync(ReadOnlyMemory<byte> data, CancellationToken ct = default) => SendAsync(new("input") { Payload = data }, ct);

        public ValueTask ResizeAsync(int cols, int rows, CancellationToken ct = default)
        {
            PtyTerminalLimits.ThrowIfInvalid(cols, rows);
            return SendAsync(new("size") { Terminal = new(thread.Value, name, cols, rows) }, ct);
        }

        private async ValueTask SendAsync(RepositoryMessage message, CancellationToken ct)
        {
            // The output says that the connection is gone.
            try { await connection.SendAsync(message, ct); }
            catch (Exception ex) when (ex is IOException or WebSocketException or ServerLostException) { }
        }

        public ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 0) _ = LeaveAsync();
            return ValueTask.CompletedTask;
        }

        /// <summary>The server copies what the person changed before the connection ends.</summary>
        private async Task LeaveAsync()
        {
            try
            {
                if (_ended) return;
                using var limit = new CancellationTokenSource(LeavePatience);
                await connection.SendAsync(new("end"), limit.Token);
                while ((await connection.ReceiveAsync(limit.Token)).Op == "output") { }
            }
            catch (Exception ex) when (ex is IOException or OperationCanceledException or WebSocketException or ServerLostException) { }
            finally { await connection.DisposeAsync(); }
        }
    }
}
