using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

public sealed record GitHubCliResponse(int StatusCode, string Body, bool RateLimited = false, DateTimeOffset? RetryAt = null);

/// <summary>Runs GitHub CLI with a separate private configuration directory for each workspace.</summary>
public sealed partial class WorkspaceGitHubCli(SqliteLiveWorkspaceStore store, IIdentityStore identity) : INoeReviewGitHubCli
{
    private readonly ConcurrentDictionary<WorkspaceId, SemaphoreSlim> _gates = new();

    private string Home(WorkspaceId workspace) => Path.Combine(store.DataDirectory, "github-cli",
        Sha256Digest.Compute(workspace.Value).Value);

    private static string? Executable =>
        (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Where(Path.IsPathFullyQualified)
            .Select(directory => Path.Combine(directory, OperatingSystem.IsWindows() ? "gh.exe" : "gh"))
            .FirstOrDefault(File.Exists);

    public bool Available => Executable is not null;
    public bool IsConnected(WorkspaceId workspace) => HasConfig(Home(workspace));

    bool INoeReviewGitHubCli.IsAvailable => Available;
    Task<bool> INoeReviewGitHubCli.HasAsync(WorkspaceId workspace, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(IsConnected(workspace));
    }

    async Task<NoeGitHubCliResponse> INoeReviewGitHubCli.GetAsync(
        WorkspaceId workspace, string host, string relative, CancellationToken ct)
    {
        if (!string.Equals(host, "github.com", StringComparison.OrdinalIgnoreCase))
            return new(HttpStatusCode.BadRequest, []);
        var response = await ApiAsync(workspace, "GET", relative, null, ct);
        return new((HttpStatusCode)response.StatusCode, Encoding.UTF8.GetBytes(response.Body),
            response.RateLimited, response.RetryAt);
    }

    private static bool HasConfig(string home) =>
        new FileInfo(Path.Combine(home, "hosts.yml")) is { Exists: true, Length: > 0 } file &&
        (file.Attributes & FileAttributes.ReparsePoint) == 0;

    private async Task RequireOwnerAsync(ViewerContext viewer, Func<CancellationToken, Task<bool>> sessionIsCurrent,
        CancellationToken ct)
    {
        if (viewer.Role != WorkspaceRole.Owner || !await sessionIsCurrent(ct) ||
            !await identity.ExecuteAsync(tx => tx.FindMember(viewer.WorkspaceId, viewer.UserId) is
                { RemovedAt: null, Role: WorkspaceRole.Owner } &&
                tx.FindUser(viewer.UserId)?.Account is { DisabledAt: null }, ct))
            throw new UnauthorizedAccessException();
    }

    public async Task SignInAsync(ViewerContext viewer, Func<Uri, string, CancellationToken, Task> onChallenge,
        Func<CancellationToken, Task<bool>> sessionIsCurrent, CancellationToken ct)
    {
        await RequireOwnerAsync(viewer, sessionIsCurrent, ct);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromMinutes(10));
        var token = deadline.Token;
        string home = Home(viewer.WorkspaceId);
        MakePrivateDirectory(Path.GetDirectoryName(home)!);
        string staging = home + "-" + Guid.NewGuid().ToString("N");
        MakePrivateDirectory(staging);
        try
        {
            using var process = Start(staging, "auth", "login", "--web", "--hostname", "github.com",
                "--git-protocol", "https", "--insecure-storage");
            using var stop = token.Register(() => Kill(process));
            process.StandardInput.Close();
            var challengeSent = 0;
            async Task ReadAsync(StreamReader stream)
            {
                while (await stream.ReadLineAsync(token) is { } line)
                {
                    var match = DeviceCode().Match(line);
                    if (!match.Success || Interlocked.Exchange(ref challengeSent, 1) != 0) continue;
                    try
                    {
                        await RequireOwnerAsync(viewer, sessionIsCurrent, token);
                        await onChallenge(new Uri("https://github.com/login/device"), match.Groups[1].Value, token);
                    }
                    catch
                    {
                        Kill(process);
                        throw;
                    }
                }
            }

            try
            {
                await Task.WhenAll(ReadAsync(process.StandardError), ReadAsync(process.StandardOutput));
                await process.WaitForExitAsync(token);
            }
            finally { Kill(process); }

            if (process.ExitCode != 0 || challengeSent == 0 || !HasConfig(staging))
                throw new InvalidOperationException("GitHub did not confirm sign-in.");

            var gate = _gates.GetOrAdd(viewer.WorkspaceId, _ => new SemaphoreSlim(1));
            await gate.WaitAsync(token);
            try
            {
                await RequireOwnerAsync(viewer, sessionIsCurrent, token);
                MakePrivateDirectory(home);
                File.Move(Path.Combine(staging, "hosts.yml"), Path.Combine(home, "hosts.yml"), overwrite: true);
            }
            finally { gate.Release(); }
        }
        finally { Directory.Delete(staging, recursive: true); }
    }

    public async Task DisconnectAsync(ViewerContext viewer, Func<CancellationToken, Task<bool>> sessionIsCurrent,
        CancellationToken ct)
    {
        var gate = _gates.GetOrAdd(viewer.WorkspaceId, _ => new SemaphoreSlim(1));
        await gate.WaitAsync(ct);
        try
        {
            await RequireOwnerAsync(viewer, sessionIsCurrent, ct);
            File.Delete(Path.Combine(Home(viewer.WorkspaceId), "hosts.yml"));
        }
        finally { gate.Release(); }
    }

    public async Task<GitHubCliResponse> ApiAsync(WorkspaceId workspace, string method, string path, string? json,
        CancellationToken ct)
    {
        // Callers pass a relative repository endpoint. Reject options, URI authorities and traversal.
        path = path.TrimStart('/');
        if (method is not ("GET" or "POST" or "PUT" or "PATCH" or "DELETE") ||
            !path.StartsWith("repos/", StringComparison.Ordinal) ||
            path.Any(c => char.IsControl(c) || c is '\\' or '#') ||
            path.Split('?')[0].Split('/').Any(s => Uri.UnescapeDataString(s) is ".." or "."))
            throw new ArgumentException("Invalid GitHub endpoint.", nameof(path));

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromMinutes(2));
        var token = deadline.Token;
        var gate = _gates.GetOrAdd(workspace, _ => new SemaphoreSlim(1));
        await gate.WaitAsync(token);
        try
        {
            if (!Available || !IsConnected(workspace)) return new(401, "");
            List<string> args = ["api", "--hostname", "github.com", "--include", "--method", method];
            if (json is not null) args.AddRange(["--input", "-"]);
            args.AddRange(["--", path]);
            using var process = Start(Home(workspace), [.. args]);
            using var stop = token.Register(() => Kill(process));
            var stdout = process.StandardOutput.ReadToEndAsync(token);
            var stderr = process.StandardError.ReadToEndAsync(token);
            if (json is not null) await process.StandardInput.WriteAsync(json.AsMemory(), token);
            process.StandardInput.Close();
            await process.WaitForExitAsync(token);
            await stderr;
            var response = await stdout;
            int end = response.IndexOf("\r\n\r\n", StringComparison.Ordinal);
            int delimiter = 4;
            if (end < 0)
            {
                end = response.IndexOf("\n\n", StringComparison.Ordinal);
                delimiter = 2;
            }
            var status = HttpStatus().Match(response);
            if (!status.Success || end < 0 || !int.TryParse(status.Groups[1].Value, out int code))
                return new(502, "");
            var headers = response[..end].Split('\n').Select(line => line.Trim()).ToArray();
            var reset = headers.FirstOrDefault(line => line.StartsWith("X-RateLimit-Reset:", StringComparison.OrdinalIgnoreCase));
            DateTimeOffset? retryAt = reset is not null && long.TryParse(reset.AsSpan("X-RateLimit-Reset:".Length),
                NumberStyles.Integer, CultureInfo.InvariantCulture, out long seconds) && seconds is >= 0 and <= 253402300799
                ? DateTimeOffset.FromUnixTimeSeconds(seconds) : null;
            bool rateLimited = code == 429 || code == 403 &&
                headers.Contains("X-RateLimit-Remaining: 0", StringComparer.OrdinalIgnoreCase);
            return new(code, response[(end + delimiter)..], rateLimited, retryAt);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return new(504, ""); }
        finally { gate.Release(); }
    }

    private static Process Start(string directory, params string[] args)
    {
        var start = new ProcessStartInfo(Executable ?? throw new InvalidOperationException("GitHub CLI is unavailable."))
        {
            WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        start.Environment.Clear();
        start.Environment["PATH"] = Environment.GetEnvironmentVariable("PATH");
        start.Environment["HOME"] = directory;
        start.Environment["GH_CONFIG_DIR"] = directory;
        start.Environment["GH_PROMPT_DISABLED"] = "1";
        start.Environment["GH_NO_UPDATE_NOTIFIER"] = "1";
        start.Environment["GH_NO_EXTENSION_UPDATE_NOTIFIER"] = "1";
        start.Environment["NO_COLOR"] = "1";
        start.Environment["BROWSER"] = OperatingSystem.IsWindows() ? "cmd /c exit 1" : "/bin/false";
        foreach (string arg in args) start.ArgumentList.Add(arg);
        return Process.Start(start) ?? throw new InvalidOperationException("GitHub CLI failed to start.");
    }

    private static void MakePrivateDirectory(string path)
    {
        var directory = OperatingSystem.IsWindows() ? Directory.CreateDirectory(path) :
            Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        if ((directory.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Invalid GitHub CLI configuration directory.");
    }

    private static void Kill(Process process)
    {
        try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        catch (InvalidOperationException) { }
    }

    [GeneratedRegex(@"\b([A-Z0-9]{4}-[A-Z0-9]{4})\b")]
    private static partial Regex DeviceCode();

    [GeneratedRegex(@"\AHTTP/\S+ (\d{3})\b")]
    private static partial Regex HttpStatus();
}
