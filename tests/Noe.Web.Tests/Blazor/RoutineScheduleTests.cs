using Noe.Contracts.Ui;
using Noe.Web.Blazor;
using Xunit;

namespace Noe.Web.Tests.Blazor;

public sealed class RoutineScheduleTests
{
    [Theory]
    [InlineData("5 * * * *", RoutineRepeat.Hourly, "Every hour at :05")]
    [InlineData("0 3 * * *", RoutineRepeat.Daily, "Every day at 03:00 UTC")]
    [InlineData("30 9 * * 1-5", RoutineRepeat.Weekdays, "Weekdays at 09:30 UTC")]
    [InlineData("0 6 * * 1", RoutineRepeat.Weekly, "Mondays at 06:00 UTC")]
    [InlineData("0 6 * * 0", RoutineRepeat.Weekly, "Sundays at 06:00 UTC")]
    [InlineData("15 8 31 * *", RoutineRepeat.Monthly, "Monthly on day 31 at 08:15 UTC")]
    [InlineData("*/15 * * * *", RoutineRepeat.Custom, "Every 15 minutes")]
    [InlineData("0 */6 * * *", RoutineRepeat.Custom, "Every 6 hours")]
    [InlineData("0 9 1 1 *", RoutineRepeat.Custom, "Cron 0 9 1 1 *")]
    [InlineData("0 9 1 * 1", RoutineRepeat.Custom, "Cron 0 9 1 * 1")]
    [InlineData("not cron", RoutineRepeat.Custom, "Cron not cron")]
    public void ReadsAndWritesTheSameSchedule(string cron, RoutineRepeat repeat, string words)
    {
        var schedule = RoutineSchedule.Parse(cron);
        Assert.Equal(repeat, schedule.Repeat);
        Assert.Equal(cron, schedule.ToCron());
        Assert.Equal(words, schedule.ToString());
    }

    [Theory]
    [InlineData("@daily", "0 0 * * *")]
    [InlineData("0 9 * * mon-fri", "0 9 * * 1-5")]
    [InlineData("0 9 * * SUN", "0 9 * * 0")]
    [InlineData("0 9 * * 7", "0 9 * * 0")]
    public void UnderstandsNames(string cron, string same) => Assert.Equal(same, RoutineSchedule.Parse(cron).ToCron());

    [Fact]
    public void SaysWhenItRunsNext()
    {
        var now = new DateTimeOffset(2026, 12, 22, 14, 0, 0, TimeSpan.Zero); // a Tuesday
        Assert.Equal("in 19 h", RoutineSchedule.NextRun(RoutineTriggerKind.Cron, "0 9 * * 1-5", now));
        Assert.Equal("in 5 days", RoutineSchedule.NextRun(RoutineTriggerKind.Cron, "0 9 * * 0", now.AddHours(-6)));
        Assert.Equal("in 30 min", RoutineSchedule.NextRun(RoutineTriggerKind.Cron, "30 * * * *", now));
        Assert.Null(RoutineSchedule.NextRun(RoutineTriggerKind.Cron, "not cron", now));
        Assert.Null(RoutineSchedule.NextRun(RoutineTriggerKind.Idle, "30", now));
        Assert.Equal("After 45 minutes without activity", RoutineSchedule.Describe(RoutineTriggerKind.Idle, "45"));
    }
}
