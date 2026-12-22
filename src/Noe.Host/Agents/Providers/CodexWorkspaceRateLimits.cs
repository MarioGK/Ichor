using System.Collections.Concurrent;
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
    NoeAccountLoadBalancer? loadBalancer = null)
    : IWorkspaceRateLimits
{
    // Models and Analytics can mount at the same time in different tabs.
    // Serialize only reads for the same account so they share a single CLI call.
    private readonly ConcurrentDictionary<(WorkspaceId, string), Account> _accounts = new();
    private sealed class Account
    {
        public SemaphoreSlim Gate { get; } = new(1, 1);
        public Entry? Snapshot { get; set; }
    }
    private sealed record Entry(DateTime LastWrite, DateTimeOffset CachedAt, WorkspaceQuotaReport Report);

    public async Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct) =>
        (await ReadReportAsync(workspace, refresh, ct)).Windows;

    public async Task<WorkspaceQuotaReport> ReadReportAsync(WorkspaceId workspace, bool refresh, CancellationToken ct)
    {
        var targets = await ResolveAccountsAsync(workspace, ct);
        if (targets.Count == 0)
            return await ReadAccountAsync(workspace, null, null, null, null, refresh, ct);

        var multi = targets.Count > 1;
        var reports = await Task.WhenAll(targets.Select(t =>
            ReadAccountAsync(workspace, t.AccountId, t.SubscriptionId, t.ProviderKey, multi ? t.Label : null, refresh, ct)));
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
            var providers = await teams.ResolveTeamProvidersAsync(workspace, ct);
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
        var requested = DateTimeOffset.UtcNow;
        var account = _accounts.GetOrAdd((workspace, accountId ?? ""), static _ => new());
        var tagId = label is not null ? subscriptionId : null;
        await account.Gate.WaitAsync(ct);
        try
        {
            if (!homes.HasLogin(workspace, NativeCliKind.Codex, accountId))
            {
                account.Snapshot = null;
                return WorkspaceQuotaReport.Missing("codex", "Not signed in", needsSignIn: true, tagId, label);
            }

            var login = Path.Combine(homes.Home(workspace, NativeCliKind.Codex, accountId),
                NativeCliAccountHomes.LoginFileName(NativeCliKind.Codex));
            var lastWrite = File.GetLastWriteTimeUtc(login);
            var now = DateTimeOffset.UtcNow;
            if (account.Snapshot is { } cached && cached.LastWrite == lastWrite &&
                (!refresh || cached.CachedAt >= requested) && now - cached.CachedAt < TimeSpan.FromMinutes(1) &&
                !cached.Report.Windows.Any(w => w.ResetsAt <= now))
            {
                if (subscriptionId is not null && providerKey is not null && cached.Report.Windows.Count > 0)
                    loadBalancer?.UpdateQuota(workspace, subscriptionId, providerKey, cached.Report.Windows);
                return Tag(cached.Report, tagId, label);
            }

            account.Snapshot = null;
            var response = await appServer.ReadRateLimitsAsync(workspace, ct, accountId);
            var observedAt = DateTimeOffset.UtcNow;
            var report = ParseReport(response, observedAt, ReadSubscriptionUntil(login));
            if (!homes.HasLogin(workspace, NativeCliKind.Codex, accountId) || File.GetLastWriteTimeUtc(login) != lastWrite)
                return WorkspaceQuotaReport.Empty;
            account.Snapshot = new(lastWrite, observedAt, report);
            if (subscriptionId is not null && providerKey is not null && report.Windows.Count > 0)
                loadBalancer?.UpdateQuota(workspace, subscriptionId, providerKey, report.Windows);
            return Tag(report, tagId, label);
        }
        catch (InvalidOperationException) when (!ct.IsCancellationRequested)
        {
            return WorkspaceQuotaReport.Missing("codex", "Codex did not answer the usage check", false, tagId, label);
        }
        finally
        {
            account.Gate.Release();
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
        var primary = response.TryGetProperty("rateLimits", out var main) && main.ValueKind == JsonValueKind.Object ? main : default;
        var plan = primary.ValueKind == JsonValueKind.Object && Str(primary, "planType") is { } type ? PlanLabel(type) : null;
        var windows = Parse(response, observedAt);
        if (plan is not null) windows = windows.Select(w => w with { Plan = plan }).ToArray();
        if (windows.Count == 0) return WorkspaceQuotaReport.Empty;

        var notes = new List<WorkspaceQuotaNote>();
        if (ResetCredits(response, observedAt) is { } reset) notes.Add(reset);
        if (primary.ValueKind == JsonValueKind.Object && primary.TryGetProperty("credits", out var credits) &&
            credits.ValueKind == JsonValueKind.Object)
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
        if (!response.TryGetProperty("rateLimitResetCredits", out var root) || root.ValueKind != JsonValueKind.Object) return null;
        var expiries = new List<DateTimeOffset>();
        if (root.TryGetProperty("credits", out var credits) && credits.ValueKind == JsonValueKind.Array)
            foreach (var credit in credits.EnumerateArray().Take(64))
            {
                if (credit.ValueKind != JsonValueKind.Object) continue;
                var type = Str(credit, "resetType") ?? Str(credit, "reset_type");
                var status = Str(credit, "status");
                if (type is not null && !type.Equals("codex_rate_limits", StringComparison.OrdinalIgnoreCase)) continue;
                if (status is not null && !status.Equals("available", StringComparison.OrdinalIgnoreCase)) continue;
                if ((Time(credit, "expiresAt") ?? Time(credit, "expires_at")) is { } expires && expires > now) expiries.Add(expires);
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
            if (!doc.RootElement.TryGetProperty("tokens", out var tokens) || tokens.ValueKind != JsonValueKind.Object ||
                Str(tokens, "id_token") is not { } jwt) return null;
            var parts = jwt.Split('.');
            if (parts.Length != 3 || parts[1].Length > 64 * 1024) return null;
            var payload = parts[1].Replace('-', '+').Replace('_', '/');
            payload = payload.PadRight(payload.Length + (4 - payload.Length % 4) % 4, '=');
            using var claims = JsonDocument.Parse(Convert.FromBase64String(payload));
            var auth = claims.RootElement.TryGetProperty("https://api.openai.com/auth", out var nested) &&
                       nested.ValueKind == JsonValueKind.Object ? nested : claims.RootElement;
            return Time(auth, "chatgpt_subscription_active_until");
        }
        catch (Exception ex) when (ex is JsonException or FormatException or IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static string? Str(JsonElement row, string key) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String &&
        value.GetString() is { Length: > 0 } text ? text.Trim() : null;

    private static DateTimeOffset? Time(JsonElement row, string key)
    {
        if (row.ValueKind != JsonValueKind.Object || !row.TryGetProperty(key, out var value)) return null;
        if (value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var epoch) && epoch > 0)
            return epoch > 100_000_000_000 ? epoch < 253402300799999 ? DateTimeOffset.FromUnixTimeMilliseconds(epoch) : null
                : DateTimeOffset.FromUnixTimeSeconds(epoch);
        return value.ValueKind == JsonValueKind.String &&
               DateTimeOffset.TryParse(value.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at)
            ? at.ToUniversalTime() : null;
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
            var pool = snapshot.TryGetProperty("limitId", out var id) && id.ValueKind == JsonValueKind.String
                ? id.GetString() ?? fallback : fallback;
            if (pool.Length is < 1 or > 64 || !pool.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.') ||
                !pools.Add(pool)) return;
            AddWindow("primary", "Primary window");
            AddWindow("secondary", "Secondary window");

            void AddWindow(string key, string label)
            {
                if (!snapshot.TryGetProperty(key, out var window) || window.ValueKind != JsonValueKind.Object ||
                    !window.TryGetProperty("usedPercent", out var used) || used.ValueKind != JsonValueKind.Number ||
                    !used.TryGetDouble(out var percent) || !double.IsFinite(percent) || percent < 0) return;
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
