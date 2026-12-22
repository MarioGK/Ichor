using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Ui;
using Noe.Host.Agents.Providers;
using Noe.Primitives;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// What one call may use to sign in. <paramref name="AccessToken"/> is set for a workspace CLI sign-in that can be renewed.
/// </summary>
internal sealed record ServerCredential(string? Secret, CallLogin? Login, string? AccessToken = null);

/// <summary>
/// Turns a workspace's CLI sign-in into a credential for one call on another server. The coordinator stays the only holder
/// of the sign-in: a server receives the current access token, never the refresh token, so two machines can never
/// rotate the same sign-in against each other. Renewal happens here, before the token expires.
/// </summary>
internal sealed class ServerCredentials(NativeCliAccountHomes homes, Func<WorkspaceId, string?, CancellationToken, Task>? renewClaude = null,
    Func<WorkspaceId, string?, CancellationToken, Task>? renewCodex = null, TimeProvider? time = null, ILogger? logger = null,
    Func<WorkspaceId, string?, CancellationToken, Task>? renewAntigravity = null)
{
    private static readonly TimeSpan Margin = TimeSpan.FromMinutes(4);
    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private readonly ConcurrentDictionary<(WorkspaceId, NativeCliKind, string?), SemaphoreSlim> _renewals = new();

    public static NativeCliKind? CliOf(NoeModelEndpoint endpoint) => endpoint.Kind switch
    {
        TeamSubscriptionKind.CodexCli => NativeCliKind.Codex,
        TeamSubscriptionKind.ClaudeCodeCli => NativeCliKind.ClaudeCode,
        TeamSubscriptionKind.AntigravityCli => NativeCliKind.Antigravity,
        TeamSubscriptionKind.OpenCodeCli => NativeCliKind.OpenCode,
        _ => null,
    };

    /// <param name="refused">An access token the provider just refused, so it needs renewing even if it looks valid.</param>
    public async Task<ServerCredential> ForAsync(NoeModelRequest request, string? refused, CancellationToken ct)
    {
        var secret = string.IsNullOrWhiteSpace(request.Credential?.Value) ? null : request.Credential.Value.Trim();
        if (secret is not null || CliOf(request.Endpoint) is not { } cli) return new(secret, null);
        if (request.Endpoint.WorkspaceId is not { } workspace)
            throw new NoeModelException(NoeModelErrorKind.Auth, "A subscription CLI needs a workspace-scoped endpoint.");
        var account = request.Endpoint.AccountId is { Length: > 0 } id ? id : null;
        return cli switch
        {
            NativeCliKind.ClaudeCode => await ClaudeAsync(workspace, account, refused, ct),
            NativeCliKind.Codex => await CodexAsync(workspace, account, refused, ct),
            NativeCliKind.OpenCode => new(null, OpenCode(workspace, account)),
            NativeCliKind.Antigravity => await AntigravityAsync(workspace, account, refused, ct),
            _ => throw new NoeModelException(NoeModelErrorKind.ModelUnavailable, "This subscription cannot run on a server."),
        };
    }

    private async Task<ServerCredential> ClaudeAsync(WorkspaceId workspace, string? account, string? refused, CancellationToken ct)
    {
        var path = LoginPath(workspace, account, NativeCliKind.ClaudeCode, "Claude Code CLI");
        var current = ClaudeUsageProbe.ReadCredentials(path);
        if (Stale(current?.ExpiresAt) || refused is not null && current?.AccessToken == refused)
        {
            await RenewAsync(workspace, account, NativeCliKind.ClaudeCode, renewClaude,
                () => ClaudeUsageProbe.ReadCredentials(path) is { } c && c.AccessToken != current?.AccessToken, ct);
            current = ClaudeUsageProbe.ReadCredentials(path);
        }
        return current is { } ready && !(ready.ExpiresAt <= _time.GetUtcNow())
            ? new(ready.AccessToken, null, ready.AccessToken) : throw Expired("Claude Code CLI");
    }

    private async Task<ServerCredential> CodexAsync(WorkspaceId workspace, string? account, string? refused, CancellationToken ct)
    {
        var path = LoginPath(workspace, account, NativeCliKind.Codex, "Codex CLI");
        var current = ReadCodex(path);
        if (current?.ApiKey is { } key) return new(key, null);
        if (Stale(current?.ExpiresAt) || refused is not null && current?.Access == refused)
        {
            await RenewAsync(workspace, account, NativeCliKind.Codex, renewCodex,
                () => ReadCodex(path) is { } c && c.Access != current?.Access, ct);
            current = ReadCodex(path);
        }
        return current is { Login: { } login } ready && !(ready.ExpiresAt <= _time.GetUtcNow())
            ? new(null, new(NativeCliKind.Codex, "auth.json", login), ready.Access) : throw Expired("Codex CLI");
    }

    /// <summary>Where the Antigravity CLI keeps its sign-in, relative to its home.</summary>
    internal const string AntigravityLogin = ".gemini/antigravity-cli/antigravity-oauth-token";

    private async Task<ServerCredential> AntigravityAsync(WorkspaceId workspace, string? account, string? refused, CancellationToken ct)
    {
        const string name = "Antigravity CLI";
        var path = Path.Combine(homes.Home(workspace, NativeCliKind.Antigravity, account), AntigravityLogin);
        var current = ReadAntigravity(path) ?? throw SignedOut(name);
        if (Stale(current.ExpiresAt) || refused is not null && current.Access == refused)
        {
            await RenewAsync(workspace, account, NativeCliKind.Antigravity, renewAntigravity,
                () => ReadAntigravity(path) is { } c && c.Access != current.Access, ct);
            current = ReadAntigravity(path);
        }
        return current is { } ready && ready.ExpiresAt > _time.GetUtcNow()
            ? new(null, new(NativeCliKind.Antigravity, AntigravityLogin, ready.Login), ready.Access) : throw Expired(name);
    }

    private sealed record AntigravityToken(string Access, DateTimeOffset ExpiresAt, string Login);

    private static AntigravityToken? ReadAntigravity(string path)
    {
        try
        {
            if (new FileInfo(path) is not { Exists: true, Length: > 0 and <= 64 * 1024 } file ||
                (file.Attributes & FileAttributes.ReparsePoint) != 0 ||
                JsonNode.Parse(File.ReadAllBytes(path)) is not JsonObject root || root["token"] is not JsonObject token ||
                (string?)token["access_token"] is not { Length: > 0 } access ||
                !DateTimeOffset.TryParse((string?)token["expiry"], System.Globalization.CultureInfo.InvariantCulture, out var expires)) return null;
            token["refresh_token"] = "";
            return new(access, expires, root.ToJsonString());
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            return null;
        }
    }

    private bool Stale(DateTimeOffset? expires) => expires is { } at && at - _time.GetUtcNow() < Margin;

    /// <summary>Parallel calls share one renewal.</summary>
    private async Task RenewAsync(WorkspaceId workspace, string? account, NativeCliKind cli, Func<WorkspaceId, string?, CancellationToken, Task>? renew,
        Func<bool> renewed, CancellationToken ct)
    {
        if (renew is null) return;
        var gate = _renewals.GetOrAdd((workspace, cli, account), _ => new(1, 1));
        await gate.WaitAsync(ct);
        try
        {
            if (renewed()) return;
            await renew(workspace, account, ct);
        }
        catch (Exception ex) when (ex is InvalidOperationException or IOException or NoeModelException)
        {
            // The old sign-in stays, and an expired one is reported to the user.
            logger?.LogWarning("Could not renew the {Cli} sign-in of workspace {Workspace}, account {Account}: {Reason}",
                cli, workspace, account ?? "default", NativeCliErrors.Summary(ex.Message, null));
        }
        finally { gate.Release(); }
    }

    private string LoginPath(WorkspaceId workspace, string? account, NativeCliKind cli, string name) => homes.HasLogin(workspace, cli, account)
        ? Path.Combine(homes.Home(workspace, cli, account), NativeCliAccountHomes.LoginFileName(cli)) : throw SignedOut(name);

    private static NoeModelException SignedOut(string name) =>
        new(NoeModelErrorKind.Auth, $"No {name} account is signed in for this workspace.") { Cause = NoeFailureCause.SignedOut };

    private static NoeModelException Expired(string name) =>
        new(NoeModelErrorKind.Auth, $"The {name} sign-in of this workspace has expired and could not be renewed.") { Cause = NoeFailureCause.SignInExpired };

    private sealed record CodexLogin(string? ApiKey, string? Access, DateTimeOffset? ExpiresAt, string? Login);

    private CodexLogin? ReadCodex(string path)
    {
        try
        {
            if (new FileInfo(path) is not { Exists: true, Length: > 0 and <= 256 * 1024 }) return null;
            var root = JsonNode.Parse(File.ReadAllBytes(path)) as JsonObject;
            if (root?["tokens"] is JsonObject tokens && (string?)tokens["access_token"] is { Length: > 0 } access)
            {
                tokens["refresh_token"] = "";
                // A recent date keeps the CLI from trying to refresh with the token it was not given.
                root["last_refresh"] = _time.GetUtcNow().UtcDateTime.ToString("O");
                root["OPENAI_API_KEY"] = null;
                return new(null, access, Expiry(access), root.ToJsonString());
            }
            return (string?)root?["OPENAI_API_KEY"] is { Length: > 0 } key ? new(key, null, null, null) : null;
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            return null;
        }
    }

    internal static DateTimeOffset? Expiry(string jwt)
    {
        try
        {
            if (jwt.Split('.') is not { Length: 3 } parts) return null;
            using var claims = JsonDocument.Parse(System.Buffers.Text.Base64Url.DecodeFromChars(parts[1]));
            return claims.RootElement.TryGetProperty("exp", out var exp) && exp.TryGetInt64(out var seconds)
                ? DateTimeOffset.FromUnixTimeSeconds(seconds) : null;
        }
        catch (Exception ex) when (ex is JsonException or FormatException or InvalidOperationException or ArgumentOutOfRangeException)
        {
            return null;
        }
    }

    /// <summary>Static provider keys only. An OAuth entry would need its refresh token, which stays here.</summary>
    private CallLogin? OpenCode(WorkspaceId workspace, string? account)
    {
        const string relative = ".local/share/opencode/auth.json";
        try
        {
            var path = Path.Combine(homes.Home(workspace, NativeCliKind.OpenCode, account), relative);
            if (new FileInfo(path) is not { Exists: true, Length: > 0 and <= 1024 * 1024 } ||
                JsonNode.Parse(File.ReadAllBytes(path)) is not JsonObject root) return null;
            var keys = new JsonObject();
            foreach (var (provider, entry) in root)
                if (entry is JsonObject item && (string?)item["type"] == "api") keys[provider] = item.DeepClone();
            return keys.Count == 0 ? null : new(NativeCliKind.OpenCode, relative, keys.ToJsonString());
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            return null;
        }
    }
}
