using System.Collections.Frozen;

namespace Noe.Providers.Routing;

/// <summary>
/// DeepSeek peak-pricing windows: Monday–Friday 01:00–04:00 and 06:00–10:00 UTC (end-exclusive),
/// except on configured UTC holiday dates.
/// </summary>
public sealed class DeepSeekPeakSchedule
{
    private static readonly (TimeOnly Start, TimeOnly End)[] Windows =
    [
        (new TimeOnly(1, 0), new TimeOnly(4, 0)),
        (new TimeOnly(6, 0), new TimeOnly(10, 0)),
    ];

    private readonly FrozenSet<DateOnly> _holidays;

    public DeepSeekPeakSchedule(IEnumerable<DateOnly>? holidays = null) =>
        _holidays = (holidays ?? []).ToFrozenSet();

    public IReadOnlySet<DateOnly> Holidays => _holidays;

    public bool IsPeak(DateTimeOffset at)
    {
        var utc = at.UtcDateTime;
        if (utc.DayOfWeek is DayOfWeek.Saturday or DayOfWeek.Sunday)
        {
            return false;
        }

        if (_holidays.Contains(DateOnly.FromDateTime(utc)))
        {
            return false;
        }

        var time = TimeOnly.FromDateTime(utc);
        foreach (var (start, end) in Windows)
        {
            if (time >= start && time < end)
            {
                return true;
            }
        }

        return false;
    }

    public string Describe(DateTimeOffset at) =>
        IsPeak(at)
            ? $"{at.UtcDateTime:yyyy-MM-dd HH:mm} UTC is inside the DeepSeek peak window (Mon–Fri 01–04, 06–10 UTC)"
            : $"{at.UtcDateTime:yyyy-MM-dd HH:mm} UTC is off-peak for DeepSeek";
}
