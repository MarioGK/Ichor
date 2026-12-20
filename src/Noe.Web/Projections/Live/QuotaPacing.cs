using System.Globalization;

namespace Noe.Web.Projections.Live;

public enum QuotaTone { Muted, Ok, Warn, Crit }

public enum PaceStatus { Exhausted, Over, Under, OnPace, Early }

public enum PaceUnit { Hour, Day }

/// <summary>Which window drives the headline, pacing and schedule: the 7-day week or the 5-hour session.</summary>
public enum QuotaPaceMode { Weekly, Session }

/// <summary>Pacing for one rolling window: where usage should be now, where it is, and what that projects to.</summary>
public sealed record WindowPacing(
    double UsedPct,
    double RemainingPct,
    DateTimeOffset ResetsAt,
    double WindowSeconds,
    double RemainingSec,
    double ElapsedSec,
    double ElapsedPct,
    double TargetRemainingPct,
    double PaceDeltaPct,
    double? PaceRatio,
    PaceUnit Unit,
    string UnitLabel,
    double WindowUnits,
    double ElapsedUnits,
    double RemainingUnits,
    double TargetRatePerUnit,
    double? ActualRatePerUnit,
    double SafeBudgetPerUnit,
    double? ProjectedTotalPct,
    DateTimeOffset? ExhaustsAt,
    double EarlyBySec,
    double? UnusedAtResetPct,
    PaceStatus Status,
    string SafeBudgetText,
    string TargetRateText,
    string ProjectionText,
    string TooltipText)
{
    public double TargetUsedPct => ElapsedPct;
    public string StatusLabel => QuotaPacing.Label(Status);
    public string StatusBadge => QuotaPacing.Badge(Status);
    /// <summary>CSS tone: crit, warn, under, ok or muted.</summary>
    public string StatusTone => QuotaPacing.ToneName(Status);
}

/// <summary>
/// Pacing math ported from the Quota Overview: compares used percent against elapsed time in the window,
/// derives the safe per-hour or per-day budget, and projects when the allowance runs out.
/// </summary>
public static class QuotaPacing
{
    public const double EarlyElapsedPct = 5;
    public const double EarlyUsedPct = 15;
    public const double DeltaThreshold = 10;
    public const double UnderMinRemaining = 15;
    public const double EarlyExhaustFraction = 0.10;

    public static readonly TimeSpan SessionPeriod = TimeSpan.FromHours(5);
    public static readonly TimeSpan WeeklyPeriod = TimeSpan.FromDays(7);

    private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

    /// <summary>Remaining percent: above 40 is ok, 15 to 40 is low, below 15 is critical.</summary>
    public static QuotaTone Tone(double? remainingPercent) => remainingPercent switch
    {
        null => QuotaTone.Muted,
        { } v when !double.IsFinite(v) => QuotaTone.Muted,
        > 40 => QuotaTone.Ok,
        >= 15 => QuotaTone.Warn,
        _ => QuotaTone.Crit
    };

    public static string ToneName(QuotaTone tone) => tone switch
    {
        QuotaTone.Ok => "ok",
        QuotaTone.Warn => "warn",
        QuotaTone.Crit => "crit",
        _ => "muted"
    };

    public static string Label(PaceStatus status) => status switch
    {
        PaceStatus.Exhausted => "Limit hit",
        PaceStatus.Over => "Use less",
        PaceStatus.Under => "Use more",
        PaceStatus.Early => "Just reset",
        _ => "On pace"
    };

    public static string Badge(PaceStatus status) => Label(status).ToUpperInvariant();

    public static string ToneName(PaceStatus status) => status switch
    {
        PaceStatus.Exhausted => "crit",
        PaceStatus.Over => "warn",
        PaceStatus.Under => "under",
        PaceStatus.Early => "muted",
        _ => "ok"
    };

    public static string StatusClass(PaceStatus status) => status switch
    {
        PaceStatus.Exhausted => "exhausted",
        PaceStatus.Over => "over",
        PaceStatus.Under => "under",
        PaceStatus.Early => "early",
        _ => "on-pace"
    };

    public static double Clamp(double value) => Math.Min(100, Math.Max(0, value));

    /// <summary>JavaScript <c>Math.round</c>: halves round up.</summary>
    public static double Round(double value) => Math.Floor(value + 0.5);

    public static string RoundText(double value) => Round(value).ToString("0", Inv);

    public static WindowPacing? Compute(WorkspaceRateWindow window, DateTimeOffset now) =>
        window.ResetsAt is { } reset && window.Period is { } period
            ? Compute(window.UsedPercent, reset, period, now)
            : null;

    public static WindowPacing? Compute(double usedPercent, DateTimeOffset resetsAt, TimeSpan period, DateTimeOffset now)
    {
        var windowSeconds = period.TotalSeconds;
        if (!(windowSeconds > 0) || !double.IsFinite(usedPercent)) return null;

        var usedPct = Clamp(usedPercent);
        var remainingPct = Clamp(100 - usedPct);
        var remainingSec = Math.Max(0, (resetsAt - now).TotalSeconds);
        var elapsedSec = Math.Min(windowSeconds, Math.Max(0, windowSeconds - remainingSec));
        var elapsedPct = elapsedSec / windowSeconds * 100;
        var targetRemainingPct = Clamp(100 - elapsedPct);
        var paceDeltaPct = usedPct - elapsedPct;
        double? paceRatio = elapsedPct >= EarlyElapsedPct ? usedPct / elapsedPct : null;

        var unit = windowSeconds >= 86400 ? PaceUnit.Day : PaceUnit.Hour;
        var unitSeconds = unit == PaceUnit.Day ? 86400d : 3600d;
        var unitLabel = unit == PaceUnit.Day ? "/d" : "/h";

        var windowUnits = windowSeconds / unitSeconds;
        var elapsedUnits = elapsedSec / unitSeconds;
        var remainingUnits = remainingSec / unitSeconds;

        var targetRate = 100 / windowUnits;
        double? actualRate = elapsedUnits > 0 && elapsedPct >= EarlyElapsedPct ? usedPct / elapsedUnits : null;
        var safeBudget = remainingUnits > 0 ? remainingPct / remainingUnits : 0;

        double? projectedTotal = null;
        DateTimeOffset? exhaustsAt = null;
        double earlyBySec = 0;
        double? unusedAtReset = null;

        if (remainingPct <= 0)
        {
            projectedTotal = actualRate is { } rate ? rate * windowUnits : 100;
            earlyBySec = remainingSec;
            unusedAtReset = 0;
        }
        else if (actualRate is { } rate)
        {
            projectedTotal = rate * windowUnits;
            if (rate > 0 && projectedTotal > 100)
            {
                exhaustsAt = now + TimeSpan.FromSeconds(remainingPct / rate * unitSeconds);
                earlyBySec = Math.Max(0, (resetsAt - exhaustsAt.Value).TotalSeconds);
                unusedAtReset = 0;
            }
            else
            {
                unusedAtReset = Math.Max(0, Round(100 - projectedTotal.Value));
            }
        }

        var status = PaceStatus.OnPace;
        if (remainingPct <= 0)
            status = PaceStatus.Exhausted;
        else if (elapsedPct < EarlyElapsedPct && usedPct < EarlyUsedPct)
            status = PaceStatus.Early;
        else if (paceDeltaPct >= DeltaThreshold ||
                 (exhaustsAt is not null && earlyBySec > windowSeconds * EarlyExhaustFraction))
            status = PaceStatus.Over;
        else if (paceDeltaPct <= -DeltaThreshold && remainingPct >= UnderMinRemaining)
            status = PaceStatus.Under;

        string safeBudgetText;
        if (remainingPct <= 0) safeBudgetText = "0%" + unitLabel + " left";
        else if (remainingSec <= 0) safeBudgetText = "Resets now";
        else if (remainingUnits < 1)
            safeBudgetText = RoundText(remainingPct) + "% for last " + DurationBrief(remainingSec, unit);
        else safeBudgetText = RateCompact(safeBudget, unitLabel) + " left";

        var targetRateText = RateCompact(targetRate, unitLabel) + " target";

        var projectionText = "";
        if (status == PaceStatus.Exhausted)
            projectionText = remainingSec > 0 ? "Resets " + Countdown(resetsAt, now) : "Resetting now";
        else if (status == PaceStatus.Early)
            projectionText = "Early window";
        else if (status == PaceStatus.Over && exhaustsAt is not null && earlyBySec >= 60)
            projectionText = "Hits 100% " + DurationBrief(earlyBySec, unit) + " early";
        else if (status == PaceStatus.Over)
            projectionText = "+" + RoundText(paceDeltaPct) + "% ahead of pace";
        else if (status == PaceStatus.OnPace && (exhaustsAt is not null || unusedAtReset is < 5))
            projectionText = "On track for reset";
        else if (unusedAtReset is { } unused)
            projectionText = "~" + unused.ToString("0", Inv) + "% unused at reset";

        var roundedDelta = Round(paceDeltaPct);
        var signedDelta = (roundedDelta > 0 ? "+" : "") + roundedDelta.ToString("0", Inv) + "%";
        var tooltip =
            "Target now " + RoundText(elapsedPct) + "% used (" + RoundText(targetRemainingPct) + "% left)" +
            " · Actual " + RoundText(usedPct) + "% used (" + RoundText(remainingPct) + "% left)" +
            " · " + signedDelta + " (" + Label(status) + ")\n" +
            "Safe budget: " + (remainingUnits >= 1 ? RateExact(safeBudget, unitLabel) + " left" : safeBudgetText) +
            " vs " + RateExact(targetRate, unitLabel) + " target" +
            (projectionText.Length > 0 ? " · " + projectionText : "");

        return new(usedPct, remainingPct, resetsAt, windowSeconds, remainingSec, elapsedSec, elapsedPct,
            targetRemainingPct, paceDeltaPct, paceRatio, unit, unitLabel, windowUnits, elapsedUnits, remainingUnits,
            targetRate, actualRate, safeBudget, projectedTotal, exhaustsAt, earlyBySec, unusedAtReset, status,
            safeBudgetText, targetRateText, projectionText, tooltip);
    }

    /// <summary>"12%/d", "3.5%/h": one decimal below 10, whole numbers above.</summary>
    public static string RateCompact(double rate, string unitLabel)
    {
        if (!double.IsFinite(rate)) return "--";
        var abs = Math.Abs(rate);
        var num = abs >= 10 || abs == 0 ? RoundText(rate) : Fixed1(rate);
        return num + "%" + unitLabel;
    }

    /// <summary>One decimal below 100.</summary>
    public static string RateExact(double rate, string unitLabel)
    {
        if (!double.IsFinite(rate)) return "--";
        var num = Math.Abs(rate) >= 100 ? RoundText(rate) : Fixed1(rate);
        return num + "%" + unitLabel;
    }

    public static string DurationBrief(double seconds, PaceUnit unit)
    {
        if (!double.IsFinite(seconds) || seconds <= 0) return "0m";
        if (unit == PaceUnit.Day)
        {
            if (seconds >= 86400) return Fixed1(seconds / 86400) + "d";
            if (seconds >= 3600) return Math.Max(1, Round(seconds / 3600)).ToString("0", Inv) + "h";
            return Math.Max(1, Round(seconds / 60)).ToString("0", Inv) + "m";
        }
        if (seconds >= 3600) return Fixed1(seconds / 3600) + "h";
        return Math.Max(1, Round(seconds / 60)).ToString("0", Inv) + "m";
    }

    /// <summary>"in 2d 4h", "in 3h 12m", "in 5m" or "now".</summary>
    public static string Countdown(DateTimeOffset target, DateTimeOffset now)
    {
        var diff = (target - now).TotalMilliseconds;
        if (diff <= 0) return "now";
        var totalMins = (long)Math.Max(1, Math.Ceiling(diff / 60000));
        var days = totalMins / 1440;
        var hours = totalMins % 1440 / 60;
        var mins = totalMins % 60;
        if (days > 0) return hours > 0 ? $"in {days}d {hours}h" : $"in {days}d";
        if (hours > 0) return mins > 0 ? $"in {hours}h {mins}m" : $"in {hours}h";
        return $"in {mins}m";
    }

    private static string Fixed1(double value)
    {
        var text = value.ToString("0.0", Inv);
        return text.EndsWith(".0", StringComparison.Ordinal) ? text[..^2] : text;
    }
}
