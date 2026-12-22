using System.Globalization;
using System.Text.Json;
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
    public async Task SavedRoutines_KeepTheUsersTimeAcrossClockChanges()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string> { ["README.md"] = "# TestB\n" });
        await using var scope = host.Services.CreateAsyncScope();
        var service = scope.ServiceProvider.GetRequiredService<INoeBotIntelligenceService>();
        var ny = BrowserTime.FromId("America/New_York");
        var nepal = BrowserTime.FromId("Asia/Kathmandu");

        async Task<BotRoutineSummary> Save(string name, RoutineTriggerKind kind, string? schedule, string? id = null, bool enabled = false)
        {
            var saved = await service.SaveRoutineAsync(host.Viewer, project.ProjectId,
                new CreateRoutineRequest(name, "Browser schedule", kind, schedule, "Review changes.", Enabled: enabled), id);
            return Assert.Single(await service.ListRoutinesAsync(host.Viewer, project.ProjectId), r => r.RoutineId == saved.RoutineId);
        }
        static string? Next(BotRoutineSummary routine, string after)
        {
            Assert.True(CronSchedule.TryParse(routine.ScheduleExpression, out var cron));
            return cron.GetNextOccurrence(DateTimeOffset.Parse(after, CultureInfo.InvariantCulture))?.ToString("yyyy-MM-dd HH:mm zz", CultureInfo.InvariantCulture);
        }

        // 9 o'clock in New York is 14:00 UTC in winter and 13:00 UTC in summer. Summer time starts on March 8.
        var mornings = await Save("Morning check", RoutineTriggerKind.Cron, RoutineSchedule.Starter("0 9 * * *", ny).ToCron());
        Assert.Equal("TZ=America/New_York 0 9 * * *", mornings.ScheduleExpression);
        Assert.Equal("2026-03-07 14:00 +00", Next(mornings, "2026-03-07T00:00Z"));
        Assert.Equal("2026-03-08 13:00 +00", Next(mornings, "2026-03-07T14:00Z"));
        Assert.Equal("Every day at 09:00", RoutineSchedule.Describe(mornings.TriggerKind, mornings.ScheduleExpression, ny));
        Assert.Equal("Every day at 09:00 (America/New York)", RoutineSchedule.Describe(mornings.TriggerKind, mornings.ScheduleExpression, nepal));

        // 02:30 does not exist on March 8 and 01:30 comes twice on November 1. Each day still gets one run.
        var night = await Save("Night check", RoutineTriggerKind.Cron, "TZ=America/New_York 30 2 * * *");
        Assert.Equal("2026-03-08 07:00 +00", Next(night, "2026-03-07T08:00Z"));
        Assert.Equal("2026-03-09 06:30 +00", Next(night, "2026-03-08T07:00Z"));
        var twice = await Save("Late check", RoutineTriggerKind.Cron, "TZ=America/New_York 30 1 * * *");
        Assert.Equal("2026-11-01 05:30 +00", Next(twice, "2026-11-01T00:00Z"));
        Assert.Equal("2026-11-02 06:30 +00", Next(twice, "2026-11-01T05:30Z"));

        // An edit keeps the zone of the schedule, and schedules from before zones stay in UTC.
        var weekly = await Save("Weekly check", RoutineTriggerKind.Cron, "TZ=Asia/Kathmandu 30 1 * * 1");
        var edit = RoutineSchedule.Parse(weekly.ScheduleExpression);
        Assert.Equal((RoutineRepeat.Weekly, DayOfWeek.Monday, new TimeOnly(1, 30)), (edit.Repeat, edit.Weekday, edit.Time));
        edit.Time = new(19, 15);
        var updated = await Save(weekly.Name, RoutineTriggerKind.Cron, edit.ToCron(), weekly.RoutineId);
        Assert.Equal("TZ=Asia/Kathmandu 15 19 * * 1", updated.ScheduleExpression);
        Assert.Equal("Mondays at 19:15", RoutineSchedule.Describe(updated.TriggerKind, updated.ScheduleExpression, nepal));
        var old = await Save("Old check", RoutineTriggerKind.Cron, "0 1 1 * *");
        Assert.Equal("0 1 1 * *", RoutineSchedule.Parse(old.ScheduleExpression).ToCron());
        Assert.Equal("Monthly on day 1 at 01:00 (UTC)", RoutineSchedule.Describe(old.TriggerKind, old.ScheduleExpression, ny));

        // Every few minutes counts from the last run. A single time is stored in UTC and cannot start in the past.
        var often = await Save("Often", RoutineTriggerKind.Interval, "90", enabled: true);
        Assert.Equal(TimeSpan.FromMinutes(90), often.NextRunAt - often.CreatedAt);
        Assert.Equal("Every 90 minutes", RoutineSchedule.Describe(often.TriggerKind, often.ScheduleExpression, ny));
        var once = await Save("Once", RoutineTriggerKind.Once, ny.At(new DateTime(2099, 7, 1, 9, 0, 0)).ToString("O"), enabled: true);
        Assert.Equal("2099-07-01T13:00:00Z", once.ScheduleExpression);
        Assert.Equal("Once on Jul 1, 09:00", RoutineSchedule.Describe(once.TriggerKind, once.ScheduleExpression, ny));
        foreach (var (kind, schedule, code) in new[]
        {
            (RoutineTriggerKind.Interval, "4", "invalid_schedule"), (RoutineTriggerKind.Once, "2099-07-01T09:00", "invalid_schedule"),
            (RoutineTriggerKind.Once, "2020-01-01T09:00Z", "schedule_in_the_past"), (RoutineTriggerKind.Cron, "TZ=Nowhere/City 0 9 * * *", "invalid_schedule")
        })
            Assert.Equal(code, (await Assert.ThrowsAsync<BotIntelligenceException>(() => Save("Bad", kind, schedule, enabled: true))).Code);

        // Without a model a run fails visibly instead of waiting forever.
        await host.PostJsonAsync($"/api/projects/{project.ProjectId.Value}/routines/{often.RoutineId}/run", new { });
        JsonElement run = default;
        await host.WaitUntilAsync(async () =>
        {
            run = (await host.GetJsonAsync($"/api/projects/{project.ProjectId.Value}/routines/{often.RoutineId}/runs")).EnumerateArray().Single();
            return run.GetProperty("state").GetString() == "failed";
        }, "the run to fail");
        Assert.Contains("No model is ready", run.GetProperty("outcome").GetString(), StringComparison.Ordinal);
        Assert.StartsWith("Failed: No model is ready", (await service.ListRoutinesAsync(host.Viewer, project.ProjectId)).Single(r => r.RoutineId == often.RoutineId).LastOutcome, StringComparison.Ordinal);
    }
}
