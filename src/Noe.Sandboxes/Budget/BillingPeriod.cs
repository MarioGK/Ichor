using System.Globalization;

namespace Noe.Sandboxes.Budget;

/// <summary>
/// UTC calendar billing month window <c>[StartUtc, EndUtc)</c> used for budget accrual,
/// pro-rated compute/disk/snapshot calculations, and monthly rollover reconciliation.
/// </summary>
public readonly record struct BillingPeriod(DateTimeOffset StartUtc, DateTimeOffset EndUtc)
{
    public string PeriodKey =>
        string.Create(CultureInfo.InvariantCulture, $"{StartUtc.Year:D4}-{StartUtc.Month:D2}");

    public TimeSpan Duration => EndUtc - StartUtc;

    /// <summary>
    /// Exact number of hours in this calendar month (672, 696, 720, or 744) computed using
    /// integer ticks to avoid binary floating-point conversion.
    /// </summary>
    public decimal TotalHours => (decimal)Duration.Ticks / TimeSpan.TicksPerHour;

    public bool Contains(DateTimeOffset timestampUtc)
    {
        var utc = timestampUtc.ToUniversalTime();
        return utc >= StartUtc && utc < EndUtc;
    }

    public BillingPeriod Next() => FromTimestamp(EndUtc);

    public static BillingPeriod FromTimestamp(DateTimeOffset timestampUtc)
    {
        var utc = timestampUtc.ToUniversalTime();
        var start = new DateTimeOffset(utc.Year, utc.Month, 1, 0, 0, 0, TimeSpan.Zero);
        var end = start.AddMonths(1);
        return new BillingPeriod(start, end);
    }

    public static BillingPeriod FromYearMonth(int year, int month)
    {
        var start = new DateTimeOffset(year, month, 1, 0, 0, 0, TimeSpan.Zero);
        return new BillingPeriod(start, start.AddMonths(1));
    }

    /// <summary>
    /// Computes the exact decimal fraction <c>elapsed / periodDuration</c> using ticks (no binary float).
    /// </summary>
    public decimal FractionOfMonth(TimeSpan elapsed)
    {
        if (elapsed < TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(elapsed), "Elapsed duration cannot be negative.");
        if (elapsed == TimeSpan.Zero)
            return 0m;

        long periodTicks = Duration.Ticks;
        if (periodTicks <= 0)
            throw new InvalidOperationException("Billing period duration must be positive.");

        return (decimal)elapsed.Ticks / periodTicks;
    }
}
