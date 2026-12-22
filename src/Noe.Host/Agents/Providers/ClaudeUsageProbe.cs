using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Reads a workspace's Claude subscription limits from Anthropic's OAuth usage endpoint, the same call the
/// Claude CLI makes for <c>/usage</c>, so limits show without waiting for a run.
/// </summary>
/// <remarks>
/// The access token comes only from the workspace's own Claude home. The probe never renews an expired token itself:
/// refresh tokens rotate, and writing the credentials file here could race the CLI. It asks the CLI to do it
/// (<see cref="ClaudeSignInRenewal"/>) and reads the file again.
/// Redirects are not followed, so the token is sent to <see cref="UsageUri"/> and nowhere else.
/// </remarks>
public sealed record ClaudeUsageReport(IReadOnlyDictionary<string, WorkspaceRateWindow> Windows, IReadOnlyList<WorkspaceQuotaNote> Notes,
    WorkspaceQuotaIssue? Issue = null)
{
    public static readonly ClaudeUsageReport Empty = new(new Dictionary<string, WorkspaceRateWindow>(StringComparer.Ordinal), []);
}

public sealed class ClaudeUsageProbe
{
    internal static readonly Uri UsageUri = new("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1");
    internal const string UserAgent = "claude-cli/2.1.280 (external, cli)";
    internal const string OAuthBeta = "oauth-2025-04-20";

    private const int MaxCredentialsBytes = 64 * 1024;
    private const int MaxResponseBytes = 256 * 1024;
    private static readonly TimeSpan CacheFor = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan KeepLastGoodFor = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan ExpirySkew = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan RenewalPause = TimeSpan.FromMinutes(5);

    private static readonly WorkspaceQuotaIssue NotSignedIn = new("claude", "Not signed in", true);
    private static readonly WorkspaceQuotaIssue SignInExpired = new("claude", "The sign-in expired and could not be renewed", true);
    private static readonly WorkspaceQuotaIssue SignInRefused = new("claude", "Claude does not let this sign-in read its limits", true);
    private static readonly WorkspaceQuotaIssue Busy = new("claude", "Claude is limiting usage checks right now", false);
    private static readonly WorkspaceQuotaIssue NoAnswer = new("claude", "Claude did not answer the usage check", false);

    private static readonly Lazy<SocketsHttpHandler> s_sharedHandler = new(() => new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        PooledConnectionLifetime = TimeSpan.FromMinutes(10),
        PooledConnectionIdleTimeout = TimeSpan.FromMinutes(2),
        ConnectTimeout = TimeSpan.FromSeconds(10),
        AutomaticDecompression = DecompressionMethods.All,
    });

    private static readonly (string Key, string Pool, string Window, TimeSpan Period)[] WindowDefs =
    [
        ("five_hour", "All models", "5-hour", TimeSpan.FromHours(5)),
        ("seven_day", "All models", "7-day", TimeSpan.FromDays(7)),
        ("seven_day_opus", "Opus", "7-day", TimeSpan.FromDays(7)),
        ("seven_day_sonnet", "Sonnet", "7-day", TimeSpan.FromDays(7)),
        ("seven_day_oauth_apps", "OAuth apps", "7-day", TimeSpan.FromDays(7)),
        ("seven_day_cowork", "Cowork", "7-day", TimeSpan.FromDays(7)),
        ("seven_day_overage_included", "Plan models", "7-day", TimeSpan.FromDays(7)),
    ];

    private readonly NativeCliAccountHomes _homes;
    private readonly HttpMessageInvoker _invoker;
    private readonly TimeProvider _clock;
    private readonly Func<WorkspaceId, string?, CancellationToken, Task>? _renew;
    private readonly ConcurrentDictionary<(WorkspaceId, string), Account> _accounts = new();

    private sealed class Account
    {
        public SemaphoreSlim Gate { get; } = new(1, 1);
        public Entry? Last { get; set; }
        public DateTimeOffset RenewedAt { get; set; }
    }

    private sealed record Entry(DateTime LoginWrite, DateTimeOffset FetchedAt, ClaudeUsageReport Report);

    internal sealed record Credentials(string AccessToken, DateTimeOffset? ExpiresAt, string? Plan);

    /// <param name="renew">Asks the Claude CLI to renew the workspace's expired sign-in in its own home.</param>
    public ClaudeUsageProbe(NativeCliAccountHomes homes, HttpMessageHandler? handler = null, TimeProvider? clock = null,
        Func<WorkspaceId, CancellationToken, Task>? renew = null)
        : this(homes, handler, clock, renew is null ? null : (ws, _, ct) => renew(ws, ct))
    {
    }

    public ClaudeUsageProbe(NativeCliAccountHomes homes, HttpMessageHandler? handler, TimeProvider? clock,
        Func<WorkspaceId, string?, CancellationToken, Task>? renew)
    {
        _renew = renew;
        _homes = homes;
        _invoker = new HttpMessageInvoker(handler ?? s_sharedHandler.Value, disposeHandler: false);
        _clock = clock ?? TimeProvider.System;
    }

    /// <summary>Windows keyed by Anthropic's limit type plus account notes, or an empty report without a usable sign-in.</summary>
    public async Task<ClaudeUsageReport> ReadAsync(
        WorkspaceId workspace, bool refresh, CancellationToken ct, string? accountId = null)
    {
        var requested = _clock.GetUtcNow();
        var account = _accounts.GetOrAdd((workspace, accountId ?? ""), static _ => new());
        await account.Gate.WaitAsync(ct);
        try
        {
            if (LoginFile(workspace, accountId) is not { } login)
            {
                account.Last = null;
                return ClaudeUsageReport.Empty with { Issue = NotSignedIn };
            }

            var loginWrite = File.GetLastWriteTimeUtc(login);
            if (account.Last is { } last && last.LoginWrite != loginWrite) account.Last = null;
            var now = _clock.GetUtcNow();
            if (account.Last is { } cached && now - cached.FetchedAt < CacheFor && (!refresh || cached.FetchedAt >= requested))
                return cached.Report;

            while (true)
            {
                var credentials = ReadCredentials(login);
                if (credentials is null) return LastGood(account, now, SignInExpired);
                var expired = credentials.ExpiresAt is { } expires && expires <= now + ExpirySkew;
                if (!expired)
                {
                    var (status, report) = await FetchAsync(credentials, ct);
                    if (report is not null)
                    {
                        if (LoginFile(workspace, accountId) is null || File.GetLastWriteTimeUtc(login) != loginWrite) return ClaudeUsageReport.Empty;
                        account.Last = new(loginWrite, _clock.GetUtcNow(), report);
                        return report;
                    }
                    if (status != HttpStatusCode.Unauthorized)
                        return LastGood(account, now, status switch
                        {
                            HttpStatusCode.Forbidden => SignInRefused,
                            HttpStatusCode.TooManyRequests => Busy,
                            _ => NoAnswer
                        });
                }

                // One renewal at a time, and not again right away: a revoked sign-in cannot be renewed.
                if (_renew is null || now - account.RenewedAt < RenewalPause) return LastGood(account, now, SignInExpired);
                account.RenewedAt = now;
                await _renew(workspace, accountId, ct);
                if (LoginFile(workspace, accountId) is null) return ClaudeUsageReport.Empty with { Issue = NotSignedIn };
                if (File.GetLastWriteTimeUtc(login) == loginWrite) return LastGood(account, now, SignInExpired);
                loginWrite = File.GetLastWriteTimeUtc(login);
                now = _clock.GetUtcNow();
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return ClaudeUsageReport.Empty with { Issue = NoAnswer };
        }
        finally
        {
            account.Gate.Release();
        }
    }

    private static ClaudeUsageReport LastGood(Account account, DateTimeOffset now, WorkspaceQuotaIssue issue) =>
        account.Last is { } last && now - last.FetchedAt < KeepLastGoodFor ? last.Report : ClaudeUsageReport.Empty with { Issue = issue };

    private string? LoginFile(WorkspaceId workspace, string? accountId) =>
        _homes.HasLogin(workspace, NativeCliKind.ClaudeCode, accountId)
            ? Path.Combine(_homes.Home(workspace, NativeCliKind.ClaudeCode, accountId), NativeCliAccountHomes.LoginFileName(NativeCliKind.ClaudeCode))
            : null;

    internal static Credentials? ReadCredentials(string path)
    {
        var info = new FileInfo(path);
        if (!info.Exists || info.Length is 0 or > MaxCredentialsBytes || (info.Attributes & FileAttributes.ReparsePoint) != 0)
            return null;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllBytes(path));
            if (!doc.RootElement.TryGetProperty("claudeAiOauth", out var oauth) || oauth.ValueKind != JsonValueKind.Object ||
                GetString(oauth, "accessToken") is not { Length: >= 20 and <= 4096 } token ||
                !token.All(c => c is > ' ' and <= '~'))
                return null;

            DateTimeOffset? expires = oauth.TryGetProperty("expiresAt", out var exp) && exp.ValueKind == JsonValueKind.Number &&
                exp.TryGetInt64(out var ms) && ms is > 0 and < 253402300799999
                ? DateTimeOffset.FromUnixTimeMilliseconds(ms) : null;
            return new(token, expires, Plan(GetString(oauth, "subscriptionType"), GetString(oauth, "rateLimitTier")));
        }
        catch (JsonException)
        {
            return null;
        }
    }

    internal static string? Plan(string? subscriptionType, string? rateLimitTier)
    {
        var tier = rateLimitTier?.Trim().ToLowerInvariant() ?? "";
        if (tier.EndsWith("claude_max_20x", StringComparison.Ordinal)) return "Max 20x";
        if (tier.EndsWith("claude_max_5x", StringComparison.Ordinal)) return "Max 5x";
        return subscriptionType?.Trim().ToLowerInvariant() switch
        {
            "max" => "Max",
            "pro" => "Pro",
            "team" => "Team",
            "enterprise" => "Enterprise",
            "free" => "Free",
            _ => null
        };
    }

    private async Task<(HttpStatusCode? Status, ClaudeUsageReport? Report)> FetchAsync(Credentials credentials, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(RequestTimeout);
        using var request = new HttpRequestMessage(HttpMethod.Get, UsageUri);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credentials.AccessToken);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        request.Headers.TryAddWithoutValidation("User-Agent", UserAgent);
        request.Headers.TryAddWithoutValidation("anthropic-beta", OAuthBeta);
        try
        {
            using var response = await _invoker.SendAsync(request, timeout.Token);
            if (response.StatusCode != HttpStatusCode.OK) return (response.StatusCode, null);
            if (response.Content.Headers.ContentLength is > MaxResponseBytes) return (response.StatusCode, null);
            await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
            using var buffer = new MemoryStream();
            var chunk = new byte[16 * 1024];
            int read;
            while ((read = await stream.ReadAsync(chunk, timeout.Token)) > 0)
            {
                if (buffer.Length + read > MaxResponseBytes) return (response.StatusCode, null);
                buffer.Write(chunk, 0, read);
            }
            using var doc = JsonDocument.Parse(buffer.ToArray());
            return (response.StatusCode, Parse(doc.RootElement, _clock.GetUtcNow(), credentials.Plan));
        }
        catch (Exception ex) when (ex is HttpRequestException or JsonException or IOException ||
                                   (ex is OperationCanceledException && !ct.IsCancellationRequested))
        {
            return (null, null);
        }
    }

    /// <summary>Maps the usage payload to windows and notes. Utilization is a percent; extra usage amounts are cents.</summary>
    internal static ClaudeUsageReport? Parse(JsonElement usage, DateTimeOffset observedAt, string? plan)
    {
        if (usage.ValueKind != JsonValueKind.Object) return null;
        var windows = new Dictionary<string, WorkspaceRateWindow>(StringComparer.Ordinal);
        foreach (var (key, pool, label, period) in WindowDefs)
        {
            if (!usage.TryGetProperty(key, out var entry) || entry.ValueKind != JsonValueKind.Object ||
                Number(entry, "utilization") is not { } used)
                continue;
            var resets = Time(entry, "resets_at");
            if (resets is { } r && r <= observedAt) resets = null;
            windows[key] = new("claude", pool, label, Math.Clamp(used, 0, 100), resets, observedAt, period, plan);
        }

        ReadLimitRows(usage, windows, observedAt, plan);

        if (usage.TryGetProperty("extra_usage", out var extra) && extra.ValueKind == JsonValueKind.Object &&
            extra.TryGetProperty("is_enabled", out var enabled) && enabled.ValueKind == JsonValueKind.True &&
            Number(extra, "utilization") is { } extraUsed)
        {
            var label = Number(extra, "used_credits") is { } spent && Number(extra, "monthly_limit") is { } limit && limit > 0
                ? $"Overage ({Usd(spent)} of {Usd(limit)})"
                : "Overage";
            windows["overage"] = new("claude", "Extra usage", label, Math.Clamp(extraUsed, 0, 100), null, observedAt, null, plan);
        }

        var recognized = windows.Count > 0 || usage.TryGetProperty("limits", out _) || usage.TryGetProperty("five_hour", out _) || usage.TryGetProperty("seven_day", out _);
        return recognized ? new(windows, ResetGrants(usage)) : null;
    }

    /// <summary>
    /// The newer <c>limits</c> rows: <c>session</c>, <c>weekly_all</c> and one <c>weekly_scoped</c> row per model with its own
    /// allowance. A window that also has a field of its own is already read.
    /// </summary>
    private static void ReadLimitRows(JsonElement usage, Dictionary<string, WorkspaceRateWindow> windows, DateTimeOffset observedAt, string? plan)
    {
        if (!usage.TryGetProperty("limits", out var rows) || rows.ValueKind != JsonValueKind.Array) return;
        foreach (var row in rows.EnumerateArray().Take(16))
        {
            if (row.ValueKind != JsonValueKind.Object || Number(row, "percent") is not { } used) continue;
            (string Key, string Pool, string Window, TimeSpan Period)? target = GetString(row, "kind") switch
            {
                "session" => ("five_hour", "All models", "5-hour", TimeSpan.FromHours(5)),
                "weekly_all" => ("seven_day", "All models", "7-day", TimeSpan.FromDays(7)),
                "weekly_scoped" when ScopeName(row) is { } name =>
                    ("seven_day_" + name.ToLowerInvariant(), name, "7-day", TimeSpan.FromDays(7)),
                _ => null
            };
            if (target is not { } t || windows.ContainsKey(t.Key)) continue;
            var resets = Time(row, "resets_at");
            if (resets is { } r && r <= observedAt) resets = null;
            windows[t.Key] = new("claude", t.Pool, t.Window, Math.Clamp(used, 0, 100), resets, observedAt, t.Period, plan);
        }
    }

    private static string? ScopeName(JsonElement row)
    {
        if (!row.TryGetProperty("scope", out var scope) || scope.ValueKind != JsonValueKind.Object ||
            !scope.TryGetProperty("model", out var model) || GetString(model, "display_name") is not { } name)
            return null;
        name = name.Trim();
        return name.Length is > 0 and <= 40 && !name.Any(char.IsControl) ? name : null;
    }

    /// <summary>Weekly reset grants (<c>cedar_ember</c>): one-off resets the account can still use.</summary>
    private static IReadOnlyList<WorkspaceQuotaNote> ResetGrants(JsonElement usage)
    {
        if (!usage.TryGetProperty("cedar_ember", out var cedar) || cedar.ValueKind != JsonValueKind.Object ||
            !cedar.TryGetProperty("eligible", out var eligible) || eligible.ValueKind != JsonValueKind.True ||
            !cedar.TryGetProperty("grants", out var grants) || grants.ValueKind != JsonValueKind.Array)
            return [];
        var left = 0;
        DateTimeOffset? soonest = null;
        var details = new List<string>();
        foreach (var grant in grants.EnumerateArray().Take(16))
        {
            if (grant.ValueKind != JsonValueKind.Object || Number(grant, "resets_left") is not { } count || count < 1 || count > 1000)
                continue;
            var n = (int)count;
            left += n;
            var ends = Time(grant, "ends_at");
            if (ends is { } e && (soonest is null || e < soonest)) soonest = e;
            var label = GetString(grant, "label") is { Length: > 0 and <= 80 } text && !text.Any(char.IsControl) ? text.Trim() : "Reset grant";
            var total = Number(grant, "resets_total") is { } t && t >= n && t <= 1000 ? $" of {(int)t}" : "";
            details.Add($"{label}: {n}{total} left" + (ends is { } end ? $", ends {end:MMM d, HH:mm} UTC" : ""));
        }
        return left == 0 ? [] :
        [
            new("claude", "All models", "reset", left == 1 ? "1 reset grant" : $"{left} reset grants",
                string.Join("; ", details), soonest)
        ];
    }

    private static string Usd(double cents)
    {
        var dollars = cents / 100;
        return "$" + (Math.Abs(dollars) >= 100 && dollars == Math.Floor(dollars)
            ? dollars.ToString("0", CultureInfo.InvariantCulture)
            : dollars.ToString("0.00", CultureInfo.InvariantCulture));
    }

    private static double? Number(JsonElement row, string key) =>
        row.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.Number &&
        value.TryGetDouble(out var number) && double.IsFinite(number) ? number : null;

    private static DateTimeOffset? Time(JsonElement row, string key) =>
        GetString(row, key) is { } text &&
        DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at)
            ? at.ToUniversalTime() : null;

    private static string? GetString(JsonElement row, string key) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(key, out var value) &&
        value.ValueKind == JsonValueKind.String ? value.GetString() : null;
}
