using System.Text.Json;
using Noe.Host.Agents.Providers;
using Noe.Primitives;

namespace Noe.UnitTests.Host;

public sealed class ClaudeWorkspaceRateLimitsTests
{
    [Fact]
    public async Task UsesOnlyReportedUtilizationAndDropsOldLoginSnapshots()
    {
        var temporary = Directory.CreateTempSubdirectory("noe-claude-limits-");
        try
        {
            WorkspaceId first = new("first");
            WorkspaceId second = new("second");
            var homes = new NativeCliAccountHomes(workspace => Path.Combine(temporary.FullName, workspace.Value));
            var home = homes.EnsureHome(first, NativeCliKind.ClaudeCode);
            var login = Path.Combine(home, NativeCliAccountHomes.LoginFileName(NativeCliKind.ClaudeCode));
            await File.WriteAllTextAsync(login, "{}");
            var clock = new TestClock();
            var limits = new ClaudeWorkspaceRateLimits(homes, clock);
            var observe = Assert.IsType<Action<JsonElement>>(limits.Observe(first));

            using var unavailable = JsonDocument.Parse("""{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}""");
            observe(unavailable.RootElement);
            Assert.Empty(await limits.ReadAsync(first, false, default));

            using var update = JsonDocument.Parse("""{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","utilization":0.42}}""");
            observe(update.RootElement);
            var window = Assert.Single(await limits.ReadAsync(first, false, default));
            Assert.Equal(42d, window.UsedPercent);
            Assert.Equal("5-hour", window.Window);
            Assert.Equal(TimeSpan.FromHours(5), window.Period);
            Assert.Empty(await limits.ReadAsync(second, true, default));

            clock.Now += TimeSpan.FromMinutes(31);
            Assert.Empty(await limits.ReadAsync(first, true, default));
            observe(update.RootElement);
            Assert.Single(await limits.ReadAsync(first, true, default));

            File.Delete(login);
            observe(update.RootElement);
            Assert.Empty(await limits.ReadAsync(first, true, default));
        }
        finally
        {
            temporary.Delete(recursive: true);
        }
    }

    private sealed class TestClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = DateTimeOffset.UnixEpoch;
        public override DateTimeOffset GetUtcNow() => Now;
    }
}
