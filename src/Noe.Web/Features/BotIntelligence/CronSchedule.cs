using System.Globalization;

namespace Noe.Web.Projections.Live;

/// <summary>
/// Dependency-free 5-field cron evaluator (minute hour day-of-month month day-of-week). It runs in UTC, or in the time zone
/// of a <c>TZ=Europe/Lisbon</c> prefix, so "every day at 9" stays at 9 when the clocks change.
/// Supports <c>*</c>, exact values, ranges <c>a-b</c>, steps <c>*/n</c> and <c>a-b/n</c>, lists <c>a,b,c</c>, month and
/// weekday names (<c>jan</c>, <c>mon</c>), Sunday as 0 or 7, and the <c>@hourly</c>/<c>@daily</c>/<c>@weekly</c>/
/// <c>@monthly</c>/<c>@yearly</c> macros. When both day fields are restricted a time matches either (Vixie semantics).
/// </summary>
public sealed class CronSchedule
{
    private const string ZonePrefix = "TZ=";
    private const ulong EveryHour = (1UL << 24) - 1;
    private static readonly string[] MonthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    private static readonly string[] DayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

    private readonly ulong _minutes, _hours, _days, _months, _weekdays;
    private readonly bool _anyDay, _anyWeekday;

    /// <summary>The whole expression, with its time zone.</summary>
    public string Expression => Zone.Id == TimeZoneInfo.Utc.Id ? Fields : $"{ZonePrefix}{Zone.Id} {Fields}";

    /// <summary>The five fields alone.</summary>
    public string Fields { get; }

    public TimeZoneInfo Zone { get; }

    private CronSchedule(string fields, TimeZoneInfo zone, ulong minutes, ulong hours, ulong days, ulong months, ulong weekdays, bool anyDay, bool anyWeekday)
    {
        Fields = fields;
        Zone = zone;
        _minutes = minutes;
        _hours = hours;
        _days = days;
        _months = months;
        _weekdays = weekdays;
        _anyDay = anyDay;
        _anyWeekday = anyWeekday;
    }

    public static bool TryParse(string? expression, out CronSchedule schedule)
    {
        schedule = null!;
        if (string.IsNullOrWhiteSpace(expression) || expression.Length > 200) return false;
        string text = expression.Trim();
        var zone = TimeZoneInfo.Utc;
        if (text.StartsWith(ZonePrefix, StringComparison.OrdinalIgnoreCase))
        {
            string[] parts = text.Split((char[]?)null, 2, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length != 2 || !TimeZoneInfo.TryFindSystemTimeZoneById(parts[0][ZonePrefix.Length..], out zone!)) return false;
            text = parts[1];
        }
        text = text.ToLowerInvariant() switch
        {
            "@hourly" => "0 * * * *",
            "@daily" or "@midnight" => "0 0 * * *",
            "@weekly" => "0 0 * * 0",
            "@monthly" => "0 0 1 * *",
            "@yearly" or "@annually" => "0 0 1 1 *",
            var other => other
        };
        string[] fields = text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (fields.Length != 5) return false;
        if (!TryField(fields[0], 0, 59, null, out ulong minutes, out _)
            || !TryField(fields[1], 0, 23, null, out ulong hours, out _)
            || !TryField(fields[2], 1, 31, null, out ulong days, out bool anyDay)
            || !TryField(fields[3], 1, 12, MonthNames, out ulong months, out _)
            || !TryField(fields[4], 0, 7, DayNames, out ulong weekdays, out bool anyWeekday))
            return false;
        if ((weekdays & (1UL << 7)) != 0) weekdays = (weekdays | 1UL) & ~(1UL << 7);
        schedule = new CronSchedule(string.Join(' ', fields), zone, minutes, hours, days, months, weekdays, anyDay, anyWeekday);
        return true;
    }

    /// <summary>The first matching minute strictly after <paramref name="after"/>, or null within five years.</summary>
    public DateTimeOffset? GetNextOccurrence(DateTimeOffset after)
    {
        var first = DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(after, Zone).DateTime);
        for (var day = first; day <= first.AddYears(5); day = day.AddDays(1))
        {
            if (!Bit(_months, day.Month))
            {
                day = new DateOnly(day.Year, day.Month, 1).AddMonths(1).AddDays(-1);
                continue;
            }
            if (!DayMatches(day)) continue;
            DateTimeOffset? next = null;
            for (int hour = 0; hour < 24; hour++)
            {
                if (!Bit(_hours, hour)) continue;
                for (int minute = 0; minute < 60; minute++)
                {
                    if (!Bit(_minutes, minute)) continue;
                    foreach (var time in Instants(day.ToDateTime(new TimeOnly(hour, minute))))
                        if (time > after && (next is null || time < next)) next = time;
                }
            }
            if (next is not null) return next.Value.ToUniversalTime();
        }
        return null;
    }

    /// <summary>
    /// A time that the clocks skip becomes the first valid one after it. A time that comes twice counts once, except in a
    /// schedule for every hour.
    /// </summary>
    private IEnumerable<DateTimeOffset> Instants(DateTime wall)
    {
        if (Zone.IsAmbiguousTime(wall))
        {
            var offsets = Zone.GetAmbiguousTimeOffsets(wall);
            yield return new(wall, offsets.Max());
            if (_hours == EveryHour) yield return new(wall, offsets.Min());
            yield break;
        }
        while (Zone.IsInvalidTime(wall)) wall = wall.AddMinutes(1);
        yield return new(wall, Zone.GetUtcOffset(wall));
    }

    public override string ToString() => Expression;

    private bool DayMatches(DateOnly t)
    {
        bool dom = Bit(_days, t.Day);
        bool dow = Bit(_weekdays, (int)t.DayOfWeek);
        if (_anyDay && _anyWeekday) return true;
        if (_anyDay) return dow;
        if (_anyWeekday) return dom;
        return dom || dow;
    }

    private static bool Bit(ulong mask, int value) => (mask & (1UL << value)) != 0;

    private static bool TryField(string field, int min, int max, string[]? names, out ulong mask, out bool star)
    {
        mask = 0;
        star = field.StartsWith('*');
        foreach (string part in field.Split(','))
        {
            if (part.Length == 0) return false;
            string range = part;
            int step = 1;
            int slash = part.IndexOf('/');
            if (slash >= 0)
            {
                if (!int.TryParse(part.AsSpan(slash + 1), NumberStyles.None, CultureInfo.InvariantCulture, out step) || step < 1 || step > max)
                    return false;
                range = part[..slash];
            }
            int lo, hi;
            if (range == "*")
            {
                lo = min;
                hi = max == 7 ? 6 : max;
            }
            else
            {
                int dash = range.IndexOf('-');
                if (dash > 0)
                {
                    if (!TryValue(range[..dash], names, min, out lo) || !TryValue(range[(dash + 1)..], names, min, out hi)) return false;
                }
                else
                {
                    if (!TryValue(range, names, min, out lo)) return false;
                    hi = slash >= 0 ? (max == 7 ? 6 : max) : lo; // "5/15" means 5-max/15
                }
            }
            if (lo < min || hi > max || lo > hi) return false;
            for (int v = lo; v <= hi; v += step) mask |= 1UL << v;
        }
        return mask != 0;
    }

    private static bool TryValue(string text, string[]? names, int min, out int value)
    {
        if (int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out value)) return true;
        if (names is not null && Array.IndexOf(names, text) is int index and >= 0)
        {
            value = index + (min == 1 ? 1 : 0);
            return true;
        }
        return false;
    }
}
