using System.Globalization;
using Noe.Contracts.Ui;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor;

public enum RoutineRepeat { Hourly, Daily, Weekdays, Weekly, Monthly, Custom }

/// <summary>
/// The schedule form of a routine: a cron expression as "repeat, day and time" and back, plus plain wording for lists.
/// A new schedule uses the browser's time zone. A saved one keeps its own.
/// </summary>
public sealed record RoutineSchedule
{
    public RoutineRepeat Repeat { get; set; } = RoutineRepeat.Weekdays;
    public TimeOnly Time { get; set; } = new(9, 0);
    public DayOfWeek Weekday { get; set; } = DayOfWeek.Monday;
    public int MonthDay { get; set; } = 1;
    public string Custom { get; set; } = string.Empty;
    public string ZoneId { get; init; } = TimeZoneInfo.Utc.Id;

    /// <summary>The expression to store, or an empty one if the custom text is no schedule.</summary>
    public string ToCron() => CronSchedule.TryParse(ZoneId == TimeZoneInfo.Utc.Id ? Fields : $"TZ={ZoneId} {Fields}", out var cron) ? cron.Expression : string.Empty;

    /// <summary>The five fields in the schedule's time zone.</summary>
    public string Fields => Repeat switch
    {
        RoutineRepeat.Hourly => $"{Time.Minute} * * * *",
        RoutineRepeat.Daily => $"{Time.Minute} {Time.Hour} * * *",
        RoutineRepeat.Weekdays => $"{Time.Minute} {Time.Hour} * * 1-5",
        RoutineRepeat.Weekly => $"{Time.Minute} {Time.Hour} * * {(int)Weekday}",
        RoutineRepeat.Monthly => $"{Time.Minute} {Time.Hour} {MonthDay} * *",
        _ => Custom.Trim()
    };

    /// <summary>A new schedule whose fields mean the time in the browser.</summary>
    public static RoutineSchedule Starter(string? fields, BrowserTime calendar) => Read(fields) with { ZoneId = calendar.ZoneId };

    public static RoutineSchedule Parse(string? expression) => CronSchedule.TryParse(expression, out var cron)
        ? Read(cron.Fields) with { ZoneId = cron.Zone.Id }
        : new() { Repeat = RoutineRepeat.Custom, Custom = expression?.Trim() ?? "" };

    private static RoutineSchedule Read(string? fields)
    {
        if (string.IsNullOrWhiteSpace(fields))
            return new();
        var custom = new RoutineSchedule { Repeat = RoutineRepeat.Custom, Custom = fields.Trim() };
        var f = fields.ToLowerInvariant().Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (f.Length != 5 || !Number(f[0], out var minute) || f[3] != "*")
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
        var at = Time.ToString("HH:mm", CultureInfo.InvariantCulture);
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
    public static string Describe(RoutineTriggerKind trigger, string? schedule, BrowserTime calendar) => trigger switch
    {
        RoutineTriggerKind.Cron => Parse(schedule) is var form && form.ZoneId == calendar.ZoneId ? form.ToString() : $"{form} ({form.ZoneId.Replace('_', ' ')})",
        RoutineTriggerKind.Interval => Every(schedule),
        RoutineTriggerKind.Once => LiveRoutineStore.TryParseTime(schedule, out var time) ? "Once on " + calendar.ShortDateTime(time) : "Once",
        RoutineTriggerKind.OnTurnComplete => "After every reply",
        RoutineTriggerKind.OnWorkerComplete => "When an agent finishes",
        RoutineTriggerKind.Idle => $"After {IdleMinutes(schedule)} minutes without activity",
        _ => "Only when you run it"
    };

    private static string Every(string? schedule) => !Number(schedule ?? "", out var minutes) ? "Repeats"
        : minutes % 1_440 == 0 ? minutes == 1_440 ? "Every 24 hours" : $"Every {minutes / 1_440} days"
        : minutes % 60 == 0 ? minutes == 60 ? "Every hour" : $"Every {minutes / 60} hours"
        : $"Every {minutes} minutes";

    public static int IdleMinutes(string? schedule) =>
        Number(schedule ?? "", out var minutes) && minutes > 0 ? minutes : LiveRoutineStore.DefaultIdleMinutes;

    /// <summary>"in 5 h".</summary>
    public static string Until(DateTimeOffset next, DateTimeOffset now)
    {
        var wait = next - now;
        return wait.TotalSeconds < 45 ? "in under a minute"
            : wait.TotalMinutes < 90 ? $"in {Math.Round(wait.TotalMinutes)} min"
            : wait.TotalHours < 36 ? $"in {Math.Round(wait.TotalHours)} h"
            : $"in {Math.Round(wait.TotalDays)} days";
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
