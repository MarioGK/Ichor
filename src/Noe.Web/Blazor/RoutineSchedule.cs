using System.Globalization;
using Noe.Contracts.Ui;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor;

public enum RoutineRepeat { Hourly, Daily, Weekdays, Weekly, Monthly, Custom }

/// <summary>
/// The schedule form of a routine: a cron expression as "repeat, day and time" and back, plus plain wording for lists.
/// Anything the form cannot show stays an editable cron expression. Times are UTC, like <see cref="CronSchedule"/>.
/// </summary>
public sealed record RoutineSchedule
{
    public RoutineRepeat Repeat { get; set; } = RoutineRepeat.Weekdays;
    public TimeOnly Time { get; set; } = new(9, 0);
    public DayOfWeek Weekday { get; set; } = DayOfWeek.Monday;
    public int MonthDay { get; set; } = 1;
    public string Custom { get; set; } = string.Empty;

    public string ToCron() => Repeat switch
    {
        RoutineRepeat.Hourly => $"{Time.Minute} * * * *",
        RoutineRepeat.Daily => $"{Time.Minute} {Time.Hour} * * *",
        RoutineRepeat.Weekdays => $"{Time.Minute} {Time.Hour} * * 1-5",
        RoutineRepeat.Weekly => $"{Time.Minute} {Time.Hour} * * {(int)Weekday}",
        RoutineRepeat.Monthly => $"{Time.Minute} {Time.Hour} {MonthDay} * *",
        _ => Custom.Trim()
    };

    public static RoutineSchedule Parse(string? cron)
    {
        if (string.IsNullOrWhiteSpace(cron))
            return new();
        var custom = new RoutineSchedule { Repeat = RoutineRepeat.Custom, Custom = cron.Trim() };
        if (!CronSchedule.TryParse(cron, out var parsed))
            return custom;
        // Macros such as @daily keep their name in the expression, so read the parsed five fields instead.
        var f = parsed.Expression.ToLowerInvariant().Split(' ');
        if (!Number(f[0], out var minute) || f[3] != "*")
            return custom;
        if (f[1] == "*")
            return f[2] == "*" && f[4] == "*" ? new() { Repeat = RoutineRepeat.Hourly, Time = new(0, minute) } : custom;
        if (!Number(f[1], out var hour))
            return custom;
        var time = new TimeOnly(hour, minute);
        if (f[2] != "*")
            return f[4] == "*" && Number(f[2], out var day) ? new() { Repeat = RoutineRepeat.Monthly, Time = time, MonthDay = day } : custom;
        return f[4] switch
        {
            "*" => new() { Repeat = RoutineRepeat.Daily, Time = time },
            "1-5" or "mon-fri" => new() { Repeat = RoutineRepeat.Weekdays, Time = time },
            var name when Day(name) is { } weekday => new() { Repeat = RoutineRepeat.Weekly, Time = time, Weekday = weekday },
            _ => custom
        };
    }

    public override string ToString()
    {
        var at = Time.ToString("HH:mm", CultureInfo.InvariantCulture) + " UTC";
        return Repeat switch
        {
            RoutineRepeat.Hourly => Time.Minute == 0 ? "Every hour" : $"Every hour at :{Time.Minute:00}",
            RoutineRepeat.Daily => $"Every day at {at}",
            RoutineRepeat.Weekdays => $"Weekdays at {at}",
            RoutineRepeat.Weekly => $"{Weekday}s at {at}",
            RoutineRepeat.Monthly => $"Monthly on day {MonthDay} at {at}",
            _ => DescribeSteps(Custom) ?? $"Cron {Custom}"
        };
    }

    /// <summary>When a routine runs, in words.</summary>
    public static string Describe(RoutineTriggerKind trigger, string? schedule) => trigger switch
    {
        RoutineTriggerKind.Cron => Parse(schedule).ToString(),
        RoutineTriggerKind.OnTurnComplete => "After every reply",
        RoutineTriggerKind.OnWorkerComplete => "When an agent finishes",
        RoutineTriggerKind.Idle => $"After {IdleMinutes(schedule)} minutes without activity",
        _ => "Only when you run it"
    };

    public static int IdleMinutes(string? schedule) =>
        int.TryParse(schedule, NumberStyles.None, CultureInfo.InvariantCulture, out var minutes) && minutes > 0 ? minutes : LiveRoutineStore.DefaultIdleMinutes;

    /// <summary>"in 5 h", or <see langword="null"/> when the routine has no fixed next run.</summary>
    public static string? NextRun(RoutineTriggerKind trigger, string? schedule, DateTimeOffset now)
    {
        if (trigger != RoutineTriggerKind.Cron || !CronSchedule.TryParse(schedule, out var cron) || cron.GetNextOccurrence(now) is not { } next)
            return null;
        var wait = next - now;
        return wait.TotalMinutes < 1 ? "in under a minute"
            : wait.TotalHours < 1 ? $"in {(int)wait.TotalMinutes} min"
            : wait.TotalDays < 2 ? $"in {(int)wait.TotalHours} h"
            : $"in {(int)wait.TotalDays} days";
    }

    private static string? DescribeSteps(string cron)
    {
        var f = cron.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (f.Length != 5 || f[2] != "*" || f[3] != "*" || f[4] != "*")
            return null;
        if (f[1] == "*" && f[0].StartsWith("*/", StringComparison.Ordinal) && Number(f[0][2..], out var minutes))
            return $"Every {minutes} minutes";
        return Number(f[0], out _) && f[1].StartsWith("*/", StringComparison.Ordinal) && Number(f[1][2..], out var hours) ? $"Every {hours} hours" : null;
    }

    private static bool Number(string text, out int value) => int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out value);

    private static DayOfWeek? Day(string text)
    {
        if (Number(text, out var number))
            return (DayOfWeek)(number % 7);
        var index = Array.FindIndex(CultureInfo.InvariantCulture.DateTimeFormat.AbbreviatedDayNames, d => d.Equals(text, StringComparison.OrdinalIgnoreCase));
        return index < 0 ? null : (DayOfWeek)index;
    }
}
