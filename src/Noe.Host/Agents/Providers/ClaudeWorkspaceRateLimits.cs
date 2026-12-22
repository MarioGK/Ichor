using System.Text.Json;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Claude limits for a workspace: the usage API probe when the sign-in allows it, plus in-memory snapshots
/// emitted by subscription runs in the Claude CLI stream. The newest report wins for each limit type.
/// </summary>
public sealed class ClaudeWorkspaceRateLimits(NativeCliAccountHomes homes, TimeProvider? clock = null, ClaudeUsageProbe? probe = null)
    : IWorkspaceRateLimits
{
    private static readonly TimeSpan Freshness = TimeSpan.FromMinutes(30);
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly object _gate = new();
    private readonly Dictionary<WorkspaceId, AccountLimits> _accounts = [];
    private sealed record AccountLimits(DateTime Stamp, Dictionary<string, WorkspaceRateWindow> Windows);

    public async Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct) =>
        (await ReadReportAsync(workspace, refresh, ct)).Windows;

    public async Task<WorkspaceQuotaReport> ReadReportAsync(WorkspaceId workspace, bool refresh, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var probed = probe is null ? ClaudeUsageReport.Empty : await probe.ReadAsync(workspace, refresh, ct);
        var merged = new Dictionary<string, WorkspaceRateWindow>(probed.Windows, StringComparer.Ordinal);
        var plan = merged.Values.Select(w => w.Plan).FirstOrDefault(p => p is not null);

        lock (_gate)
        {
            if (_accounts.TryGetValue(workspace, out var account))
            {
                if (Stamp(workspace) != account.Stamp)
                    _accounts.Remove(workspace);
                else
                    foreach (var (type, window) in account.Windows)
                        if (!merged.TryGetValue(type, out var fromApi) || window.ObservedAt > fromApi.ObservedAt)
                            merged[type] = window with { Plan = window.Plan ?? plan };
            }
        }

        var now = _clock.GetUtcNow();
        var windows = merged.Values
            .Where(window => now - window.ObservedAt <= Freshness && (window.ResetsAt is null || window.ResetsAt > now))
            .OrderBy(window => window.Pool, StringComparer.Ordinal)
            .ThenBy(window => window.Window, StringComparer.Ordinal)
            .ToArray();
        return windows.Length == 0
            ? new([], [], probed.Issue)
            : new(windows, probed.Notes.Where(n => n.At is null || n.At > now).ToArray());
    }

    internal Action<JsonElement>? Observe(WorkspaceId workspace)
    {
        if (Stamp(workspace) is not { } stamp) return null;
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
                if (Stamp(workspace) != stamp) return;
                if (!_accounts.TryGetValue(workspace, out var account) || account.Stamp != stamp)
                    _accounts[workspace] = account = new(stamp, []);

                if (info.TryGetProperty("utilization", out var utilization) &&
                    utilization.ValueKind == JsonValueKind.Number && utilization.TryGetDouble(out var fraction) &&
                    fraction is >= 0 and <= 1 && (resetsAt is null || resetsAt > now))
                    account.Windows[type] = new("claude", label.Pool, label.Window, fraction * 100, resetsAt, now, label.Period);
                else
                    account.Windows.Remove(type);
            }
        };
    }

    private DateTime? Stamp(WorkspaceId workspace)
    {
        try
        {
            if (!homes.HasLogin(workspace, NativeCliKind.ClaudeCode)) return null;
            var file = Path.Combine(homes.Home(workspace, NativeCliKind.ClaudeCode),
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
