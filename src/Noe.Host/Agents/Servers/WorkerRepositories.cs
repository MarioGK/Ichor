using System.Text.Json;
using System.Threading.Channels;
using Noe.Contracts.Ui;
using Noe.Identity.Shares;
using Noe.Web.Features.Projects;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// The server's end. The machine decides by itself which projects it publishes, through <c>projects.json</c> in
/// <paramref name="folder"/>. It keeps their clones there and pushes with its own Git sign-in.
/// </summary>
/// <param name="stopping">This worker ends for an update.</param>
internal sealed class WorkerRepositories(string? folder, WorkerShell shell, WorkerCheckouts checkouts, WorkerTerminals terminals, CancellationToken stopping,
    ILogger? logger = null)
{
    /// <summary>A person does not wait longer for a step of an agent.</summary>
    private static readonly TimeSpan PanelPatience = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan TerminalSaveInterval = TimeSpan.FromSeconds(30);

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
        var link = new CoordinatorLink(send);
        var requests = Channel.CreateUnbounded<RepositoryMessage>();
        var pump = PumpAsync();
        BotAutoDeploy? deployment = null;
        try
        {
            if (begin.Op == "panel")
            {
                await ServePanelAsync(begin, requests.Reader, link, send, turn.Token);
                return;
            }
            if (begin is { Checkout: { } wanted, Project: { } shared })
            {
                await ServeCheckoutAsync(begin, wanted, shared, requests.Reader, link, send, turn.Token);
                return;
            }
            if (folder is null || begin is not { Workspace: { } workspace, Project: { } project, Thread: { } thread } ||
                Projects().FirstOrDefault(p => p.Workspace == workspace && p.Project == project) is not { } target)
            {
                await send(new("refused") { Text = "This server does not publish the project." }, turn.Token);
                return;
            }

            var context = new NoeToolContext(new(workspace), new(project), new(thread), begin.Flag,
                async token => await link.AskAsync("viewer", null, token) is { Flag: true, Role: { } role }
                    ? new ViewerContext(new("server"), "Server", "server", new(workspace), role) : null,
                link.RequireWriteAsync);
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

            var tools = new NoeAgentTools(NoOpSecretRedactor.Instance, projectFiles: true);
            var authority = new NoeToolAuthority(deployment.WorkDirectory, begin.Flag, link.RequireWriteAsync, [], begin.Scope)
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

    /// <summary>A turn in the shared checkout of a project. Each step that can change files ends with a copy on the coordinator.</summary>
    private async Task ServeCheckoutAsync(RepositoryMessage begin, CheckoutRequest wanted, string project, ChannelReader<RepositoryMessage> requests,
        CoordinatorLink link, Func<RepositoryMessage, CancellationToken, Task> send, CancellationToken ct)
    {
        WorkerCheckout checkout;
        try { checkout = await checkouts.OpenAsync(project, wanted, link, ct); }
        catch (Exception ex) when (ex is CheckoutException or IOException or UnauthorizedAccessException or InvalidDataException or InvalidOperationException)
        {
            await send(new("refused") { Text = $"The project files could not be opened on this server. {ex.Message}" }, ct);
            return;
        }
        var tools = new NoeAgentTools(NoOpSecretRedactor.Instance, projectFiles: true);
        var authority = new NoeToolAuthority(checkout.Directory, begin.Flag, link.RequireWriteAsync, [], begin.Scope);
        await send(new("ready") { Text = authority.Root }, ct);

        await foreach (var request in requests.ReadAllAsync(ct))
        {
            var result = new RepositoryMessage("result");
            if (request is { Op: "tool", Name: { } name } && ServerRepository.Handles(name))
            {
                var writes = ServerProtocol.Writes(name);
                using var held = writes ? await checkout.LockAsync(ct) : null;
                var done = await tools.ExecuteAsync(authority, name, request.Text ?? "{}", ct);
                var problem = writes && !done.IsError ? await checkout.SaveAsync(ct) : null;
                result = result with { Text = problem is null ? done.Content : done.Content + "\n\n" + problem, Flag = done.IsError };
            }
            else if (request.Op is "save" or "end")
            {
                using var held = await checkout.LockAsync(ct);
                result = result with { Text = await checkout.SaveAsync(ct) };
            }
            else result = result with { Text = "Unknown request.", Flag = true };
            await send(checkout.Moved ? new("moved") : result, ct);
            if (request.Op == "end") return;
        }
    }

    /// <summary>What a person does in the Files, Git and Terminal panels. The coordinator has checked that the person may do it.</summary>
    private async Task ServePanelAsync(RepositoryMessage begin, ChannelReader<RepositoryMessage> requests, CoordinatorLink link,
        Func<RepositoryMessage, CancellationToken, Task> send, CancellationToken ct)
    {
        WorkerCheckout? checkout = null;
        string directory;
        ProjectWork work;
        try
        {
            if (begin is { Checkout: { } wanted, Project: { } shared })
            {
                checkout = await checkouts.OpenAsync(shared, wanted, link, ct);
                (directory, work) = (checkout.Directory, new(checkout.Folders, checkout.Worktrees));
            }
            else if (folder is not null && Projects().FirstOrDefault(p => p.Workspace == begin.Workspace && p.Project == begin.Project) is { } target)
            {
                directory = await BotAutoDeploy.OpenCloneAsync(folder, target, ct);
                work = new([new(begin.Name ?? "primary", directory, IsPrimary: true)], Path.Combine(folder, "panel", target.Project));
            }
            else
            {
                await send(new("refused") { Text = "This server does not have the project." }, ct);
                return;
            }
        }
        catch (Exception ex) when (ex is CheckoutException or IOException or UnauthorizedAccessException or InvalidDataException or InvalidOperationException)
        {
            await send(new("refused") { Text = $"The project files could not be opened on the server. {ex.Message}" }, ct);
            return;
        }
        await send(new("ready") { Text = directory }, ct);

        await foreach (var request in requests.ReadAllAsync(ct))
        {
            // Only a project that publishes itself has a worktree for a thread.
            var home = checkout is null && (request.Call?.Thread?.Value ?? request.Terminal?.Thread) is { } thread ? BotAutoDeploy.FindWorktree(folder!, thread) : null;
            switch (request)
            {
                case { Op: "call", Call: { } call }:
                    await send(await RunAsync(call, home), ct);
                    break;
                case { Op: "terminals", Thread: { } of }:
                    await send(Value(await terminals.ListAsync(of, ct)), ct);
                    break;
                case { Op: "close-terminal", Terminal: { } closed }:
                    await terminals.CloseAsync(closed.Thread, closed.Name, ct);
                    await send(Value(true), ct);
                    break;
                case { Op: "terminal", Terminal: { } terminal }:
                    var reason = await TerminalAsync(terminal, home ?? directory);
                    await send(new("result") { Text = reason, Flag = reason is null }, ct);
                    return;
                default:
                    await send(new("result") { Text = "Unknown request." }, ct);
                    break;
            }
        }

        static RepositoryMessage Value(object? value) => new("result")
            { Flag = true, Payload = JsonSerializer.SerializeToUtf8Bytes(value, value?.GetType() ?? typeof(object), ServerProtocol.Json) };

        async Task<RepositoryMessage> RunAsync(ProjectCall call, string? home)
        {
            try
            {
                if (!call.Writes) return Value(await work.RunAsync(call, home, ct));
                using var held = await (checkout?.LockAsync(ct, PanelPatience) ?? BotAutoDeploy.LockCloneAsync(directory, PanelPatience, ct));
                var value = Value(await work.RunAsync(call, home, ct));
                if (checkout is not null && await checkout.SaveAsync(ct) is { } problem && !checkout.Moved) logger?.LogWarning("After an action in a panel: {Problem}", problem);
                return checkout is { Moved: true } ? new("moved") : value;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
            {
                logger?.LogWarning(ex, "The action {Operation} of a panel failed", call.Operation);
                return new("result") { Text = ex.Message };
            }
        }

        async Task<string?> TerminalAsync(TerminalCall terminal, string start)
        {
            var written = 0;
            using var open = CancellationTokenSource.CreateLinkedTokenSource(ct);
            var saving = checkout is null ? Task.CompletedTask : SaveAsync();
            var reason = await terminals.ServeAsync(terminal, start, requests, send, () => Volatile.Write(ref written, 1), stopping, ct);
            await open.CancelAsync();
            await saving;
            return reason;

            // Files that a person changes in the terminal are copied like those of a step.
            async Task SaveAsync()
            {
                while (!ct.IsCancellationRequested)
                {
                    await Task.Delay(TerminalSaveInterval, open.Token).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
                    if (Interlocked.Exchange(ref written, 0) == 1)
                        try
                        {
                            using var held = await checkout.LockAsync(ct, PanelPatience);
                            if (await checkout.SaveAsync(ct) is { } problem) logger?.LogWarning("While a terminal was open: {Problem}", problem);
                        }
                        catch (IOException) { Volatile.Write(ref written, open.IsCancellationRequested ? 0 : 1); }
                        catch (OperationCanceledException) { return; }
                    if (open.IsCancellationRequested) return;
                }
            }
        }
    }
}
