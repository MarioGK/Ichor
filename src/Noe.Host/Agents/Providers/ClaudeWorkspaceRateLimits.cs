using System.Text.Json;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Claude limits for a workspace: the usage API probe when the sign-in allows it, plus in-memory snapshots
/// emitted by subscription runs in the Claude CLI stream. Supports multiple Claude accounts per workspace.
/// </summary>
public sealed class ClaudeWorkspaceRateLimits(
    NativeCliAccountHomes homes,
    TimeProvider? clock = null,
    ClaudeUsageProbe? probe = null,
    INoeTeamSubscriptionService? teams = null,
    NoeAccountLoadBalancer? loadBalancer = null)
    : IWorkspaceRateLimits
{
    private static readonly TimeSpan Freshness = TimeSpan.FromMinutes(30);
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly object _gate = new();
    private readonly Dictionary<(WorkspaceId, string), AccountLimits> _accounts = [];
    private sealed record AccountLimits(DateTime Stamp, Dictionary<string, WorkspaceRateWindow> Windows);

    public async Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct) =>
        (await ReadReportAsync(workspace, refresh, ct)).Windows;

    public async Task<WorkspaceQuotaReport> ReadReportAsync(WorkspaceId workspace, bool refresh, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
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
                .Where(p => p.Kind == TeamSubscriptionKind.ClaudeCodeCli && string.IsNullOrWhiteSpace(p.DecryptedSecret))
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
        var probed = probe is null ? ClaudeUsageReport.Empty : await probe.ReadAsync(workspace, refresh, ct, accountId);
        var merged = new Dictionary<string, WorkspaceRateWindow>(probed.Windows, StringComparer.Ordinal);
        var plan = merged.Values.Select(w => w.Plan).FirstOrDefault(p => p is not null);
        var key = (workspace, accountId ?? "");

        lock (_gate)
        {
            if (_accounts.TryGetValue(key, out var account))
            {
                if (Stamp(workspace, accountId) != account.Stamp)
                    _accounts.Remove(key);
                else
                    foreach (var (type, window) in account.Windows)
                        if (!merged.TryGetValue(type, out var fromApi) || window.ObservedAt > fromApi.ObservedAt)
                            merged[type] = window with { Plan = window.Plan ?? plan };
            }
        }

        var now = _clock.GetUtcNow();
        var tagId = label is not null ? subscriptionId : null;
        var windows = merged.Values
            .Where(window => now - window.ObservedAt <= Freshness && (window.ResetsAt is null || window.ResetsAt > now))
            .Select(window => tagId is null ? window : window with { AccountId = tagId, AccountLabel = label })
            .OrderBy(window => window.Pool, StringComparer.Ordinal)
            .ThenBy(window => window.Window, StringComparer.Ordinal)
            .ToArray();
        if (subscriptionId is not null && providerKey is not null && windows.Length > 0)
            loadBalancer?.UpdateQuota(workspace, subscriptionId, providerKey, windows);
        if (windows.Length == 0)
        {
            var issue = probed.Issue is null ? null
                : tagId is null ? probed.Issue : probed.Issue with { AccountId = tagId, AccountLabel = label };
            return new([], [], issue, issue is null ? null : [issue]);
        }
        var notes = probed.Notes
            .Where(n => n.At is null || n.At > now)
            .Select(n => tagId is null ? n : n with { AccountId = tagId, AccountLabel = label })
            .ToArray();
        return new(windows, notes);
    }

    internal Action<JsonElement>? Observe(WorkspaceId workspace, string? accountId = null)
    {
        if (Stamp(workspace, accountId) is not { } stamp) return null;
        var key = (workspace, accountId ?? "");
        return frame =>
        {
            if (GetString(frame, "type") != "rate_limit_event" ||
                !frame.TryGetProperty("rate_limit_info", out var info) ||
                GetString(info, "rateLimitType") is not { } type ||
                Label(type) is not { } label)
                return;

            var now = _clock.GetUtcNow();
            DateTimeOffset? resetsAt = info.TryGetProperty("resetsAt", out var reset) &&
                reset.ValueKind == JsonValueKind.Number && reset.TryGetInt64(out var seconds) &&
                seconds is > 0 and <= 253402300799
                ? DateTimeOffset.FromUnixTimeSeconds(seconds) : null;

            lock (_gate)
            {
                if (Stamp(workspace, accountId) != stamp) return;
                if (!_accounts.TryGetValue(key, out var account) || account.Stamp != stamp)
                    _accounts[key] = account = new(stamp, []);

                if (info.TryGetProperty("utilization", out var utilization) &&
                    utilization.ValueKind == JsonValueKind.Number && utilization.TryGetDouble(out var fraction) &&
                    fraction is >= 0 and <= 1 && (resetsAt is null || resetsAt > now))
                    account.Windows[type] = new("claude", label.Pool, label.Window, fraction * 100, resetsAt, now, label.Period);
                else
                    account.Windows.Remove(type);
            }
        };
    }

    private DateTime? Stamp(WorkspaceId workspace, string? accountId)
    {
        try
        {
            if (!homes.HasLogin(workspace, NativeCliKind.ClaudeCode, accountId)) return null;
            var file = Path.Combine(homes.Home(workspace, NativeCliKind.ClaudeCode, accountId),
                NativeCliAccountHomes.LoginFileName(NativeCliKind.ClaudeCode));
            return File.GetLastWriteTimeUtc(file);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static string? GetString(JsonElement row, string key) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(key, out var value) &&
        value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static readonly TimeSpan FiveHours = TimeSpan.FromHours(5);
    private static readonly TimeSpan SevenDays = TimeSpan.FromDays(7);

    private static (string Pool, string Window, TimeSpan? Period)? Label(string type) => type switch
    {
        "five_hour" => ("All models", "5-hour", FiveHours),
        "seven_day" => ("All models", "7-day", SevenDays),
        "seven_day_opus" => ("Opus", "7-day", SevenDays),
        "seven_day_sonnet" => ("Sonnet", "7-day", SevenDays),
        "seven_day_overage_included" => ("Plan models", "7-day", SevenDays),
        "overage" => ("Extra usage", "Overage", null),
        _ => null
    };
}
