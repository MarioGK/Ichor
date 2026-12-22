using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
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
    private readonly ConcurrentDictionary<(WorkspaceId, TeamSubscriptionKind, string), byte> _pending = new();

    private NativeCliModelClient Client(TeamSubscriptionKind kind) => kind switch
    {
        TeamSubscriptionKind.CodexCli => new CodexCliModelClient(homes, options),
        TeamSubscriptionKind.ClaudeCodeCli => new ClaudeCodeCliModelClient(homes, options),
        TeamSubscriptionKind.AntigravityCli => new AntigravityCliModelClient(homes, options),
        TeamSubscriptionKind.OpenCodeCli => new OpenCodeCliModelClient(homes, options),
        _ => throw new ArgumentOutOfRangeException(nameof(kind))
    };

    public WorkspaceCliStatus Status(ViewerContext viewer, TeamSubscriptionKind kind, string? accountId = null)
    {
        if (viewer.Role != WorkspaceRole.Owner) throw new UnauthorizedAccessException();
        using var client = Client(kind);
        var executable = client.ResolveExecutable();
        return new(executable is not null, executable is not null && (client.Cli == NativeCliKind.Antigravity
                ? homes.AntigravitySignedIn(executable, viewer.WorkspaceId, accountId) : client.Cli != NativeCliKind.OpenCode && homes.HasLogin(viewer.WorkspaceId, client.Cli, accountId)),
            executable is "/opt/noe/on-demand/bin/claude" or "/opt/noe/on-demand/bin/agy" or "/opt/noe/on-demand/bin/opencode");
    }

    public async Task<WorkspaceCliStatus> StatusAsync(ViewerContext viewer, TeamSubscriptionKind kind,
        CancellationToken ct, string? accountId = null)
    {
        var status = Status(viewer, kind, accountId);
        if (kind != TeamSubscriptionKind.OpenCodeCli || !status.Available) return status;
        try
        {
            var output = await OpenCodeAuthAsync(viewer.WorkspaceId, ["auth", "list", "--format", "json"],
                null, ct, accountId);
            using var document = JsonDocument.Parse(output);
            var signedIn = document.RootElement.ValueKind == JsonValueKind.Array &&
                document.RootElement.EnumerateArray().Any(integration =>
                    integration.TryGetProperty("connections", out var connections) &&
                    connections.ValueKind == JsonValueKind.Array &&
                    connections.EnumerateArray().Any(connection =>
                        connection.TryGetProperty("type", out var type) &&
                        type.ValueKind == JsonValueKind.String && type.GetString() == "credential"));
            return status with { SignedIn = signedIn };
        }
        catch (Exception ex) when (!ct.IsCancellationRequested &&
            ex is IOException or JsonException or InvalidOperationException or OperationCanceledException)
        {
            return status;
        }
    }

    public async Task ImportOpenCodeAsync(ViewerContext viewer, string credentials,
        Func<CancellationToken, Task<bool>> sessionIsCurrent, CancellationToken ct, string? accountId = null)
    {
        if (viewer.Role != WorkspaceRole.Owner || !await sessionIsCurrent(ct) ||
            !await identity.ExecuteAsync(tx => tx.FindMember(viewer.WorkspaceId, viewer.UserId) is
                { RemovedAt: null, Role: WorkspaceRole.Owner } &&
                tx.FindUser(viewer.UserId)?.Account is { DisabledAt: null }, ct))
            throw new UnauthorizedAccessException();

        if (credentials.Length is 0 or > 32_768)
            throw new InvalidDataException("Invalid OpenCode credential export");
        try
        {
            using var document = JsonDocument.Parse(credentials);
            if (document.RootElement.ValueKind != JsonValueKind.Array ||
                document.RootElement.GetArrayLength() == 0)
                throw new InvalidDataException("Invalid OpenCode credential export");
        }
        catch (JsonException)
        {
            throw new InvalidDataException("Invalid OpenCode credential export");
        }

        var key = (viewer.WorkspaceId, TeamSubscriptionKind.OpenCodeCli, accountId ?? "");
        if (!_pending.TryAdd(key, 0))
            throw new InvalidOperationException("An OpenCode import is already in progress");
        try
        {
            if (!await sessionIsCurrent(ct)) throw new UnauthorizedAccessException();
            await OpenCodeAuthAsync(viewer.WorkspaceId, ["auth", "import"], credentials, ct, accountId);
        }
        finally
        {
            _pending.TryRemove(key, out _);
        }
    }

    private async Task<string> OpenCodeAuthAsync(WorkspaceId workspace, string[] arguments,
        string? input, CancellationToken ct, string? accountId = null)
    {
        using var client = Client(TeamSubscriptionKind.OpenCodeCli);
        var executable = client.ResolveExecutable()
            ?? throw new InvalidOperationException("OpenCode CLI unavailable");
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(input is null ? TimeSpan.FromSeconds(10) : TimeSpan.FromMinutes(3));
        var token = deadline.Token;
        var home = homes.EnsureHome(workspace, NativeCliKind.OpenCode, accountId);
        var run = homes.CreateRunDirectory(workspace);
        try
        {
            var start = new ProcessStartInfo(executable)
            {
                WorkingDirectory = run, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            };
            client.BuildEnvironment(start.Environment, home, run, null);
            start.ArgumentList.Add("--standalone");
            foreach (var argument in arguments) start.ArgumentList.Add(argument);

            token.ThrowIfCancellationRequested();
            using var process = Process.Start(start) ?? throw new InvalidOperationException("Could not start OpenCode");
            using var stop = token.Register(() => Kill(process));
            try
            {
                var stderr = process.StandardError.BaseStream.CopyToAsync(Stream.Null, token);
                Task<string>? status = input is null ? process.StandardOutput.ReadToEndAsync(token) : null;
                Task stdout = (Task?)status ?? process.StandardOutput.BaseStream.CopyToAsync(Stream.Null, token);
                if (input is not null) await process.StandardInput.WriteAsync(input.AsMemory(), token);
                process.StandardInput.Close();
                await process.WaitForExitAsync(token);
                await Task.WhenAll(stderr, stdout);
                if (process.ExitCode != 0)
                    throw new InvalidOperationException("OpenCode could not complete the account operation");
                return status is null ? "" : await status;
            }
            catch (IOException)
            {
                throw new InvalidOperationException("OpenCode could not complete the account operation");
            }
            finally
            {
                Kill(process);
                await process.WaitForExitAsync(CancellationToken.None);
            }
        }
        finally
        {
            try { Directory.Delete(run, recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }

    public async Task SignInAsync(ViewerContext viewer, TeamSubscriptionKind kind,
        Func<CliLoginPrompt, CancellationToken, Task<string?>> prompt,
        Func<CancellationToken, Task<bool>> sessionIsCurrent, CancellationToken ct, string? accountId = null)
    {
        if (kind == TeamSubscriptionKind.OpenCodeCli)
            throw new InvalidOperationException("Use the OpenCode credential import.");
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
        var antigravity = kind == TeamSubscriptionKind.AntigravityCli;
        using var client = Client(kind);
        var executable = client.ResolveExecutable()
            ?? throw new InvalidOperationException("CLI unavailable");
        var pendingKey = (workspace, kind, accountId ?? "");
        if (!_pending.TryAdd(pendingKey, 0)) throw new InvalidOperationException("Sign-in already in progress");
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
            if (antigravity)
                NativeCliAccountHomes.BuildAntigravityEnvironment(start.Environment, staging);
            else
                client.BuildEnvironment(start.Environment, staging, staging, null);
            start.Environment.Remove("CI");
            start.Environment["BROWSER"] = OperatingSystem.IsWindows() ? "" : "/bin/false";
            var codex = kind == TeamSubscriptionKind.CodexCli;
            foreach (var arg in kind switch
            {
                TeamSubscriptionKind.CodexCli => new[] { "login", "--device-auth" },
                TeamSubscriptionKind.AntigravityCli => new[] { "login", "--no-browser" },
                _ => new[] { "auth", "login", "--claudeai" }
            })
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
                            var challenge = Parse(text, kind);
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
                if (antigravity)
                {
                    if (process.ExitCode != 0 || received == 0 ||
                        !NativeCliAccountHomes.AntigravitySignedInAt(executable, staging))
                        throw new InvalidOperationException("Provider did not confirm sign-in");
                    await Authorize();
                    // Promote the CLI's complete private home only after successful Google consent.
                    var destination = homes.Home(workspace, NativeCliKind.Antigravity, accountId);
                    var destinationParent = Path.GetDirectoryName(destination)!;
                    if (!Directory.Exists(destinationParent))
                    {
                        homes.EnsureHome(workspace, NativeCliKind.Antigravity, accountId);
                        Directory.Delete(destination, recursive: false);
                    }
                    string? previous = null;
                    if (Directory.Exists(destination))
                    {
                        homes.EnsureHome(workspace, NativeCliKind.Antigravity, accountId);
                        previous = staging + ".previous";
                        Directory.Move(destination, previous);
                    }
                    try { Directory.Move(staging, destination); }
                    catch
                    {
                        if (previous is not null) Directory.Move(previous, destination);
                        throw;
                    }
                    staging = previous;
                    return;
                }
                var file = new FileInfo(Path.Combine(staging, NativeCliAccountHomes.LoginFileName(client.Cli)));
                if (process.ExitCode != 0 || received == 0 || !file.Exists || file.Length == 0 ||
                    (file.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException("Provider did not confirm sign-in");
                await Authorize();
                var home = homes.EnsureHome(workspace, client.Cli, accountId);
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
            _pending.TryRemove(pendingKey, out _);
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

    internal static CliLoginPrompt? Parse(string text, TeamSubscriptionKind kind)
    {
        var plain = TerminalCodes().Replace(text, "");
        foreach (Match match in LoginUrl().Matches(plain))
        {
            if (!Uri.TryCreate(match.Groups[1].Value, UriKind.Absolute, out var url) ||
                url.Scheme != "https" || !url.IsDefaultPort || url.UserInfo.Length != 0) continue;
            if (kind == TeamSubscriptionKind.CodexCli && url.Host == "auth.openai.com" && url.AbsolutePath == "/codex/device" &&
                DeviceCode().Match(plain) is { Success: true } code)
                return new(new Uri("https://auth.openai.com/codex/device"), code.Groups[1].Value);
            if (kind == TeamSubscriptionKind.ClaudeCodeCli && url.Host == "claude.ai" && url.AbsolutePath == "/oauth/authorize" &&
                (url.Query.Length > 1 || url.Fragment.Length > 1))
                return new(url, null);
            if (kind == TeamSubscriptionKind.AntigravityCli && url.Host == "accounts.google.com" &&
                url.AbsolutePath is "/o/oauth2/auth" or "/o/oauth2/v2/auth" && url.Query.Length > 1)
                return new(url, null);
        }
        return null;
    }
}
