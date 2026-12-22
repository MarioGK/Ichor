using Microsoft.Extensions.DependencyInjection;
using Noe.Web.Blazor.State;
using Noe.Web.Fleet;

namespace Noe.IntegrationTests;

public sealed class BrowserTimeIntegrationTests
{
    [Fact]
    public async Task FleetSpendSplitsAtBrowserMidnightAndPreservesUtcReporting()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync();
        await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string> { ["README.md"] = "# TestB\n" });

        var fleet = host.Services.GetRequiredService<FleetTelemetryService>();
        var calendar = BrowserTime.FromId("America/New_York");
        var day = calendar.Date(DateTimeOffset.UtcNow).AddDays(-2);
        var midnight = calendar.Boundary(day).ToUniversalTime();
        Assert.InRange(midnight.Hour, 4, 5);
        await fleet.RecordSpendAsync(host.WorkspaceId, new("agent37", "claude", RealNoeHostHarness.HaikuModel,
            1m, 10, 5, "testa", OccurredAtUtc: midnight.AddMilliseconds(-1)));
        await fleet.RecordSpendAsync(host.WorkspaceId, new("agent37", "claude", RealNoeHostHarness.HaikuModel,
            2m, 10, 5, "testa", OccurredAtUtc: midnight));

        var local = await fleet.GetSnapshotForCalendarAsync(host.WorkspaceId, calendar);
        Assert.Equal(1m, local.DailyTrendUsd.Single(p => p.DateUtc == day.AddDays(-1)).CostUsd);
        Assert.Equal(2m, local.DailyTrendUsd.Single(p => p.DateUtc == day).CostUsd);
        var utc = await fleet.GetSnapshotAsync(host.WorkspaceId);
        Assert.Equal(3m, utc.DailyTrendUsd.Single(p => p.DateUtc == day).CostUsd);
    }
}
