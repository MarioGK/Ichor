using System.Globalization;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// The shell of one turn. Its commands run on a connected server, never here. By default that is the server with the
/// project files. Commands go on when a wait for them ends, also while this host restarts, and can be picked up again
/// by their id. Only a workspace owner's turns have one, because commands run with the full rights of the server's account.
/// </summary>
/// <param name="files">Its server runs commands unless another one is named. They start in its folder.</param>
/// <param name="run">The id of the turn.</param>
/// <param name="secrets">Commands can use the project's secrets by name.</param>
/// <param name="hide">Takes every value that must not show in an output.</param>
internal sealed class ServerShell(ServerPool pool, NoeToolContext context, ServerRepository files, string run, ProjectSecrets? secrets, Action<string> hide)
{
    private const int DefaultWaitSeconds = 120, MaxWaitSeconds = 600, MaxCommandChars = 100_000;

    /// <summary>Short, so a message from the user or an update of the server does not wait long.</summary>
    private static readonly TimeSpan Step = TimeSpan.FromSeconds(2);

    internal Func<bool> HasSteering { get; init; } = static () => false;

    /// <summary>The turn started a command, possibly before this host restarted.</summary>
    internal bool Used { get; set; }

    public static IReadOnlyList<NoeToolSpec> Specs { get; } =
    [
        NoeAgentTools.Spec("run_command", "Run a command with bash on a server. There is no time limit: after wait_seconds (default 120, at most 600) it keeps running and you get its output so far. " +
            "Use a high value for builds and tests, and 0 to start a process that stays, such as a development server. The result has the exit code and the end of the output. " +
            "Input is empty, so pass flags such as --yes to programs that ask. directory is relative to the working directory. server names another connected server; commands start in its home folder. secrets lists names of project secrets that the command gets as environment variables.",
            """{"type":"object","properties":{"command":{"type":"string"},"directory":{"type":"string"},"wait_seconds":{"type":"integer","minimum":0,"maximum":600},"server":{"type":"string"},"secrets":{"type":"array","items":{"type":"string"}}},"required":["command"],"additionalProperties":false}"""),
        NoeAgentTools.Spec("command_status", "Wait for a command that is still running and read its output so far. Without an id it lists this thread's running commands.",
            """{"type":"object","properties":{"id":{"type":"string"},"wait_seconds":{"type":"integer","minimum":0,"maximum":600},"server":{"type":"string"}},"additionalProperties":false}"""),
        NoeAgentTools.Spec("command_stop", "Stop a command with every process that it started.",
            """{"type":"object","properties":{"id":{"type":"string"},"server":{"type":"string"}},"required":["id"],"additionalProperties":false}"""),
    ];

    internal static bool Handles(string tool) => tool is "run_command" or "command_status" or "command_stop";

    public string Prompt()
    {
        var home = files.Server;
        var shell = pool.Shells(context.Workspace);
        string About(ServerIdentity server) => shell.FirstOrDefault(s => s.Server.Id == server.Id) is { Hello: { } hello }
            ? $"{server.Name} ({hello.Os} {hello.Arch}, {hello.Cores} cores, user {hello.Shell!.User}{(hello.Shell.Root ? " with sudo and no password" : "")})" : server.Name;
        var others = shell.Where(s => s.Server.Id != home.Id).Select(s => About(s.Server)).ToArray();
        return $"""
            run_command runs bash on {About(home)}, in the working directory and without a sandbox. Everything installed there is available, and you may install what is missing.
            {(others.Length == 0 ? "" : $"Other connected servers for the server argument: {string.Join(", ", others)}.")}
            Use the file tools to read and change project files. A command that needs longer than its wait keeps running: follow it with command_status instead of starting it again.
            These servers also run other bots and services. Do not stop, change or delete what is not part of your task, and ask before anything that cannot be undone.
            """;
    }

    /// <param name="callId">The model's call. The command's id comes from it, so a call that a restart cut short finds its command again.</param>
    public async Task<NoeToolResult> CallAsync(string name, JsonElement arguments, string? callId, CancellationToken ct)
    {
        var result = await RunAsync(name, arguments, callId, ct);
        return await files.SaveAsync(ct) is { } news ? result with { Content = result.Content + "\n\n" + news } : result;
    }

    private async Task<NoeToolResult> RunAsync(string name, JsonElement arguments, string? callId, CancellationToken ct)
    {
        if (await context.AuthorizeAsync(ct) is not { Role: WorkspaceRole.Owner } viewer || viewer.WorkspaceId != context.Workspace)
            return new("Only turns of a workspace owner can run commands.", true);
        try { await context.RequireWriteAsync(ct); }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex) when (ex is not OutOfMemoryException) { return new("This run no longer holds authority for the thread.", true); }

        string? Text(string key) => arguments.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String && v.GetString() is { Length: > 0 } s ? s : null;
        var wait = TimeSpan.FromSeconds(Math.Clamp(arguments.TryGetProperty("wait_seconds", out var w) && w.ValueKind == JsonValueKind.Number && w.TryGetInt32(out var seconds)
            ? seconds : DefaultWaitSeconds, 0, MaxWaitSeconds));

        var home = files.Server;
        var target = home;
        if (Text("server") is { } wanted && !Same(home, wanted))
        {
            var shells = pool.Shells(context.Workspace);
            if (shells.FirstOrDefault(s => Same(s.Server, wanted)).Server is not { } other)
                return new($"No connected server with a shell is called {wanted}. Connected: {string.Join(", ", shells.Select(s => s.Server.Name))}.", true);
            target = other;
        }

        switch (name)
        {
            case "run_command":
                if (Text("command") is not { } command || string.IsNullOrWhiteSpace(command) || command.Contains('\0')) return new("'command' is required.", true);
                if (command.Length > MaxCommandChars) return new("The command is too long. Write a script file and run that.", true);
                Dictionary<string, string>? variables = null;
                if (arguments.TryGetProperty("secrets", out var names) && names.ValueKind == JsonValueKind.Array && names.GetArrayLength() > 0)
                {
                    var saved = await LoadSecretsAsync(ct);
                    variables = [];
                    foreach (var secret in names.EnumerateArray().Select(n => n.ValueKind == JsonValueKind.String ? n.GetString()! : ""))
                        if (saved.TryGetValue(secret, out var value)) variables[secret] = value;
                        else return new($"This project has no secret {secret}. It has: {(saved.Count == 0 ? "none" : string.Join(", ", saved.Keys))}. Ask the user for it with the operation user.secret.", true);
                }
                Used = true;
                var id = ServerProtocol.Hash(Encoding.UTF8.GetBytes($"{context.Thread.Value}\n{run}\n{callId ?? Guid.NewGuid().ToString("N")}"))[..12];
                return await FollowAsync(target, new(ShellOp.Run, id, command, Folder(target, Text("directory")), Thread: context.Thread.Value, Run: run, Secrets: variables), wait, ct);
            case "command_status":
                return Text("id") is { } known ? await FollowAsync(target, new(ShellOp.Status, known), wait, ct) : await ListAsync(ct);
            default:
                return Text("id") is { } stop ? await FollowAsync(target, new(ShellOp.Stop, stop), TimeSpan.Zero, ct) : new("'id' is required.", true);
        }

        static bool Same(ServerIdentity server, string name) =>
            server.Name.Equals(name, StringComparison.OrdinalIgnoreCase) || server.Id == name;
    }

    /// <summary>A person can save one during the turn, so this reads them again. Their values never reach the model.</summary>
    internal async Task<Dictionary<string, string>> LoadSecretsAsync(CancellationToken ct)
    {
        if (secrets is null) return [];
        var values = await secrets.ReadAsync(context.Project, ct);
        foreach (var value in values.Values)
        {
            hide(value);
            // A command can print a key line by line.
            foreach (var line in value.Split('\n', StringSplitOptions.TrimEntries).Where(static l => l.Length >= 16)) hide(line);
        }
        return values;
    }

    private string? Folder(ServerIdentity target, string? wanted) => target.Id != files.Server.Id ? wanted
        : wanted is null ? files.Directory
        : wanted[0] is '/' or '~' ? wanted : files.Directory + "/" + wanted;

    /// <summary>Repeats the call until the command ends or the wait is over. When its server is lost, the command goes on there.</summary>
    private async Task<NoeToolResult> FollowAsync(ServerIdentity server, ShellCall call, TimeSpan wait, CancellationToken ct)
    {
        var first = server.Id;
        var deadline = Environment.TickCount64 + (long)wait.TotalMilliseconds;
        var elsewhere = call.Op != ShellOp.Run;
        while (true)
        {
            var left = Math.Max(0, deadline - Environment.TickCount64);
            ShellState state;
            try
            {
                if (await SendAsync(server, call with { WaitMs = (int)Math.Min(left, Step.TotalMilliseconds) }, ct) is not { } reply)
                    return new($"{server.Name} is not connected. " + (call.Op == ShellOp.Run
                        ? $"The command may still run there. Ask for {call.Id} with command_status later." : "Try again later."), true);
                state = reply.Commands[0];
            }
            catch (NoeModelException ex) { return new(ex.Message, true); }

            if (!state.Found && elsewhere)
            {
                // The model gave only an id, and it may belong to another server.
                elsewhere = false;
                foreach (var (other, _) in pool.Shells(context.Workspace).Where(s => s.Server.Id != server.Id))
                    if (await TrySendAsync(other, call with { Op = ShellOp.Status, WaitMs = 0 }, ct) is { Commands: [{ Found: true }] })
                    {
                        server = other;
                        break;
                    }
                if (server.Id != first) continue;
            }
            var steered = HasSteering();
            if (!state.Running || left == 0 || steered) return Describe(server, state, steered);
        }
    }

    private async Task<ShellReply?> TrySendAsync(ServerIdentity server, ShellCall call, CancellationToken ct)
    {
        try { return await SendAsync(server, call, ct, once: true); }
        catch (NoeModelException) { return null; }
    }

    /// <summary>Null when the server is gone and did not come back in time. Every call may run twice.</summary>
    private async Task<ShellReply?> SendAsync(ServerIdentity server, ShellCall call, CancellationToken ct, bool once = false)
    {
        while (true)
        {
            using var lease = await pool.AcquireShellAsync(server, context.Thread, once ? static () => true : HasSteering, ct);
            if (lease is null) return null;
            try
            {
                await foreach (var frame in lease.RunAsync(ServerProtocol.Shell, call, static (_, _) => default, ct))
                    if (frame.Type == ServerProtocol.Done) return frame.Read<ShellReply>();
            }
            catch (ServerLostException) when (!once) { }
            catch (ServerLostException) { return null; }
        }
    }

    private async Task<NoeToolResult> ListAsync(CancellationToken ct)
    {
        var text = new StringBuilder();
        foreach (var (server, _) in pool.Shells(context.Workspace))
            foreach (var state in (await TrySendAsync(server, new(ShellOp.List, "", Thread: context.Thread.Value), ct))?.Commands ?? [])
                text.Append(CultureInfo.InvariantCulture, $"{state.Id} on {server.Name} in {state.Directory}, running for {Duration(state.Seconds)}: {FirstLine(state.Command)}\n");
        return new(text.Length == 0 ? "No command of this thread is running." : text.ToString(), false);
    }

    /// <summary>Ends what the turn started. The user stopped it.</summary>
    public async Task StopRunAsync(CancellationToken ct)
    {
        if (!Used) return;
        await Task.WhenAll(pool.Shells(context.Workspace).Select(s => TrySendAsync(s.Server, new(ShellOp.StopRun, "", Run: run), ct)));
    }

    private static NoeToolResult Describe(ServerIdentity server, ShellState state, bool steered)
    {
        if (state.Problem is { } problem) return new(problem, true, Note: problem);
        if (!state.Found) return new($"There is no command {state.Id}. Its output is deleted three days after it ends.", true);
        var time = Duration(state.Seconds);
        var (head, note) = state switch
        {
            { Running: true } => ($"Command {state.Id} is still running on {server.Name} after {time}." +
                (steered ? " The wait ended early because the user sent a message." : "") + " Follow it with command_status or end it with command_stop.", $"Still running on {server.Name} after {time}"),
            { Stopped: { } reason } => ($"Command {state.Id} was stopped on {server.Name} after {time}. {reason}".TrimEnd(), $"Stopped on {server.Name} after {time}"),
            { ExitCode: { } code } => ($"Command {state.Id} finished on {server.Name} with exit code {code} after {time}.", $"Exit code {code} on {server.Name} after {time}"),
            _ => ($"Command {state.Id} ended on {server.Name} without an exit code after about {time}. It was killed or the server restarted.", $"Ended without an exit code on {server.Name}"),
        };
        var output = string.IsNullOrWhiteSpace(state.Output) ? state.Running ? "(no output yet)" : "(no output)" : state.Output.TrimEnd();
        var log = state.Running || output.Contains("the middle is left out", StringComparison.Ordinal) ? $"\nWhole output: {state.Log}" : "";
        return new($"{head}{log}\n\n{output}", !state.Running && state is { Stopped: null, ExitCode: not 0 }, note);
    }

    private static string Duration(double seconds) => seconds < 10 ? string.Create(CultureInfo.InvariantCulture, $"{seconds:0.0} s")
        : seconds < 120 ? string.Create(CultureInfo.InvariantCulture, $"{seconds:0} s")
        : string.Create(CultureInfo.InvariantCulture, $"{Math.Floor(seconds / 60):0} min {seconds % 60:0} s");

    private static string FirstLine(string? command)
    {
        var line = (command ?? "").Split('\n', 2)[0];
        return line.Length > 200 ? line[..200] + "…" : line;
    }
}
