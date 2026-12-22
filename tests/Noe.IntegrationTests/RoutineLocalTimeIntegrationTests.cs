using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Blazor;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.IntegrationTests;

public sealed class RoutineLocalTimeIntegrationTests
{
    [Fact]
    public async Task SavedRoutines_RoundTripBrowserEditsAcrossMidnightAndClockChanges()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string> { ["README.md"] = "# TestB\n" });
        await using var scope = host.Services.CreateAsyncScope();
        var service = scope.ServiceProvider.GetRequiredService<INoeBotIntelligenceService>();
        var now = new DateTimeOffset(2026, 3, 7, 12, 0, 0, TimeSpan.Zero);
        var ny = BrowserTime.FromId("America/New_York");
        var nepal = BrowserTime.FromId("Asia/Kathmandu");

        async Task<BotRoutineSummary> Save(string name, string expression, string? id = null)
        {
            var saved = await service.SaveRoutineAsync(host.Viewer, project.ProjectId,
                new CreateRoutineRequest(name, "Browser schedule", RoutineTriggerKind.Cron, expression,
                    "Review changes.", Enabled: false), id);
            var routines = await service.ListRoutinesAsync(host.Viewer, project.ProjectId);
            return Assert.Single(routines, r => r.RoutineId == saved.RoutineId);
        }

        var weekly = await Save("Weekly check", "30 1 * * 1");
        var edit = RoutineSchedule.Parse(weekly.ScheduleExpression, ny, now);
        Assert.Equal(DayOfWeek.Sunday, edit.Weekday);
        Assert.Equal(new TimeOnly(21, 30), edit.Time);
        Assert.Equal(weekly.ScheduleExpression, edit.ToCron());
        edit.Time = new(19, 15);
        var updated = await Save(weekly.Name, edit.ToCron(), weekly.RoutineId);
        Assert.Equal("15 23 * * 0", updated.ScheduleExpression);
        Assert.Equal("Sundays at 19:15", RoutineSchedule.Describe(updated.TriggerKind, updated.ScheduleExpression, ny, now));

        var starter = RoutineSchedule.Parse("0 1 * * 1-5", nepal, now, starter: true);
        var mornings = await Save("Morning check", starter.ToCron());
        Assert.Equal("15 19 * * 0-4", mornings.ScheduleExpression);
        Assert.Equal("Weekdays at 01:00", RoutineSchedule.Describe(mornings.TriggerKind, mornings.ScheduleExpression, nepal, now));
        var hourly = await Save("Hourly check", "30 * * * *");
        var minute = RoutineSchedule.Parse(hourly.ScheduleExpression, nepal, now);
        Assert.Equal(15, minute.Time.Minute);
        minute.Time = new(0, 5);
        Assert.Equal("20 * * * *", minute.ToCron());

        var monthly = await Save("Monthly check", "0 1 1 * *");
        var month = RoutineSchedule.Parse(monthly.ScheduleExpression, ny, now);
        Assert.Equal(RoutineRepeat.Custom, month.Repeat);
        Assert.Equal(monthly.ScheduleExpression, month.ToCron());
        Assert.Contains("Mar 31, 21:00", RoutineSchedule.Describe(monthly.TriggerKind, monthly.ScheduleExpression, ny, now));
    }
}
