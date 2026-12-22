using System.Globalization;

namespace Noe.Web.Blazor.State;

/// <summary>Browser calendar and display formatting for one interactive circuit.</summary>
public sealed class BrowserTime(TimeZoneInfo zone)
{
    public static BrowserTime Fallback { get; } = new(TimeZoneInfo.Utc);

    public static BrowserTime FromId(string? id) =>
        !string.IsNullOrWhiteSpace(id) && TimeZoneInfo.TryFindSystemTimeZoneById(id, out var resolved)
            ? new(resolved) : Fallback;

    public string ZoneId => zone.Id;

    public DateTimeOffset Local(DateTimeOffset instant) => TimeZoneInfo.ConvertTime(instant, zone);

    public DateOnly Date(DateTimeOffset instant) => DateOnly.FromDateTime(Local(instant).DateTime);

    public string Format(DateTimeOffset instant, string format, IFormatProvider? culture = null) =>
        Local(instant).ToString(format, culture ?? CultureInfo.InvariantCulture);

    public string Clock(DateTimeOffset instant) => Format(instant, "HH:mm");
    public string MonthDay(DateTimeOffset instant) => Format(instant, "MMM d");
    public string ShortDateTime(DateTimeOffset instant) => Format(instant, "MMM d, HH:mm");

    public string Relative(DateTimeOffset instant, DateTimeOffset now) => NoeUiFormat.Relative(Local(instant), now);

    /// <summary>Resolve a calendar boundary independently so elapsed durations follow daylight saving transitions.</summary>
    public DateTimeOffset Boundary(DateOnly date, int hour = 0) => At(date.ToDateTime(new TimeOnly(hour, 0), DateTimeKind.Unspecified));

    /// <summary>The instant of a time on the user's clock.</summary>
    public DateTimeOffset At(DateTime wall)
    {
        // A skipped boundary starts at the first valid minute. A repeated one starts at its first occurrence.
        while (zone.IsInvalidTime(wall))
            wall = wall.AddMinutes(1);
        var offset = zone.IsAmbiguousTime(wall) ? zone.GetAmbiguousTimeOffsets(wall).Max() : zone.GetUtcOffset(wall);
        return new DateTimeOffset(wall, offset);
    }
}
