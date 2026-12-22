using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Channels;
using Noe.Contracts.Ui;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

/// <summary>The machine that runs repository work cannot be used. The message is safe to show.</summary>
internal sealed class AgentRunnerUnavailableException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>One line of JSON between the server and <c>noe runner</c>.</summary>
internal sealed record RunnerMessage(string Op)
{
    public string? Name { get; init; }
    public string? Text { get; init; }
    public bool Flag { get; init; }
    public WorkspaceRole? Role { get; init; }
    public string? Workspace { get; init; }
    public string? Project { get; init; }
    public string? Thread { get; init; }
    public string[]? Scope { get; init; }
    public bool? Publishes { get; init; }

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingDefault,
    };

    // The serializer escapes line breaks, so a message is always exactly one line.
    internal static async Task WriteAsync(Stream stream, RunnerMessage message, CancellationToken ct)
    {
        await stream.WriteAsync(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(message, Json) + "\n"), ct);
        await stream.FlushAsync(ct);
    }

    internal static async Task<RunnerMessage?> ReadAsync(StreamReader reader, CancellationToken ct)
    {
        if (await reader.ReadLineAsync(ct) is not { } line) return null;
        try { return JsonSerializer.Deserialize<RunnerMessage>(line, Json) ?? throw new IOException("Empty message."); }
        catch (JsonException ex) { throw new IOException("Unexpected output from the other side.", ex); }
    }
}

/// <summary>
/// The server's end of one turn's repository work. Files, Git and publishing live on another machine, which runs
/// <c>noe runner</c>. The server keeps sign-ins, permission checks and the credential list and answers the runner's
/// questions about them. Opted in through <c>agent-runner.json</c>. When that file exists, repository work never falls
/// back to this process.
/// </summary>
internal sealed class RemoteWorkspace : IAsyncDisposable
{
    private const string Lost = "The work machine disconnected. File and repository tools are unavailable for the rest of this turn.";
    private static readonly TimeSpan OpenTimeout = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan CloseTimeout = TimeSpan.FromSeconds(30);

    private sealed record Config(string[]? Command);

    private readonly Stream _output;
    private readonly StreamReader _input;
    private readonly Func<bool, Task> _close;
    private readonly NoeToolContext _context;
    private readonly IReadOnlyCollection<string> _secrets;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private bool _broken;

    private RemoteWorkspace(Stream input, Stream output, Func<bool, Task> close, NoeToolContext context, IReadOnlyCollection<string> secrets)
    {
        (_input, _output, _close, _context, _secrets) = (new(input, new UTF8Encoding(false)), output, close, context, secrets);
    }

    public string Directory { get; private set; } = "";

    /// <summary>The project publishes itself, so repo_status is available.</summary>
    public bool TracksRepository { get; private set; }

    public bool CanPublish { get; private set; }

    internal Func<bool> HasSteering { get; set; } = static () => false;

    internal static bool Handles(string tool) => tool is "read_file" or "list_files" or "search" or "write_file" or
        "edit_file" or "delete_file" or "repo_status" or "repo_publish";

    private static string ConfigPath(string dataDir) => Path.Combine(dataDir, "agent-runner.json");

    internal static bool IsConfigured(string dataDir) => File.Exists(ConfigPath(dataDir));

    /// <summary>Start the configured command, normally <c>ssh</c>, and open the project on the other side.</summary>
    internal static async Task<RemoteWorkspace> StartAsync(string dataDir, NoeToolContext? context, IReadOnlyList<string>? scope,
        IReadOnlyCollection<string> secrets, CancellationToken ct)
    {
        if (context is null) throw new AgentRunnerUnavailableException("This kind of run cannot use the work machine yet.");
        Process process;
        try
        {
            var config = JsonSerializer.Deserialize<Config>(await File.ReadAllTextAsync(ConfigPath(dataDir), ct), JsonSerializerOptions.Web);
            if (config?.Command is not [{ Length: > 0 } file, .. var arguments])
                throw new AgentRunnerUnavailableException("The work machine is not set up correctly.");
            var start = new ProcessStartInfo(file)
            {
                WorkingDirectory = dataDir, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            };
            foreach (var argument in arguments) start.ArgumentList.Add(argument);
            process = Process.Start(start) ?? throw new IOException("No process.");
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException or InvalidOperationException or
            System.ComponentModel.Win32Exception)
        {
            throw new AgentRunnerUnavailableException("The work machine could not be reached.", ex);
        }

        process.ErrorDataReceived += static (_, _) => { };
        process.BeginErrorReadLine();
        return await OpenAsync(process.StandardOutput.BaseStream, process.StandardInput.BaseStream, async graceful =>
        {
            using (process)
            {
                try
                {
                    process.StandardInput.Close();
                    using var limit = new CancellationTokenSource(graceful ? CloseTimeout : TimeSpan.Zero);
                    await process.WaitForExitAsync(limit.Token);
                }
                catch (Exception ex) when (ex is OperationCanceledException or IOException or InvalidOperationException)
                {
                    try { process.Kill(entireProcessTree: true); }
                    catch (InvalidOperationException) { }
                }
            }
        }, context, scope, secrets, ct);
    }

    internal static async Task<RemoteWorkspace> OpenAsync(Stream input, Stream output, Func<bool, Task> close, NoeToolContext context,
        IReadOnlyList<string>? scope, IReadOnlyCollection<string> secrets, CancellationToken ct)
    {
        var remote = new RemoteWorkspace(input, output, close, context, secrets);
        try
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
            limit.CancelAfter(OpenTimeout);
            var ready = await remote.ExchangeAsync(new("begin")
            {
                Workspace = context.Workspace.Value, Project = context.Project.Value, Thread = context.Thread.Value,
                Flag = context.AllowWrites, Scope = scope?.ToArray(),
            }, limit.Token);
            if (ready is not { Op: "ready", Text: { Length: > 0 } directory })
                throw new AgentRunnerUnavailableException(ready is { Op: "refused", Text: { Length: > 0 } reason }
                    ? reason : "The work machine gave an unexpected answer.");
            (remote.Directory, remote.TracksRepository, remote.CanPublish) = (directory, ready.Publishes is not null, ready.Publishes == true);
            return remote;
        }
        catch (Exception ex)
        {
            remote._broken = true;
            await remote.DisposeAsync();
            if (ex is IOException || ex is OperationCanceledException && !ct.IsCancellationRequested)
                throw new AgentRunnerUnavailableException("The work machine could not be reached.", ex);
            throw;
        }
    }

    /// <summary>Run one file or repository tool on the work machine.</summary>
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
            return "The work machine disconnected before the remaining edits were published. They are kept there for the next turn.";
        }
    }

    /// <summary>Send one request and answer the runner's questions until its result arrives.</summary>
    private async Task<RunnerMessage> ExchangeAsync(RunnerMessage request, CancellationToken ct)
    {
        await _gate.WaitAsync(ct);
        try
        {
            if (_broken) throw new IOException("Disconnected.");
            await RunnerMessage.WriteAsync(_output, request, ct);
            var steered = false;
            while (true)
            {
                var reading = RunnerMessage.ReadAsync(_input, ct);
                // Only a wait for CI lasts long. A message from the user ends it.
                while (request.Name == "repo_status" && !steered && !reading.IsCompleted)
                {
                    await Task.WhenAny(reading, Task.Delay(500, ct));
                    if (reading.IsCompleted || !HasSteering()) continue;
                    steered = true;
                    await RunnerMessage.WriteAsync(_output, new("steer"), ct);
                }
                var message = await reading ?? throw new IOException("Disconnected.");
                if (message.Op != "ask") return message;
                await RunnerMessage.WriteAsync(_output, await AnswerAsync(message, ct), ct);
            }
        }
        catch (OperationCanceledException)
        {
            // The runner may still be answering, so this connection is out of step.
            _broken = true;
            throw;
        }
        catch (InvalidOperationException ex)
        {
            // The stream was closed under us.
            throw new IOException("Disconnected.", ex);
        }
        finally { _gate.Release(); }
    }

    private async Task<RunnerMessage> AnswerAsync(RunnerMessage question, CancellationToken ct)
    {
        var no = new RunnerMessage("answer");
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
        await _close(!_broken);
        _input.Dispose();
    }
}

/// <summary>
/// The work machine's end: <c>noe runner</c> serves one turn over standard input and output. It decides by itself which
/// projects exist here, through <c>runner-projects.json</c>, and holds the checkout and the push credential.
/// </summary>
internal static class AgentRunner
{
    private sealed record Checkout(string Workspace, string Project, string Directory);

    public static async Task<int> ServeAsync(Stream input, Stream output, string dataDir, CancellationToken ct)
    {
        dataDir = Path.GetFullPath(dataDir);
        using var turn = CancellationTokenSource.CreateLinkedTokenSource(ct);
        using var reader = new StreamReader(input, new UTF8Encoding(false));
        var link = new Link(output);
        var requests = Channel.CreateUnbounded<RunnerMessage>();
        var pump = PumpAsync(reader, link, requests.Writer, turn);
        BotAutoDeploy? deployment = null;
        try
        {
            if (await requests.Reader.ReadAsync(turn.Token) is not { Op: "begin", Workspace: { } workspace, Project: { } project, Thread: { } thread } begin)
                return 2;
            if (await FindAsync(dataDir, workspace, project, turn.Token) is not { } checkout)
            {
                await link.SendAsync(new("refused") { Text = "This project has no checkout on the work machine." }, turn.Token);
                return 3;
            }

            async Task RequireWriteAsync(CancellationToken token)
            {
                if (!(await link.AskAsync("write", null, token)).Flag) throw new InvalidOperationException("The run lost its write authority.");
            }
            var context = new NoeToolContext(new(workspace), new(project), new(thread), begin.Flag,
                async token => await link.AskAsync("viewer", null, token) is { Flag: true, Role: { } role }
                    ? new ViewerContext(new("runner"), "Runner", "runner", new(workspace), role) : null,
                RequireWriteAsync);
            deployment = await BotAutoDeploy.BeginAsync(dataDir, context, checkout, turn.Token);
            if (deployment is not null)
            {
                deployment.HasSteering = () => link.Steered;
                deployment.HoldsCredential = async (text, token) => (await link.AskAsync("credential", text, token)).Flag;
            }

            var tools = new NoeAgentTools(NoOpSecretRedactor.Instance);
            var authority = new NoeToolAuthority(deployment?.WorkDirectory ?? checkout, begin.Flag, RequireWriteAsync, [], begin.Scope)
                { Deployment = deployment };
            await link.SendAsync(new("ready") { Text = authority.Root, Publishes = deployment?.CanPublish }, turn.Token);

            await foreach (var request in requests.Reader.ReadAllAsync(turn.Token))
            {
                switch (request)
                {
                    case { Op: "tool", Name: { } name } when RemoteWorkspace.Handles(name):
                        var result = await tools.ExecuteAsync(authority, name, request.Text ?? "{}", turn.Token);
                        await link.SendAsync(new("result") { Text = result.Content, Flag = result.IsError }, turn.Token);
                        break;
                    case { Op: "publish-remaining" }:
                        var status = deployment is null ? null : await deployment.PublishRemainingAsync([], turn.Token);
                        await link.SendAsync(new("result") { Text = status }, turn.Token);
                        break;
                    default:
                        await link.SendAsync(new("result") { Text = "Unknown request.", Flag = true }, turn.Token);
                        break;
                }
            }
            return 0;
        }
        catch (Exception ex) when (ex is OperationCanceledException or ChannelClosedException or IOException) { return 1; }
        finally
        {
            if (deployment is not null) await deployment.DisposeAsync();
            await turn.CancelAsync();
            // Reading standard input may ignore the token. The process ends right after this.
            await Task.WhenAny(pump, Task.Delay(TimeSpan.FromSeconds(1), CancellationToken.None));
        }
    }

    private static async Task PumpAsync(StreamReader reader, Link link, ChannelWriter<RunnerMessage> requests, CancellationTokenSource turn)
    {
        var idle = false;
        try
        {
            while (await RunnerMessage.ReadAsync(reader, turn.Token) is { } message)
            {
                if (message.Op == "answer") link.Answer(message);
                else if (message.Op == "steer") link.Steered = true;
                else
                {
                    link.Steered = false;
                    link.Working = true;
                    await requests.WriteAsync(message, turn.Token);
                }
            }
            idle = !link.Working;
        }
        catch (Exception ex) when (ex is OperationCanceledException or IOException or ObjectDisposedException) { }
        requests.TryComplete();
        // The server closes the stream between requests when the turn is over. In the middle of one, it is gone.
        if (!idle)
        {
            link.Fail();
            try { await turn.CancelAsync(); }
            catch (ObjectDisposedException) { }
        }
    }

    private static async Task<string?> FindAsync(string dataDir, string workspace, string project, CancellationToken ct)
    {
        try
        {
            var projects = JsonSerializer.Deserialize<Checkout[]>(
                await File.ReadAllTextAsync(Path.Combine(dataDir, "runner-projects.json"), ct), JsonSerializerOptions.Web) ?? [];
            var found = projects.FirstOrDefault(p => p.Workspace == workspace && p.Project == project)?.Directory;
            return found is not null && Path.IsPathFullyQualified(found) && Directory.Exists(found) ? Path.GetFullPath(found) : null;
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException) { return null; }
    }

    /// <summary>Everything the runner says. Questions go out one at a time, inside a request of the server.</summary>
    private sealed class Link(Stream output)
    {
        private readonly Lock _lock = new();
        private TaskCompletionSource<RunnerMessage>? _question;
        private bool _closed;

        public volatile bool Steered;
        public volatile bool Working;

        public Task SendAsync(RunnerMessage message, CancellationToken ct)
        {
            Working = false;
            return RunnerMessage.WriteAsync(output, message, ct);
        }

        public async Task<RunnerMessage> AskAsync(string name, string? text, CancellationToken ct)
        {
            var question = new TaskCompletionSource<RunnerMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
            lock (_lock)
            {
                if (_closed) throw new IOException("Disconnected.");
                _question = question;
            }
            await RunnerMessage.WriteAsync(output, new("ask") { Name = name, Text = text }, ct);
            return await question.Task.WaitAsync(ct);
        }

        public void Answer(RunnerMessage message)
        {
            TaskCompletionSource<RunnerMessage>? waiting;
            lock (_lock) (waiting, _question) = (_question, null);
            waiting?.TrySetResult(message);
        }

        public void Fail()
        {
            lock (_lock)
            {
                _closed = true;
                _question?.TrySetException(new IOException("Disconnected."));
            }
        }
    }
}
