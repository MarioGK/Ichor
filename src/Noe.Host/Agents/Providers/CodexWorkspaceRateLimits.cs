using System.Globalization;
using System.Text.Json;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

internal sealed class CodexWorkspaceRateLimits(
    NativeCliAccountHomes homes,
    CodexModelDiscovery appServer,
    INoeTeamSubscriptionService? teams = null,
    NoeAccountLoadBalancer? loadBalancer = null,
    TimeProvider? clock = null)
    : IWorkspaceRateLimits, IDisposable
{
    private static readonly TimeSpan CacheFor = TimeSpan.FromMinutes(1);
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;

    // Models and Analytics can mount at the same time in different tabs.
    // Serialize only reads for the same account so they share a single CLI call.
    private readonly WorkspaceQuotaCache<DateTime, WorkspaceQuotaReport> _cache = new(
        clock ?? TimeProvider.System,
        CacheFor,
        keepLastGoodFor: TimeSpan.Zero,
        WorkspaceQuotaReport.Empty,
        static (report, now) => report.Windows.Any(w => w.ResetsAt <= now));

    public void Dispose() => _cache.Dispose();

    public async Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct) =>
        (await ReadReportAsync(workspace, refresh, ct).ConfigureAwait(false)).Windows;

    public async Task<WorkspaceQuotaReport> ReadReportAsync(WorkspaceId workspace, bool refresh, CancellationToken ct)
    {
        var targets = await ResolveAccountsAsync(workspace, ct).ConfigureAwait(false);
        if (targets.Count == 0)
            return await ReadAccountAsync(workspace, null, null, null, null, refresh, ct).ConfigureAwait(false);

        var multi = targets.Count > 1;
        var reports = await Task.WhenAll(targets.Select(t =>
            ReadAccountAsync(workspace, t.AccountId, t.SubscriptionId, t.ProviderKey, multi ? t.Label : null, refresh, ct))).ConfigureAwait(false);
        var windows = reports.SelectMany(r => r.Windows).ToArray();
        var notes = reports.SelectMany(r => r.Notes).ToArray();
        var issues = reports.SelectMany(r => r.AllIssues).ToArray();
        return new(windows, notes, windows.Length == 0 ? issues.FirstOrDefault() : null, issues.Length > 0 ? issues : null);
    }

    private async Task<IReadOnlyList<(string SubscriptionId, string ProviderKey, string? AccountId, string Label)>> ResolveAccountsAsync(
        WorkspaceId workspace, CancellationToken ct)
    {
        if (teams is null) return [];
        try
        {
            var providers = await teams.ResolveTeamProvidersAsync(workspace, ct).ConfigureAwait(false);
            return providers
                .Where(p => p.Kind == TeamSubscriptionKind.CodexCli && string.IsNullOrWhiteSpace(p.DecryptedSecret))
                .Select(p => (p.SubscriptionId, p.ProviderKey, p.AccountId, p.DisplayName ?? p.ProviderKey))
                .ToArray();
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            return [];
        }
    }

    private async Task<WorkspaceQuotaReport> ReadAccountAsync(WorkspaceId workspace, string? accountId,
        string? subscriptionId, string? providerKey, string? label, bool refresh, CancellationToken ct)
    {
        var tagId = label is not null ? subscriptionId : null;
        var login = Path.Combine(homes.Home(workspace, NativeCliKind.Codex, accountId),
            NativeCliAccountHomes.LoginFileName(NativeCliKind.Codex));
        try
        {
            var result = await _cache.GetOrFetchResultAsync(
                workspace,
                refresh,
                _ => !homes.HasLogin(workspace, NativeCliKind.Codex, accountId)
                    ? ValueTask.FromResult((false, default(DateTime)))
                    : ValueTask.FromResult((true, File.GetLastWriteTimeUtc(login))),
                async (_, _, token) =>
                {
                    var response = await appServer.ReadRateLimitsAsync(workspace, token, accountId).ConfigureAwait(false);
                    var observedAt = _clock.GetUtcNow();
                    var report = ParseReport(response, observedAt, ReadSubscriptionUntil(login));
                    return QuotaFetchOutcome<WorkspaceQuotaReport>.Ok(report);
                },
                ct,
                verifyStampAfterFetch: true,
                accountId: accountId,
                hasMissingValue: true,
                missingValue: WorkspaceQuotaReport.Missing("codex", "Not signed in", needsSignIn: true)).ConfigureAwait(false);
            if (result.IsFresh && subscriptionId is not null && providerKey is not null && result.Value.Windows.Count > 0)
                loadBalancer?.UpdateQuota(workspace, subscriptionId, providerKey, result.Value.Windows);
            return Tag(result.Value, tagId, label);
        }
        catch (InvalidOperationException) when (!ct.IsCancellationRequested)
        {
            return WorkspaceQuotaReport.Missing("codex", "Codex did not answer the usage check", false, tagId, label);
        }
    }

    private static WorkspaceQuotaReport Tag(WorkspaceQuotaReport report, string? accountId, string? label) =>
        accountId is null ? report : new(
            report.Windows.Select(w => w with { AccountId = accountId, AccountLabel = label }).ToArray(),
            report.Notes.Select(n => n with { AccountId = accountId, AccountLabel = label }).ToArray(),
            report.Issue is null ? null : report.Issue with { AccountId = accountId, AccountLabel = label });

    /// <summary>Windows, plan, credit balance and reset credits from <c>account/rateLimits/read</c>.</summary>
    internal static WorkspaceQuotaReport ParseReport(JsonElement response, DateTimeOffset observedAt, DateTimeOffset? subscriptionUntil = null)
    {
        if (response.ValueKind != JsonValueKind.Object) return WorkspaceQuotaReport.Empty;
        var primary = ProviderJson.Obj(response, "rateLimits");
        var plan = primary.ValueKind == JsonValueKind.Object && ProviderJson.Text(primary, "planType") is { } type ? PlanLabel(type) : null;
        var windows = Parse(response, observedAt);
        if (plan is not null) windows = windows.Select(w => w with { Plan = plan }).ToArray();
        if (windows.Count == 0) return WorkspaceQuotaReport.Empty;

        var notes = new List<WorkspaceQuotaNote>();
        if (ResetCredits(response, observedAt) is { } reset) notes.Add(reset);
        var credits = ProviderJson.Obj(primary, "credits");
        if (credits.ValueKind == JsonValueKind.Object)
        {
            if (credits.TryGetProperty("unlimited", out var unlimited) && unlimited.ValueKind == JsonValueKind.True)
                notes.Add(new("codex", "codex", "credits", "Credits unlimited", "The account has unlimited Codex credits."));
            else if (Balance(credits) is { } balance && balance > 0)
                notes.Add(new("codex", "codex", "credits", "Credits $" + balance.ToString("0.##", CultureInfo.InvariantCulture),
                    "Prepaid credit balance used after the plan limits run out."));
        }
        if (subscriptionUntil is { } until && until > observedAt)
            notes.Add(new("codex", "codex", "renewal", $"Renews {until:MMM d}",
                $"Subscription active until {until:MMM d, yyyy, HH:mm} UTC", until));
        return new(windows, notes);
    }

    internal static string? PlanLabel(string planType) => planType.Trim().ToLowerInvariant() switch
    {
        "promax" or "pro-max" or "pro_max" => "Pro Max",
        "pro" => "Pro",
        "prolite" or "pro-lite" or "pro_lite" => "Pro Lite",
        "self_serve_business_prolite" => "Business",
        "plus" => "Plus",
        "team" => "Team",
        "business" => "Business",
        "enterprise" => "Enterprise",
        "edu" => "Edu",
        "free" => "Free",
        var other when other.Length is > 0 and <= 40 && other.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-') =>
            char.ToUpperInvariant(other[0]) + other[1..].Replace('_', ' '),
        _ => null
    };

    private static double? Balance(JsonElement credits)
    {
        if (!credits.TryGetProperty("balance", out var value)) return null;
        if (value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) && double.IsFinite(number)) return number;
        return value.ValueKind == JsonValueKind.String &&
               double.TryParse(value.GetString(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var parsed) &&
               double.IsFinite(parsed) ? parsed : null;
    }

    /// <summary>Available rate-limit reset credits: one-off resets of the Codex limits, each with an expiry.</summary>
    private static WorkspaceQuotaNote? ResetCredits(JsonElement response, DateTimeOffset now)
    {
        var root = ProviderJson.Obj(response, "rateLimitResetCredits");
        if (root.ValueKind != JsonValueKind.Object) return null;
        var expiries = new List<DateTimeOffset>();
        if (root.TryGetProperty("credits", out var credits) && credits.ValueKind == JsonValueKind.Array)
            foreach (var credit in credits.EnumerateArray().Take(64))
            {
                if (credit.ValueKind != JsonValueKind.Object) continue;
                var type = ProviderJson.Text(credit, "resetType") ?? ProviderJson.Text(credit, "reset_type");
                var status = ProviderJson.Text(credit, "status");
                if (type is not null && !type.Equals("codex_rate_limits", StringComparison.OrdinalIgnoreCase)) continue;
                if (status is not null && !status.Equals("available", StringComparison.OrdinalIgnoreCase)) continue;
                if ((ProviderJson.Time(credit, "expiresAt") ?? ProviderJson.Time(credit, "expires_at")) is { } expires && expires > now)
                    expiries.Add(expires);
            }
        var count = root.TryGetProperty("availableCount", out var available) && available.ValueKind == JsonValueKind.Number &&
                    available.TryGetInt32(out var n) && n is >= 0 and <= 1000 ? n : expiries.Count;
        if (count <= 0) return null;
        expiries.Sort();
        var text = count == 1 ? "1 reset credit" : $"{count} reset credits";
        if (expiries.Count == 0) return new("codex", "codex", "reset", text, "Each credit resets the Codex limits once.");
        var detail = string.Join("; ", expiries.Select((e, i) => $"Credit {i + 1} expires {e:MMM d, HH:mm} UTC"));
        return new("codex", "codex", "reset", $"{text} · exp {expiries[0]:MMM d}", detail, expiries[0]);
    }

    /// <summary>
    /// Reads <c>chatgpt_subscription_active_until</c> from the sign-in's ID token. The token is decoded locally and
    /// never sent anywhere; its signature is not checked because the date is only shown.
    /// </summary>
    internal static DateTimeOffset? ReadSubscriptionUntil(string authPath)
    {
        try
        {
            var info = new FileInfo(authPath);
            if (!info.Exists || info.Length is 0 or > 256 * 1024 || (info.Attributes & FileAttributes.ReparsePoint) != 0) return null;
            using var doc = JsonDocument.Parse(File.ReadAllBytes(authPath));
            var tokens = ProviderJson.Obj(doc.RootElement, "tokens");
            if (tokens.ValueKind != JsonValueKind.Object || ProviderJson.Text(tokens, "id_token") is not { } jwt) return null;
            var parts = jwt.Split('.');
            if (parts.Length != 3 || parts[1].Length > 64 * 1024) return null;
            var payload = parts[1].Replace('-', '+').Replace('_', '/');
            payload = payload.PadRight(payload.Length + (4 - payload.Length % 4) % 4, '=');
            using var claims = JsonDocument.Parse(Convert.FromBase64String(payload));
            var auth = ProviderJson.Obj(claims.RootElement, "https://api.openai.com/auth") is { ValueKind: JsonValueKind.Object } nested
                ? nested : claims.RootElement;
            return ProviderJson.Time(auth, "chatgpt_subscription_active_until");
        }
        catch (Exception ex) when (ex is JsonException or FormatException or IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    internal static IReadOnlyList<WorkspaceRateWindow> Parse(JsonElement response, DateTimeOffset observedAt)
    {
        var windows = new List<WorkspaceRateWindow>();
        var pools = new HashSet<string>(StringComparer.Ordinal);
        if (response.TryGetProperty("rateLimitsByLimitId", out var snapshots) && snapshots.ValueKind == JsonValueKind.Object)
            foreach (var snapshot in snapshots.EnumerateObject().Take(64))
                Add(snapshot.Value, snapshot.Name);
        if (response.TryGetProperty("rateLimits", out var primary))
            Add(primary, "codex");
        return windows;

        void Add(JsonElement snapshot, string fallback)
        {
            if (snapshot.ValueKind != JsonValueKind.Object) return;
            var pool = ProviderJson.Str(snapshot, "limitId") ?? fallback;
            if (pool.Length is < 1 or > 64 || !pool.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.') ||
                !pools.Add(pool)) return;
            AddWindow("primary", "Primary window");
            AddWindow("secondary", "Secondary window");

            void AddWindow(string key, string label)
            {
                var window = ProviderJson.Obj(snapshot, key);
                if (window.ValueKind != JsonValueKind.Object ||
                    ProviderJson.Double(window, "usedPercent") is not { } percent || percent < 0) return;
                TimeSpan? period = null;
                if (window.TryGetProperty("windowDurationMins", out var duration) && duration.ValueKind == JsonValueKind.Number &&
                    duration.TryGetInt32(out var minutes) && minutes is > 0 and <= 366 * 1440)
                {
                    period = TimeSpan.FromMinutes(minutes);
                    label = minutes % 1440 == 0 ? (minutes / 1440).ToString(CultureInfo.InvariantCulture) + " d"
                        : minutes % 60 == 0 ? (minutes / 60).ToString(CultureInfo.InvariantCulture) + " h"
                        : minutes.ToString(CultureInfo.InvariantCulture) + " min";
                }
                DateTimeOffset? resetsAt = null;
                if (window.TryGetProperty("resetsAt", out var reset) && reset.ValueKind == JsonValueKind.Number &&
                    reset.TryGetInt64(out var epoch) && epoch is > 0 and <= 253402300799)
                    resetsAt = DateTimeOffset.FromUnixTimeSeconds(epoch);
                windows.Add(new("codex", pool, label, Math.Min(100, percent), resetsAt, observedAt, period));
            }
        }
    }
}
