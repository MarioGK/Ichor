using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.RegularExpressions;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>Run only the provider's own login command. Its private files stay in an isolated workspace home.</summary>
public sealed partial class WorkspaceCliLogin(NativeCliAccountHomes homes, NativeCliOptions options,
    IIdentityStore identity) : IWorkspaceCliLogin
{
    private readonly ConcurrentDictionary<(WorkspaceId, TeamSubscriptionKind), byte> _pending = new();

    private NativeCliModelClient Client(TeamSubscriptionKind kind) => kind switch
    {
        TeamSubscriptionKind.CodexCli => new CodexCliModelClient(homes, options),
        TeamSubscriptionKind.ClaudeCodeCli => new ClaudeCodeCliModelClient(homes, options),
        _ => throw new ArgumentOutOfRangeException(nameof(kind))
    };

    public WorkspaceCliStatus Status(ViewerContext viewer, TeamSubscriptionKind kind)
    {
        if (viewer.Role != WorkspaceRole.Owner) throw new UnauthorizedAccessException();
        using var client = Client(kind);
        var executable = client.ResolveExecutable();
        return new(executable is not null, homes.HasLogin(viewer.WorkspaceId, client.Cli),
            executable == "/opt/noe/on-demand/bin/claude");
    }

    public async Task SignInAsync(ViewerContext viewer, TeamSubscriptionKind kind,
        Func<CliLoginPrompt, CancellationToken, Task<string?>> prompt,
        Func<CancellationToken, Task<bool>> sessionIsCurrent, CancellationToken ct)
    {
        var workspace = viewer.WorkspaceId;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromMinutes(10));
        var token = deadline.Token;
        async Task Authorize()
        {
            token.ThrowIfCancellationRequested();
            if (viewer.Role != WorkspaceRole.Owner || !await sessionIsCurrent(token) ||
                !await identity.ExecuteAsync(tx => tx.FindMember(workspace, viewer.UserId) is
                    { RemovedAt: null, Role: WorkspaceRole.Owner } &&
                    tx.FindUser(viewer.UserId)?.Account is { DisabledAt: null }, token))
                throw new UnauthorizedAccessException();
        }

        await Authorize();
        using var client = Client(kind);
        var executable = client.ResolveExecutable() ?? throw new InvalidOperationException("CLI unavailable");
        if (!_pending.TryAdd((workspace, kind), 0)) throw new InvalidOperationException("Sign-in already in progress");
        string? staging = null;
        try
        {
            // Don't let a cancelled login, expired session, or failed CLI change a working account.
            staging = homes.CreateRunDirectory(workspace);
            var start = new ProcessStartInfo(executable)
            {
                WorkingDirectory = staging, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            };
            client.BuildEnvironment(start.Environment, staging, staging, null);
            start.Environment.Remove("CI");
            start.Environment["BROWSER"] = OperatingSystem.IsWindows() ? "" : "/bin/false";
            var codex = client.Cli == NativeCliKind.Codex;
            foreach (var arg in codex ? new[] { "login", "--device-auth" } : new[] { "auth", "login", "--claudeai" })
                start.ArgumentList.Add(arg);

            using var process = Process.Start(start) ?? throw new InvalidOperationException("Could not start provider");
            using var stop = token.Register(() => Kill(process));
            try
            {
                var received = 0;
                using var waiting = CancellationTokenSource.CreateLinkedTokenSource(token);
                async Task Read(StreamReader stream)
                {
                    try
                    {
                        var buffer = new char[2048];
                        var text = "";
                        while (await stream.ReadAsync(buffer, token) is var count && count > 0)
                        {
                            if (Volatile.Read(ref received) != 0) continue;
                            text += new string(buffer, 0, count);
                            if (text.Length > 32768) throw new InvalidDataException("Unexpected login output");
                            var challenge = Parse(text, codex);
                            if (challenge is null || Interlocked.Exchange(ref received, 1) != 0) continue;
                            await Authorize();
                            string? reply;
                            try { reply = await prompt(challenge, waiting.Token); }
                            catch (OperationCanceledException) when (waiting.IsCancellationRequested && !token.IsCancellationRequested) { return; }
                            if (!codex && !string.IsNullOrWhiteSpace(reply))
                            {
                                await Authorize();
                                if (reply.Length > 2048 || reply.Any(char.IsControl))
                                    throw new InvalidDataException("Invalid authorization code");
                                await process.StandardInput.WriteLineAsync(reply.Trim().AsMemory(), token);
                            }
                        }
                    }
                    catch { Kill(process); throw; }
                }

                var readers = Task.WhenAll(Read(process.StandardOutput), Read(process.StandardError));
                await process.WaitForExitAsync(CancellationToken.None);
                await waiting.CancelAsync();
                await readers;
                token.ThrowIfCancellationRequested();
                var file = new FileInfo(Path.Combine(staging, NativeCliAccountHomes.LoginFileName(client.Cli)));
                if (process.ExitCode != 0 || received == 0 || !file.Exists || file.Length == 0 ||
                    (file.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException("Provider did not confirm sign-in");
                await Authorize();
                var home = homes.EnsureHome(workspace, client.Cli);
                token.ThrowIfCancellationRequested();
                File.Move(file.FullName, Path.Combine(home, file.Name), overwrite: true);
            }
            finally
            {
                Kill(process);
                await process.WaitForExitAsync(CancellationToken.None);
            }
        }
        finally
        {
            _pending.TryRemove((workspace, kind), out _);
            if (staging is not null)
            {
                try { Directory.Delete(staging, recursive: true); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
        }
    }

    private static void Kill(Process process)
    {
        try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        catch (InvalidOperationException) { }
    }

    [GeneratedRegex(@"\x1B\[[0-9;]*[a-zA-Z]")]
    private static partial Regex TerminalCodes();

    [GeneratedRegex(@"(?m)^\s*([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\s*$")]
    private static partial Regex DeviceCode();

    [GeneratedRegex(@"(?m)^\s*(https://[^\s]+)[ \t]*\r?\n")]
    private static partial Regex LoginUrl();

    private static CliLoginPrompt? Parse(string text, bool codex)
    {
        var plain = TerminalCodes().Replace(text, "");
        foreach (Match match in LoginUrl().Matches(plain))
        {
            if (!Uri.TryCreate(match.Groups[1].Value, UriKind.Absolute, out var url) ||
                url.Scheme != "https" || !url.IsDefaultPort || url.UserInfo.Length != 0) continue;
            if (codex && url.Host == "auth.openai.com" && url.AbsolutePath == "/codex/device" &&
                DeviceCode().Match(plain) is { Success: true } code)
                return new(new Uri("https://auth.openai.com/codex/device"), code.Groups[1].Value);
            if (!codex && url.Host == "claude.ai" && url.AbsolutePath == "/oauth/authorize" &&
                (url.Query.Length > 1 || url.Fragment.Length > 1))
                return new(url, null);
        }
        return null;
    }
}
