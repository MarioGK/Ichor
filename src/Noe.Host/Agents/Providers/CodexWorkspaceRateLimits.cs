using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

internal sealed class CodexWorkspaceRateLimits(NativeCliAccountHomes homes, CodexModelDiscovery appServer)
    : IWorkspaceRateLimits
{
    private readonly ConcurrentDictionary<WorkspaceId, Entry> _cache = new();
    private sealed record Entry(DateTime LastWrite, DateTimeOffset CachedAt, IReadOnlyList<WorkspaceRateWindow> Windows);

    public async Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct)
    {
        if (!homes.HasLogin(workspace, NativeCliKind.Codex))
        {
            _cache.TryRemove(workspace, out _);
            return [];
        }

        var login = Path.Combine(homes.Home(workspace, NativeCliKind.Codex),
            NativeCliAccountHomes.LoginFileName(NativeCliKind.Codex));
        var lastWrite = File.GetLastWriteTimeUtc(login);
        if (!refresh && _cache.TryGetValue(workspace, out var cached) && cached.LastWrite == lastWrite &&
            DateTimeOffset.UtcNow - cached.CachedAt < TimeSpan.FromMinutes(1))
            return cached.Windows;

        try
        {
            var response = await appServer.ReadRateLimitsAsync(workspace, ct);
            var observedAt = DateTimeOffset.UtcNow;
            var windows = Parse(response, observedAt);
            if (!homes.HasLogin(workspace, NativeCliKind.Codex))
            {
                _cache.TryRemove(workspace, out _);
                return [];
            }
            _cache[workspace] = new(File.GetLastWriteTimeUtc(login), observedAt, windows);
            return windows;
        }
        catch (InvalidOperationException) when (!ct.IsCancellationRequested)
        {
            return [];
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
                if (window.TryGetProperty("windowDurationMins", out var duration) && duration.ValueKind == JsonValueKind.Number &&
                    duration.TryGetInt32(out var minutes) && minutes > 0)
                    label = minutes % 1440 == 0 ? (minutes / 1440).ToString(CultureInfo.InvariantCulture) + " d"
                        : minutes % 60 == 0 ? (minutes / 60).ToString(CultureInfo.InvariantCulture) + " h"
                        : minutes.ToString(CultureInfo.InvariantCulture) + " min";
                DateTimeOffset? resetsAt = null;
                if (window.TryGetProperty("resetsAt", out var reset) && reset.ValueKind == JsonValueKind.Number &&
                    reset.TryGetInt64(out var epoch) && epoch is > 0 and <= 253402300799)
                    resetsAt = DateTimeOffset.FromUnixTimeSeconds(epoch);
                windows.Add(new("codex", pool, label, Math.Min(100, percent), resetsAt, observedAt));
            }
        }
    }
}
