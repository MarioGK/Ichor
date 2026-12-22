using System.Globalization;
using Noe.Web.Blazor.State;

namespace Noe.Web.Projections.Live;

public sealed record QuotaSpan(DateTimeOffset Start, DateTimeOffset End, int Days);

public sealed record QuotaColumn(DateTimeOffset At, TimeSpan Duration, bool IsDayStart, bool IsToday, bool IsWeekend,
    string Weekday, string Label);

public sealed record QuotaLaneLimit(string Label, double Remaining);

public sealed record QuotaLane(QuotaAccount Account, WorkspaceRateWindow Window, DateTimeOffset Anchor, TimeSpan Period,
    double Remaining, IReadOnlyList<QuotaLaneLimit> Limits)
{
    public string Id => Account.Key;
    public WindowPacing? Pacing(DateTimeOffset now) => QuotaPacing.Compute(Window.UsedPercent, Anchor, Period, now);
}

public enum QuotaBarState { Past, Live, Next }

public sealed record QuotaBar(DateTimeOffset Start, DateTimeOffset End, double LeftPercent, double WidthPercent,
    QuotaBarState State, double? Remaining, double? UsedFillPercent);

public sealed record QuotaExhaustionMarker(DateTimeOffset ExhaustsAt, DateTimeOffset ResetsAt, double EarlyBySec,
    string EarlyLabel, double LeftPercent, WindowPacing Pacing);

/// <summary>Reset schedule math ported from the Quota Overview timeline, in UTC.</summary>
public static class QuotaSchedule
{
    private static readonly string[] Weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

    public static int SpanDays(QuotaPaceMode mode) => mode == QuotaPaceMode.Session ? 3 : 14;

    public static DateTimeOffset StartOfDay(DateTimeOffset at)
    {
        var utc = at.ToUniversalTime();
        return new DateTimeOffset(utc.Year, utc.Month, utc.Day, 0, 0, 0, TimeSpan.Zero);
    }

    /// <summary>Weekly: two weeks from Sunday, moved a week per step. Session: three days from today, a day per step.</summary>
    public static QuotaSpan Span(QuotaPaceMode mode, int offset, DateTimeOffset now, BrowserTime? browserTime = null)
    {
        var time = browserTime ?? BrowserTime.Fallback;
        var days = SpanDays(mode);
        var today = time.Date(now);
        var start = mode == QuotaPaceMode.Weekly
            ? today.AddDays(-(int)today.DayOfWeek + offset * 7)
            : today.AddDays(offset);
        return new(time.Boundary(start), time.Boundary(start.AddDays(days)), days);
    }

    public static IReadOnlyList<QuotaColumn> Columns(QuotaPaceMode mode, QuotaSpan span, DateTimeOffset now,
        BrowserTime? browserTime = null)
    {
        var time = browserTime ?? BrowserTime.Fallback;
        var slotsPerDay = mode == QuotaPaceMode.Session ? 4 : 1;
        var slotHours = 24 / slotsPerDay;
        var today = time.Date(now);
        var first = time.Date(span.Start);
        var columns = new List<QuotaColumn>(span.Days * slotsPerDay);
        var at = span.Start;
        for (var i = 0; i < span.Days * slotsPerDay; i++)
        {
            var date = first.AddDays(i / slotsPerDay);
            var isDayStart = i % slotsPerDay == 0;
            var next = time.Boundary(first.AddDays((i + 1) / slotsPerDay), (i + 1) % slotsPerDay * slotHours);
            columns.Add(new(at, next - at, isDayStart, date == today,
                date.DayOfWeek is DayOfWeek.Saturday or DayOfWeek.Sunday, Weekdays[(int)date.DayOfWeek],
                isDayStart ? time.MonthDay(at) : time.Clock(at)));
            at = next;
        }
        return columns;
    }

    /// <summary>One lane per pool: the 5-hour window in session mode; otherwise the 7-day window or the longest that fits.</summary>
    public static IReadOnlyList<QuotaLane> Lanes(IEnumerable<QuotaAccount> accounts, QuotaPaceMode mode)
    {
        var maxPeriod = mode == QuotaPaceMode.Session ? QuotaPacing.SessionPeriod : TimeSpan.FromDays(SpanDays(mode));
        var lanes = new List<QuotaLane>();
        foreach (var account in accounts)
        {
            var windows = account.Windows.Where(w => w.ResetsAt is not null && w.Period > TimeSpan.Zero).ToArray();
            var target = mode == QuotaPaceMode.Session ? QuotaPacing.SessionPeriod : QuotaPacing.WeeklyPeriod;
            var chosen = windows.FirstOrDefault(w => w.Period == target && w.Period <= maxPeriod) ?? Preferred(windows, maxPeriod);
            if (chosen is null || (mode == QuotaPaceMode.Session && chosen.Period != QuotaPacing.SessionPeriod)) continue;

            var limits = account.Windows.Take(3)
                .Select(w => new QuotaLaneLimit(ShortLabel(w), QuotaPacing.Round(100 - w.UsedPercent))).ToArray();
            lanes.Add(new(account, chosen, chosen.ResetsAt!.Value, chosen.Period!.Value,
                QuotaPacing.Round(100 - chosen.UsedPercent), limits));
        }
        return lanes;
    }

    /// <summary>The longest window that fits; the earliest reset breaks ties.</summary>
    private static WorkspaceRateWindow? Preferred(IReadOnlyList<WorkspaceRateWindow> windows, TimeSpan maxPeriod)
    {
        if (windows.Count == 0) return null;
        var fitting = windows.Where(w => w.Period <= maxPeriod).ToArray();
        var pool = fitting.Length > 0 ? fitting : windows;
        return pool.Aggregate((best, cur) =>
        {
            var diff = cur.Period!.Value.CompareTo(best.Period!.Value);
            if (diff == 0) return cur.ResetsAt < best.ResetsAt ? cur : best;
            return diff > 0 ? cur : best;
        });
    }

    public static IEnumerable<(DateTimeOffset Start, DateTimeOffset End)> Instances(
        DateTimeOffset anchor, TimeSpan period, DateTimeOffset spanStart, DateTimeOffset spanEnd)
    {
        if (period <= TimeSpan.Zero || spanEnd <= spanStart) yield break;
        if (Math.Ceiling((spanEnd - spanStart) / period) + 2 > 1000) yield break;
        var end = anchor + period * Math.Ceiling((spanStart - anchor) / period);
        while (end - period < spanEnd)
        {
            yield return (end - period, end);
            end += period;
        }
    }

    public static double? UsedFillPercent(DateTimeOffset winStart, DateTimeOffset winEnd, DateTimeOffset spanStart,
        DateTimeOffset spanEnd, double? remaining)
    {
        if (remaining is not { } rem) return null;
        var total = winEnd - winStart;
        var visStart = winStart > spanStart ? winStart : spanStart;
        var visEnd = winEnd < spanEnd ? winEnd : spanEnd;
        if (total <= TimeSpan.Zero || visEnd <= visStart) return null;
        var usedEdge = winStart + total * ((100 - rem) / 100);
        if (usedEdge <= visStart) return 0;
        var edge = usedEdge < visEnd ? usedEdge : visEnd;
        return QuotaPacing.Clamp((edge - visStart) / (visEnd - visStart) * 100);
    }

    public static IReadOnlyList<QuotaBar> Bars(QuotaLane lane, QuotaSpan span, DateTimeOffset now, QuotaPaceMode mode)
    {
        if (mode == QuotaPaceMode.Session && lane.Period != QuotaPacing.SessionPeriod) return [];
        var spanDur = span.End - span.Start;
        if (spanDur <= TimeSpan.Zero) return [];
        double PctOf(DateTimeOffset at) => (at - span.Start) / spanDur * 100;

        var instances = Instances(lane.Anchor, lane.Period, span.Start, span.End).ToList();
        // A 14-day grid shows the active window and its neighbours instead of dozens of 5-hour slivers.
        if (mode == QuotaPaceMode.Weekly && lane.Period < TimeSpan.FromHours(24) && instances.Count > 4)
        {
            var live = instances.FindIndex(i => i.End > now && i.Start <= now);
            var center = live >= 0 ? live : instances.FindIndex(i => i.End >= lane.Anchor);
            if (center >= 0)
            {
                var from = Math.Max(0, center - 1);
                instances = instances.GetRange(from, Math.Min(instances.Count, center + 3) - from);
            }
        }

        var bars = new List<QuotaBar>();
        foreach (var (start, end) in instances)
        {
            var left = Math.Max(0, PctOf(start));
            var right = Math.Min(100, PctOf(end));
            if (right <= 0 || left >= 100 || right <= left) continue;
            var state = end <= now ? QuotaBarState.Past : start <= now ? QuotaBarState.Live : QuotaBarState.Next;
            double? remaining = state == QuotaBarState.Live && end == lane.Anchor ? lane.Remaining : null;
            bars.Add(new(start, end, left, right - left, state, remaining,
                UsedFillPercent(start, end, span.Start, span.End, remaining)));
        }
        return bars;
    }

    /// <summary>Where an over-paced window is projected to hit 100% before it resets, if inside the span.</summary>
    public static QuotaExhaustionMarker? Exhaustion(QuotaLane lane, QuotaSpan span, DateTimeOffset now)
    {
        var spanDur = span.End - span.Start;
        if (spanDur <= TimeSpan.Zero) return null;
        var pacing = lane.Pacing(now);
        if (pacing is not { Status: PaceStatus.Over, ExhaustsAt: { } exhausts }) return null;
        if (exhausts <= now || exhausts >= lane.Anchor || exhausts < span.Start || exhausts >= span.End) return null;
        return new(exhausts, lane.Anchor, pacing.EarlyBySec, QuotaPacing.DurationBrief(pacing.EarlyBySec, pacing.Unit),
            (exhausts - span.Start) / spanDur * 100, pacing);
    }

    /// <summary>Lanes sorted by next reset, with 5-hour lanes last in the weekly view.</summary>
    public static IReadOnlyList<QuotaLane> Agenda(IEnumerable<QuotaLane> lanes, QuotaPaceMode mode) =>
        lanes.OrderBy(l => mode == QuotaPaceMode.Weekly && l.Period < TimeSpan.FromHours(24) ? 1 : 0)
            .ThenBy(l => l.Anchor).ToArray();

    public static string ShortLabel(WorkspaceRateWindow window) => window.Period is { } p ? PeriodText(p) : window.Window;

    public static string PeriodText(TimeSpan period) => period < TimeSpan.FromHours(24)
        ? QuotaPacing.RoundText(period.TotalHours) + "h"
        : QuotaPacing.RoundText(period.TotalDays) + "d";

    public static string MonthDay(DateTimeOffset at) => at.ToUniversalTime().ToString("MMM d", CultureInfo.InvariantCulture);
    public static string Clock(DateTimeOffset at) => at.ToUniversalTime().ToString("HH:mm", CultureInfo.InvariantCulture);
    public static string ShortDateTime(DateTimeOffset at) => at.ToUniversalTime().ToString("MMM d, HH:mm", CultureInfo.InvariantCulture);
}
