using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Noe.Host.Agents.Servers;

/// <summary>What the shell of a server can do.</summary>
/// <param name="Root">The account can become root without a password.</param>
internal sealed record WorkerShellInfo(string User, bool Root, string Home);

internal enum ShellOp
{
    /// <summary>Start the command unless its id already exists, then wait for it. Repeating the call only waits again.</summary>
    Run,

    /// <summary>Wait for a command that exists.</summary>
    Status,

    /// <summary>End a command with everything it started.</summary>
    Stop,

    /// <summary>End the running commands of <see cref="ShellCall.Run"/>.</summary>
    StopRun,

    /// <summary>List the running commands of <see cref="ShellCall.Thread"/>.</summary>
    List,
}

/// <param name="Run">The turn that started the command.</param>
/// <param name="Secrets">Variables for the command alone. They are not written to its folder.</param>
internal sealed record ShellCall(ShellOp Op, string Id, string? Command = null, string? Directory = null, int WaitMs = 0,
    string? Thread = null, string? Run = null, IReadOnlyDictionary<string, string>? Secrets = null);

/// <summary>A command as its server sees it now.</summary>
/// <param name="ExitCode">Null while it runs, and when it was ended from outside.</param>
/// <param name="Stopped">Set when it was stopped. Holds the reason if nobody asked for that.</param>
/// <param name="Problem">Why it could not start.</param>
internal sealed record ShellState(string Id, bool Found, bool Running = false, int? ExitCode = null, double Seconds = 0,
    string? Command = null, string? Directory = null, string? Output = null, string? Log = null, string? Stopped = null, string? Problem = null);

internal sealed record ShellReply(IReadOnlyList<ShellState> Commands);

/// <summary>
/// Runs the shell commands of agents on this machine, as this account and without a sandbox. A command belongs to its folder
/// and not to this process: it goes on while the worker updates itself, and the next worker finds it there again.
/// </summary>
internal sealed partial class WorkerShell
{
    /// <summary>Marks every process that a command starts, also the ones that leave its process group.</summary>
    private const string Marker = "NOE_COMMAND_ID";
    private const int MaxOutputChars = 30_000;
    private const long MaxLogBytes = 1024L * 1024 * 1024;
    private static readonly TimeSpan Kept = TimeSpan.FromDays(3), StopPatience = TimeSpan.FromSeconds(5);

    // Job control gives the command its own process group. The group leader waits for it and writes the exit code, so
    // nobody has to be its parent.
    private const string Launcher = """
        set -m
        {
          umask 022
          cd -- "$2" && "$3" -l "$1/command"
          code=$?
          echo $code > "$1/exit.new" && mv "$1/exit.new" "$1/exit"
        } < /dev/null > "$1/output.log" 2>&1 &
        echo $! > "$1/pid.new" && mv "$1/pid.new" "$1/pid"
        """;

    private sealed record Details(string Command, string Directory, string Thread, string Run);

    private readonly string _root;
    private readonly string? _bash;
    private readonly ILogger? _logger;

    public WorkerShell(string folder, ILogger? logger = null)
    {
        _root = Path.Combine(Path.GetFullPath(folder), "commands");
        _logger = logger;
        // NixOS has no /bin/bash.
        _bash = OperatingSystem.IsWindows() ? null : (Environment.GetEnvironmentVariable("PATH") ?? "").Split(':')
            .Append("/bin").Append("/usr/bin").Append("/run/current-system/sw/bin")
            .Where(p => p.Length > 0).Select(p => Path.Combine(p, "bash")).FirstOrDefault(File.Exists);
        Info = _bash is null ? null : new(Environment.UserName, HasRoot(), Home);
    }

    private static string Home => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    /// <summary>Null when this machine cannot run commands.</summary>
    public WorkerShellInfo? Info { get; }

    public async Task<ShellReply> RunAsync(ShellCall call, CancellationToken ct)
    {
        if (_bash is null) throw new NoeModelException(NoeModelErrorKind.InvalidRequest, "This server has no shell.");
        if (call.Op is ShellOp.Run or ShellOp.Status or ShellOp.Stop && !SafeId().IsMatch(call.Id))
            throw new NoeModelException(NoeModelErrorKind.InvalidRequest, "The command id is not valid.");
        switch (call.Op)
        {
            case ShellOp.Run:
                if (await StartAsync(call, ct) is { } problem) return new([new(call.Id, false, Problem: problem)]);
                return new([await WaitAsync(call.Id, call.WaitMs, ct)]);
            case ShellOp.Status:
                return new([await WaitAsync(call.Id, call.WaitMs, ct)]);
            case ShellOp.Stop:
                await StopAsync(call.Id, ct);
                return new([Read(call.Id)]);
            case ShellOp.StopRun:
                var started = Commands().Where(id => ReadDetails(id)?.Run == call.Run).ToArray();
                await Task.WhenAll(started.Select(id => StopAsync(id, ct)));
                return new(started.Select(id => Read(id, output: false)).Where(s => s.Stopped is not null).ToArray());
            default:
                return new(Running(call.Thread!));
        }
    }

    /// <summary>The thread still runs something, so its worktree must stay.</summary>
    public bool IsBusy(string thread) => _bash is not null && Running(thread).Length > 0;

    private ShellState[] Running(string thread) => Commands().Where(id => ReadDetails(id)?.Thread == thread)
        .Select(id => Read(id, output: false)).Where(s => s.Running).ToArray();

    private string Folder(string id) => Path.Combine(_root, id);

    private string[] Folders()
    {
        try { return Directory.Exists(_root) ? Directory.GetDirectories(_root).Select(d => Path.GetFileName(d)!).ToArray() : []; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return []; }
    }

    private IEnumerable<string> Commands() => Folders().Where(id => SafeId().IsMatch(id));

    /// <summary>Null when the command runs or already ran. Otherwise the reason why it cannot start.</summary>
    private async Task<string?> StartAsync(ShellCall call, CancellationToken ct)
    {
        var folder = Folder(call.Id);
        if (Directory.Exists(folder)) return null;
        var directory = call.Directory is { Length: > 0 } wanted ? Path.GetFullPath(Expand(wanted), Home) : Home;
        if (!Directory.Exists(directory)) return $"The folder {directory} does not exist on this server.";

        // Prepared under another name, so two workers can never both start it.
        WorkerFiles.CreatePrivate(_root);
        var prepared = Path.Combine(_root, "new-" + Guid.NewGuid().ToString("N"));
        WorkerFiles.CreatePrivate(prepared);
        await File.WriteAllTextAsync(Path.Combine(prepared, "command"), call.Command + "\n", ct);
        await File.WriteAllTextAsync(Path.Combine(prepared, "details.json"),
            JsonSerializer.Serialize(new Details(call.Command!, directory, call.Thread ?? "", call.Run ?? "")), ct);
        try { Directory.Move(prepared, folder); }
        catch (IOException) when (Directory.Exists(folder))
        {
            Directory.Delete(prepared, recursive: true);
            return null;
        }

        var start = new ProcessStartInfo(_bash!)
        {
            UseShellExecute = false, WorkingDirectory = _root,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
        };
        foreach (var argument in (string[])["-c", Launcher, "noe", folder, directory, _bash!]) start.ArgumentList.Add(argument);
        // The worker's own settings and its token are no part of an agent's environment.
        foreach (var name in start.Environment.Keys.Where(k => k.StartsWith("NOE_", StringComparison.Ordinal)).ToArray())
            start.Environment.Remove(name);
        start.Environment[Marker] = call.Id;
        start.Environment["TERM"] = "dumb";
        start.Environment["PAGER"] = start.Environment["GIT_PAGER"] = "cat";
        start.Environment["GIT_TERMINAL_PROMPT"] = "0";
        foreach (var (name, value) in call.Secrets ?? new Dictionary<string, string>()) start.Environment[name] = value;
        using var launcher = Process.Start(start) ?? throw new IOException("Cannot start bash.");
        launcher.StandardInput.Close();
        await launcher.WaitForExitAsync(CancellationToken.None);
        return null;
    }

    private static string Expand(string path) =>
        path == "~" ? Home : path.StartsWith("~/", StringComparison.Ordinal) ? Path.Combine(Home, path[2..]) : path;

    private async Task<ShellState> WaitAsync(string id, int milliseconds, CancellationToken ct)
    {
        var deadline = Environment.TickCount64 + Math.Clamp(milliseconds, 0, 60_000);
        for (var pause = 20; ; pause = Math.Min(250, pause * 2))
        {
            var state = Read(id, output: false);
            var left = deadline - Environment.TickCount64;
            if (!state.Running || left <= 0) return Read(id);
            await Task.Delay((int)Math.Min(pause, left), ct);
        }
    }

    private Details? ReadDetails(string id)
    {
        try { return JsonSerializer.Deserialize<Details>(File.ReadAllText(Path.Combine(Folder(id), "details.json"))); }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException) { return null; }
    }

    private ShellState Read(string id, bool output = true)
    {
        var folder = Folder(id);
        if (ReadDetails(id) is not { } details) return new(id, false);
        var (log, exit, stopped) = (Path.Combine(folder, "output.log"), Path.Combine(folder, "exit"), Path.Combine(folder, "stopped"));
        var running = false;
        // The exit code is written just before the process ends, so look for it again afterwards.
        if (!File.Exists(exit) && IsAlive(folder)) running = !File.Exists(exit);
        int? code = !running && File.Exists(exit) && int.TryParse(File.ReadAllText(exit), CultureInfo.InvariantCulture, out var value) ? value : null;
        var ended = running ? DateTime.UtcNow : File.GetLastWriteTimeUtc(File.Exists(exit) ? exit : File.Exists(stopped) ? stopped : log);
        var seconds = (ended - File.GetLastWriteTimeUtc(Path.Combine(folder, "details.json"))).TotalSeconds;
        return new(id, true, running, code, Math.Max(0, seconds), details.Command, details.Directory, output ? Tail(log) : null, log,
            File.Exists(stopped) ? File.ReadAllText(stopped) : null);
    }

    private static int? Group(string folder) =>
        File.Exists(Path.Combine(folder, "pid")) && int.TryParse(File.ReadAllText(Path.Combine(folder, "pid")), CultureInfo.InvariantCulture, out var pid) && pid > 1
            ? pid : null;

    /// <summary>After a restart of the machine another process can have the same number, so the start time must match too.</summary>
    private static bool IsAlive(string folder)
    {
        if (Group(folder) is not { } pid)
            // The launcher writes the number a moment after the folder appears.
            return DateTime.UtcNow - Directory.GetLastWriteTimeUtc(folder) < TimeSpan.FromSeconds(10);
        try
        {
            using var process = Process.GetProcessById(pid);
            if ((process.StartTime.ToUniversalTime() - File.GetLastWriteTimeUtc(Path.Combine(folder, "pid"))).Duration() > TimeSpan.FromMinutes(1))
                return false;
            // A process that ended stays in the table until its parent asks for it.
            return !OperatingSystem.IsLinux() || File.ReadAllText($"/proc/{pid}/stat") is var stat && stat[(stat.LastIndexOf(')') + 2)..][0] is not ('Z' or 'X');
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            return false;
        }
    }

    private async Task StopAsync(string id, CancellationToken ct, string reason = "")
    {
        var folder = Folder(id);
        // The number of a group that ended can belong to somebody else by now. The marker cannot.
        var group = IsAlive(folder) ? Group(folder) : null;
        if (!Remains()) return;
        await File.WriteAllTextAsync(Path.Combine(folder, "stopped.new"), reason, ct);
        File.Move(Path.Combine(folder, "stopped.new"), Path.Combine(folder, "stopped"), overwrite: true);
        Signal(15);
        for (var deadline = Environment.TickCount64 + (long)StopPatience.TotalMilliseconds; Environment.TickCount64 < deadline && Remains();)
            await Task.Delay(50, ct);
        if (Remains()) Signal(9);
        for (var i = 0; i < 40 && Remains(); i++) await Task.Delay(50, ct);

        bool Remains() => group is { } g && (kill(-g, 0) == 0 || Marshal.GetLastPInvokeError() == NotPermitted) || Marked(id).Length > 0;

        void Signal(int signal)
        {
            // What sudo started belongs to root, and only root can end it.
            if (group is { } g && !(Info!.Root && Sudo("kill", $"-{signal}", "--", $"-{g}"))) _ = kill(-g, signal);
            foreach (var pid in Marked(id)) _ = kill(pid, signal);
        }
    }

    /// <summary>Processes of the command that started their own session. Only Linux shows the environment of a process.</summary>
    private static int[] Marked(string id)
    {
        if (!OperatingSystem.IsLinux()) return [];
        var marker = Encoding.ASCII.GetBytes($"{Marker}={id}\0");
        return Directory.EnumerateDirectories("/proc").Select(d => int.TryParse(Path.GetFileName(d), CultureInfo.InvariantCulture, out var pid) ? pid : 0)
            .Where(pid => pid > 1 && Has(pid)).ToArray();

        bool Has(int pid)
        {
            try { return File.ReadAllBytes($"/proc/{pid}/environ").AsSpan().IndexOf(marker) >= 0; }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
        }
    }

    /// <summary>Ends commands that would fill the disk with their output.</summary>
    public async Task WatchAsync(CancellationToken ct)
    {
        while (true)
        {
            await Task.Delay(TimeSpan.FromSeconds(2), ct);
            foreach (var id in Commands().Where(id => !File.Exists(Path.Combine(Folder(id), "exit"))))
            {
                try
                {
                    if (new FileInfo(Path.Combine(Folder(id), "output.log")) is not { Exists: true, Length: > MaxLogBytes } || !IsAlive(Folder(id))) continue;
                    _logger?.LogWarning("Command {Command} was ended because its output is larger than 1 GB", id);
                    await StopAsync(id, ct, "Noe ended it because its output grew larger than 1 GB.");
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
        }
    }

    /// <summary>Deletes what finished commands left behind.</summary>
    public void Clean()
    {
        foreach (var id in Folders())
        {
            var folder = Folder(id);
            try
            {
                if (DateTime.UtcNow - Directory.GetLastWriteTimeUtc(folder) > Kept && !Read(id, output: false).Running)
                    Directory.Delete(folder, recursive: true);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }

    private static string Tail(string log)
    {
        try
        {
            using var stream = new FileStream(log, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            // Colors and progress bars take many bytes and are removed, so read more than what is shown.
            const int window = MaxOutputChars * 4;
            if (stream.Length <= window * 2)
            {
                var all = Plain(Text(0, (int)stream.Length));
                return all.Length <= MaxOutputChars ? all : Shorten(all, all, stream.Length);
            }
            return Shorten(Plain(Text(0, window)), Plain(Text(stream.Length - window, window)), stream.Length);

            string Text(long position, int count)
            {
                var bytes = new byte[count];
                stream.Position = position;
                return Encoding.UTF8.GetString(bytes, 0, stream.ReadAtLeast(bytes, count, throwOnEndOfStream: false));
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return ""; }
    }

    /// <summary>The start names the problem's context and the end has the result, so the middle is left out.</summary>
    private static string Shorten(string start, string end, long bytes) =>
        start[..Math.Min(start.Length, MaxOutputChars / 3)] +
        string.Create(CultureInfo.InvariantCulture, $"\n\n[… the middle is left out, the whole output has {bytes:N0} bytes …]\n\n") +
        end[Math.Max(0, end.Length - MaxOutputChars * 2 / 3)..];

    private static string Plain(string text) => Overwritten().Replace(Escapes().Replace(text, ""), "").Replace("\r\n", "\n", StringComparison.Ordinal);

    private static bool HasRoot() => Environment.UserName == "root" || Sudo("true");

    private static bool Sudo(params string[] arguments)
    {
        var start = new ProcessStartInfo("sudo") { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
        start.ArgumentList.Add("-n");
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        try
        {
            using var process = Process.Start(start);
            if (process is null) return false;
            process.StandardInput.Close();
            if (process.WaitForExit(TimeSpan.FromSeconds(10))) return process.ExitCode == 0;
            process.Kill();
            return false;
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException) { return false; }
    }

    private const int NotPermitted = 1;

    [DllImport("libc", SetLastError = true)]
    private static extern int kill(int pid, int signal);

    [GeneratedRegex(@"\A[a-z0-9]{8,64}\z")]
    private static partial Regex SafeId();

    /// <summary>Terminal control sequences: colors, cursor moves and window titles.</summary>
    [GeneratedRegex(@"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z]|[0-~])")]
    private static partial Regex Escapes();

    /// <summary>A progress bar writes the same line again and again.</summary>
    [GeneratedRegex(@"(?<=^|\n)[^\n]*\r(?!\n|$)")]
    private static partial Regex Overwritten();
}
