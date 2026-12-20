using System.Text.Json;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>In-memory snapshots emitted by workspace subscription runs in the Claude CLI stream.</summary>
public sealed class ClaudeWorkspaceRateLimits(NativeCliAccountHomes homes, TimeProvider? clock = null)
    : IWorkspaceRateLimits
{
    private static readonly TimeSpan Freshness = TimeSpan.FromMinutes(30);
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly object _gate = new();
    private readonly Dictionary<WorkspaceId, AccountLimits> _accounts = [];
    private sealed record AccountLimits(DateTime Stamp, Dictionary<string, WorkspaceRateWindow> Windows);

    public Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (!_accounts.TryGetValue(workspace, out var account))
                return Task.FromResult<IReadOnlyList<WorkspaceRateWindow>>([]);
            if (Stamp(workspace) != account.Stamp)
            {
                _accounts.Remove(workspace);
                return Task.FromResult<IReadOnlyList<WorkspaceRateWindow>>([]);
            }

            var now = _clock.GetUtcNow();
            return Task.FromResult<IReadOnlyList<WorkspaceRateWindow>>(account.Windows.Values
                .Where(window => now - window.ObservedAt <= Freshness &&
                    (window.ResetsAt is null || window.ResetsAt > now))
                .OrderBy(window => window.Window, StringComparer.Ordinal).ToArray());
        }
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
                    account.Windows[type] = new("claude", label.Pool, label.Window, fraction * 100, resetsAt, now);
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

    private static (string Pool, string Window)? Label(string type) => type switch
    {
        "five_hour" => ("All models", "5-hour"),
        "seven_day" => ("All models", "7-day"),
        "seven_day_opus" => ("Opus", "7-day"),
        "seven_day_sonnet" => ("Sonnet", "7-day"),
        "seven_day_overage_included" => ("Plan models", "7-day"),
        "overage" => ("Extra usage", "Overage"),
        _ => null
    };
}
