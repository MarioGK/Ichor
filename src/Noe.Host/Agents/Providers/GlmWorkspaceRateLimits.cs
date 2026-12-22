using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// GLM Coding Plan limits for a workspace's z.ai endpoint, read from the plan monitor on the same host the key is
/// configured for (<c>api.z.ai</c> or <c>open.bigmodel.cn</c>). The key is never sent anywhere else, redirects are
/// refused, and no model is called.
/// </summary>
internal sealed class GlmWorkspaceRateLimits : IWorkspaceRateLimits
{
    internal const string QuotaPath = "/api/monitor/usage/quota/limit";
    internal const string SubscriptionPath = "/api/biz/subscription/list";
    private static readonly string[] Hosts = ["api.z.ai", "open.bigmodel.cn"];
    private const int MaxResponseBytes = 256 * 1024;
    private static readonly TimeSpan CacheFor = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan KeepLastGoodFor = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(10);

    private static readonly Lazy<SocketsHttpHandler> s_sharedHandler = new(() => new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        PooledConnectionLifetime = TimeSpan.FromMinutes(10),
        ConnectTimeout = TimeSpan.FromSeconds(10),
        AutomaticDecompression = DecompressionMethods.All,
    });

    private readonly INoeTeamSubscriptionService? _teams;
    private readonly NoeAccountLoadBalancer? _loadBalancer;
    private readonly HttpMessageInvoker _invoker;
    private readonly TimeProvider _clock;
    private readonly ConcurrentDictionary<(WorkspaceId, string), Account> _accounts = new();

    private sealed class Account
    {
        public SemaphoreSlim Gate { get; } = new(1, 1);
        public Entry? Last { get; set; }
    }

    private sealed record Entry(string Fingerprint, DateTimeOffset FetchedAt, WorkspaceQuotaReport Report);

    public GlmWorkspaceRateLimits(INoeTeamSubscriptionService? teams = null, NoeAccountLoadBalancer? loadBalancer = null)
        : this(teams, null, null, loadBalancer)
    {
    }

    internal GlmWorkspaceRateLimits(INoeTeamSubscriptionService? teams, HttpMessageHandler? handler, TimeProvider? clock,
        NoeAccountLoadBalancer? loadBalancer = null)
    {
        _teams = teams;
        _loadBalancer = loadBalancer;
        _invoker = new HttpMessageInvoker(handler ?? s_sharedHandler.Value, disposeHandler: false);
        _clock = clock ?? TimeProvider.System;
    }

    public async Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct) =>
        (await ReadReportAsync(workspace, refresh, ct)).Windows;

    public async Task<WorkspaceQuotaReport> ReadReportAsync(WorkspaceId workspace, bool refresh, CancellationToken ct)
    {
        if (_teams is null) return WorkspaceQuotaReport.Empty;
        IReadOnlyList<ResolvedTeamProviderConfig> providers;
        try { providers = await _teams.ResolveTeamProvidersAsync(workspace, ct); }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            return WorkspaceQuotaReport.Empty;
        }

        var endpoints = Endpoints(providers);
        if (endpoints.Count == 0)
            return WorkspaceQuotaReport.Empty;

        var multi = endpoints.Count > 1;
        var reports = await Task.WhenAll(endpoints.Select(ep =>
            ReadEndpointAsync(workspace, ep, multi ? ep.Label : null, refresh, ct)));
        var windows = reports.SelectMany(r => r.Windows).ToArray();
        var notes = reports.SelectMany(r => r.Notes).ToArray();
        return new(windows, notes);
    }

    private async Task<WorkspaceQuotaReport> ReadEndpointAsync(WorkspaceId workspace,
        (string SubscriptionId, string ProviderKey, string Label, string Host, string Key) endpoint,
        string? label, bool refresh, CancellationToken ct)
    {
        var requested = _clock.GetUtcNow();
        var account = _accounts.GetOrAdd((workspace, endpoint.SubscriptionId), static _ => new());
        var tagId = label is not null ? endpoint.SubscriptionId : null;
        await account.Gate.WaitAsync(ct);
        try
        {
            // A different key or host starts over, so one key's numbers never show for another.
            var fingerprint = endpoint.Host + "\n" + Convert.ToHexString(
                System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(endpoint.Key)));
            if (account.Last is { } last && last.Fingerprint != fingerprint) account.Last = null;
            var now = _clock.GetUtcNow();
            if (account.Last is { } cached && now - cached.FetchedAt < CacheFor && (!refresh || cached.FetchedAt >= requested))
            {
                if (cached.Report.Windows.Count > 0)
                    _loadBalancer?.UpdateQuota(workspace, endpoint.SubscriptionId, endpoint.ProviderKey, cached.Report.Windows);
                return Tag(cached.Report, tagId, label);
            }

            var quota = await GetAsync(endpoint.Host, QuotaPath, endpoint.Key, ct);
            var observedAt = _clock.GetUtcNow();
            if (quota is null || Parse(quota.RootElement, observedAt) is not { } parsed)
            {
                quota?.Dispose();
                return account.Last is { } good && now - good.FetchedAt < KeepLastGoodFor
                    ? Tag(good.Report, tagId, label) : WorkspaceQuotaReport.Empty;
            }
            quota.Dispose();

            using var subscription = await GetAsync(endpoint.Host, SubscriptionPath, endpoint.Key, ct);
            var report = WithPlan(parsed, subscription?.RootElement, observedAt);
            account.Last = new(fingerprint, observedAt, report);
            if (report.Windows.Count > 0)
                _loadBalancer?.UpdateQuota(workspace, endpoint.SubscriptionId, endpoint.ProviderKey, report.Windows);
            return Tag(report, tagId, label);
        }
        finally
        {
            account.Gate.Release();
        }
    }

    private static WorkspaceQuotaReport Tag(WorkspaceQuotaReport report, string? accountId, string? label) =>
        accountId is null ? report : new(
            report.Windows.Select(w => w with { AccountId = accountId, AccountLabel = label }).ToArray(),
            report.Notes.Select(n => n with { AccountId = accountId, AccountLabel = label }).ToArray());

    private static List<(string SubscriptionId, string ProviderKey, string Label, string Host, string Key)> Endpoints(
        IReadOnlyList<ResolvedTeamProviderConfig> providers)
    {
        var list = new List<(string, string, string, string, string)>();
        foreach (var provider in providers)
        {
            if (provider.Kind is not (TeamSubscriptionKind.OpenAiCompatibleEndpoint or TeamSubscriptionKind.ApiKey) ||
                provider.DecryptedSecret is not { Length: > 0 and <= 4096 } key || key.Any(char.IsControl) ||
                !Uri.TryCreate(provider.ApiBaseUrl, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
                !uri.IsDefaultPort || Array.IndexOf(Hosts, uri.Host.ToLowerInvariant()) < 0)
                continue;
            list.Add((provider.SubscriptionId, provider.ProviderKey, provider.DisplayName ?? provider.ProviderKey,
                uri.Host.ToLowerInvariant(), key.Trim()));
        }
        return list;
    }

    /// <summary>The monitor accepts the raw key; some keys need <c>Bearer</c>. Only a 401 or 403 tries the second form.</summary>
    private async Task<JsonDocument?> GetAsync(string host, string path, string key, CancellationToken ct)
    {
        var forms = key.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) ? new[] { key } : [key, "Bearer " + key];
        foreach (var auth in forms)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(RequestTimeout);
            using var request = new HttpRequestMessage(HttpMethod.Get, new Uri("https://" + host + path));
            request.Headers.TryAddWithoutValidation("Authorization", auth);
            request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            request.Headers.TryAddWithoutValidation("Accept-Language", "en-US,en");
            try
            {
                using var response = await _invoker.SendAsync(request, timeout.Token);
                if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden) continue;
                if (response.StatusCode != HttpStatusCode.OK || response.Content.Headers.ContentLength is > MaxResponseBytes) return null;
                var bytes = await response.Content.ReadAsByteArrayAsync(timeout.Token);
                return bytes.Length > MaxResponseBytes ? null : JsonDocument.Parse(bytes);
            }
            catch (Exception ex) when (ex is HttpRequestException or JsonException or IOException ||
                                       (ex is OperationCanceledException && !ct.IsCancellationRequested))
            {
                return null;
            }
        }
        return null;
    }

    /// <summary>Maps the monitor's limits: a 5-hour session, a weekly limit and the monthly MCP tool allowance.</summary>
    internal static WorkspaceQuotaReport? Parse(JsonElement body, DateTimeOffset observedAt)
    {
        if (body.ValueKind != JsonValueKind.Object) return null;
        var data = body.TryGetProperty("data", out var d) && d.ValueKind == JsonValueKind.Object ? d : body;
        if (!data.TryGetProperty("limits", out var limits) || limits.ValueKind != JsonValueKind.Array) return null;
        var plan = Text(data, "level") is { Length: <= 40 } level ? char.ToUpperInvariant(level[0]) + level[1..].ToLowerInvariant() : null;

        var picked = new Dictionary<string, WorkspaceRateWindow>(StringComparer.Ordinal);
        foreach (var item in limits.EnumerateArray().Take(20))
        {
            if (item.ValueKind != JsonValueKind.Object || Kind(item) is not { } kind || UsedPercent(item) is not { } used) continue;
            var type = Text(item, "type")?.ToUpperInvariant();
            DateTimeOffset? resets = Number(item, "nextResetTime") is { } ms && ms > 0 && ms < 253402300799999
                ? DateTimeOffset.FromUnixTimeMilliseconds((long)ms) : null;
            if (resets <= observedAt) resets = null;
            var (label, period) = kind switch
            {
                "session" => (type == "CREDIT_LIMIT" ? "5-hour credits" : "5-hour", (TimeSpan?)TimeSpan.FromHours(5)),
                "weekly" => (type == "CREDIT_LIMIT" ? "7-day credits" : "7-day", TimeSpan.FromDays(7)),
                _ => ("MCP tools" + Count(item), (TimeSpan?)null),
            };
            var window = new WorkspaceRateWindow("zai", "zai", label, used, resets, observedAt, period, plan);
            // Prefer a row with a reset time, as the quota site does.
            if (!picked.TryGetValue(kind, out var existing) || (existing.ResetsAt is null && resets is not null))
                picked[kind] = window;
        }
        return picked.Count == 0 ? null : new(picked.Values.ToArray(), []);
    }

    private static string Count(JsonElement item) =>
        Number(item, "currentValue") is { } used && Number(item, "usage") is { } cap && cap > 0
            ? $" ({used.ToString("0", CultureInfo.InvariantCulture)}/{cap.ToString("0", CultureInfo.InvariantCulture)})" : "";

    /// <summary>Adds the plan name and renewal date from the subscription list.</summary>
    internal static WorkspaceQuotaReport WithPlan(WorkspaceQuotaReport report, JsonElement? body, DateTimeOffset now)
    {
        if (body is not { ValueKind: JsonValueKind.Object } root || !root.TryGetProperty("data", out var rows) ||
            rows.ValueKind != JsonValueKind.Array) return report;
        JsonElement? chosen = null;
        foreach (var row in rows.EnumerateArray().Take(20))
        {
            if (row.ValueKind != JsonValueKind.Object || !string.Equals(Text(row, "status"), "VALID", StringComparison.OrdinalIgnoreCase)) continue;
            if (row.TryGetProperty("inCurrentPeriod", out var current) && current.ValueKind == JsonValueKind.True) { chosen = row; break; }
            chosen ??= row;
        }
        if (chosen is not { } plan) return report;

        var windows = report.Windows;
        if (Text(plan, "productName") is { Length: <= 80 } name)
            windows = windows.Select(w => w with { Plan = name }).ToArray();
        var notes = report.Notes.ToList();
        if (Text(plan, "nextRenewTime") is { Length: <= 40 } renews &&
            DateTimeOffset.TryParse(renews, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at) && at > now)
        {
            var cycle = Text(plan, "billingCycle") is { Length: <= 40 } c ? " · " + c.ToLowerInvariant() : "";
            notes.Add(new("zai", "zai", "renewal", $"Renews {at.ToUniversalTime():MMM d}",
                $"Coding Plan renews {at.ToUniversalTime():MMM d, yyyy}{cycle}", at.ToUniversalTime()));
        }
        return new(windows, notes);
    }

    private static string? Kind(JsonElement item)
    {
        var type = Text(item, "type")?.ToUpperInvariant();
        var unit = Number(item, "unit");
        var number = Number(item, "number");
        var details = item.TryGetProperty("usageDetails", out var list) && list.ValueKind == JsonValueKind.Array && list.GetArrayLength() > 0;
        if (type == "TIME_LIMIT") return details || unit == 5 ? "mcp" : unit == 3 || number == 5 ? "session" : "mcp";
        if (type is not ("TOKENS_LIMIT" or "CREDIT_LIMIT")) return null;
        return unit == 6 ? "weekly" : unit == 3 ? "session" : number == 1 ? "weekly" : null;
    }

    private static double? UsedPercent(JsonElement item)
    {
        if (Number(item, "percentage") is { } pct) return Math.Clamp(pct, 0, 100);
        var cap = Number(item, "usage");
        if (cap is > 0 && Number(item, "currentValue") is { } used) return Math.Clamp(used / cap.Value * 100, 0, 100);
        if (cap is > 0 && Number(item, "remaining") is { } left) return Math.Clamp((cap.Value - left) / cap.Value * 100, 0, 100);
        return null;
    }

    private static double? Number(JsonElement row, string key) =>
        row.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.Number &&
        value.TryGetDouble(out var number) && double.IsFinite(number) ? number : null;

    private static string? Text(JsonElement row, string key) =>
        row.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String &&
        value.GetString() is { } text && !string.IsNullOrWhiteSpace(text) && !text.Any(char.IsControl) ? text.Trim() : null;
}
