using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Projections;

/// <summary>
/// Expected values come from the Quota Overview's quota-core.js run in Node with the same inputs,
/// so the C# port matches the original pacing, advice and schedule math.
/// </summary>
public sealed class QuotaPacingTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 20, 12, 0, 0, TimeSpan.Zero); // a Sunday

    public static IEnumerable<object?[]> Cases =>
    [
        Row(71, 5, 2, "over", "15%/h left", "20%/h target", "Hits 100% 46m early",
          "Target now 60% used (40% left) · Actual 71% used (29% left) · +11% (Use less)\nSafe budget: 14.5%/h left vs 20%/h target · Hits 100% 46m early", 4411.27, 2789, 0),
        Row(38, 168, 84, "under", "18%/d left", "14%/d target", "~24% unused at reset",
          "Target now 50% used (50% left) · Actual 38% used (62% left) · -12% (Use more)\nSafe budget: 17.7%/d left vs 14.3%/d target · ~24% unused at reset", null, 0, 24),
        Row(64, 168, 84, "over", "10%/d left", "14%/d target", "Hits 100% 1.5d early",
          "Target now 50% used (50% left) · Actual 64% used (36% left) · +14% (Use less)\nSafe budget: 10.3%/d left vs 14.3%/d target · Hits 100% 1.5d early", 170100, 132300, 0),
        Row(100, 5, 1, "exhausted", "0%/h left", "20%/h target", "Resets in 1h",
          "Target now 80% used (20% left) · Actual 100% used (0% left) · +20% (Limit hit)\nSafe budget: 0%/h left vs 20%/h target · Resets in 1h", null, 3600, 0),
        Row(3, 168, 167, "early", "14%/d left", "14%/d target", "Early window",
          "Target now 1% used (99% left) · Actual 3% used (97% left) · +2% (Just reset)\nSafe budget: 13.9%/d left vs 14.3%/d target · Early window", null, 0, null),
        Row(20, 5, 4, "on-pace", "20%/h left", "20%/h target", "On track for reset",
          "Target now 20% used (80% left) · Actual 20% used (80% left) · 0% (On pace)\nSafe budget: 20%/h left vs 20%/h target · On track for reset", null, 0, 0),
        Row(90, 168, 0.5, "on-pace", "10% for last 30m", "14%/d target", "~10% unused at reset",
          "Target now 100% used (0% left) · Actual 90% used (10% left) · -10% (On pace)\nSafe budget: 10% for last 30m vs 14.3%/d target · ~10% unused at reset", null, 0, 10),
        Row(55, 168, 48, "under", "23%/d left", "14%/d target", "~23% unused at reset",
          "Target now 71% used (29% left) · Actual 55% used (45% left) · -16% (Use more)\nSafe budget: 22.5%/d left vs 14.3%/d target · ~23% unused at reset", null, 0, 23),
        Row(52, 168, 84, "on-pace", "14%/d left", "14%/d target", "On track for reset",
          "Target now 50% used (50% left) · Actual 52% used (48% left) · +2% (On pace)\nSafe budget: 13.7%/d left vs 14.3%/d target · On track for reset", 279138.46, 23262, 0),
        Row(40, 5, 4.9, "over", "12%/h left", "20%/h target", "+38% ahead of pace",
          "Target now 2% used (98% left) · Actual 40% used (60% left) · +38% (Use less)\nSafe budget: 12.2%/h left vs 20%/h target · +38% ahead of pace", null, 0, null),
        Row(99.5, 168, 100, "over", "0.1%/d left", "14%/d target", "Hits 100% 4.2d early",
          "Target now 40% used (60% left) · Actual 100% used (1% left) · +59% (Use less)\nSafe budget: 0.1%/d left vs 14.3%/d target · Hits 100% 4.2d early", 1230.15, 358770, 0),
        Row(12, 168, 24, "under", "88%/d left", "14%/d target", "~86% unused at reset",
          "Target now 86% used (14% left) · Actual 12% used (88% left) · -74% (Use more)\nSafe budget: 88%/d left vs 14.3%/d target · ~86% unused at reset", null, 0, 86),
    ];

    private static object?[] Row(double used, double periodHours, double resetHours, string status, string safeBudget,
        string targetRate, string projection, string tooltip, double? exhaustsInSec, double earlyBySec, double? unusedAtReset) =>
        [used, periodHours, resetHours, status, safeBudget, targetRate, projection, tooltip, exhaustsInSec, earlyBySec, unusedAtReset];

    [Theory]
    [MemberData(nameof(Cases))]
    public void PacingMatchesQuotaOverview(double used, double periodHours, double resetHours, string status,
        string safeBudget, string targetRate, string projection, string tooltip, double? exhaustsInSec,
        double earlyBySec, double? unusedAtReset)
    {
        var pacing = QuotaPacing.Compute(used, Now.AddHours(resetHours), TimeSpan.FromHours(periodHours), Now);

        Assert.NotNull(pacing);
        Assert.Equal(status, QuotaPacing.StatusClass(pacing.Status));
        Assert.Equal(safeBudget, pacing.SafeBudgetText);
        Assert.Equal(targetRate, pacing.TargetRateText);
        Assert.Equal(projection, pacing.ProjectionText);
        Assert.Equal(tooltip, pacing.TooltipText);
        if (exhaustsInSec is { } seconds)
            Assert.Equal(seconds, (pacing.ExhaustsAt!.Value - Now).TotalSeconds, 0.5);
        else
            Assert.Null(pacing.ExhaustsAt);
        Assert.Equal(earlyBySec, QuotaPacing.Round(pacing.EarlyBySec));
        Assert.Equal(unusedAtReset, pacing.UnusedAtResetPct);
    }

    [Fact]
    public void PacingNeedsAPeriodAndReset()
    {
        Assert.Null(QuotaPacing.Compute(new WorkspaceRateWindow("claude", "Extra usage", "Overage", 40, null, Now), Now));
        Assert.Null(QuotaPacing.Compute(new WorkspaceRateWindow("claude", "All models", "7-day", 40, Now.AddDays(1), Now), Now));
        Assert.Null(QuotaPacing.Compute(40, Now.AddDays(1), TimeSpan.Zero, Now));
    }

    [Fact]
    public void FormattersMatchQuotaOverview()
    {
        Assert.Equal("in 1d 1h", QuotaPacing.Countdown(Now.AddMilliseconds(90061000), Now));
        Assert.Equal("in 1h", QuotaPacing.Countdown(Now.AddHours(1), Now));
        Assert.Equal("in 1m", QuotaPacing.Countdown(Now.AddSeconds(30), Now));
        Assert.Equal("now", QuotaPacing.Countdown(Now.AddMilliseconds(-1), Now));
        Assert.Equal("in 2d", QuotaPacing.Countdown(Now.AddDays(2), Now));
        Assert.Equal("1.5h", QuotaPacing.DurationBrief(5400, PaceUnit.Hour));
        Assert.Equal("1d", QuotaPacing.DurationBrief(90000, PaceUnit.Day));
        Assert.Equal("2h", QuotaPacing.DurationBrief(7300, PaceUnit.Day));
        Assert.Equal("1m", QuotaPacing.DurationBrief(59, PaceUnit.Hour));
        Assert.Equal("10%/h", QuotaPacing.RateCompact(9.96, "/h"));
        Assert.Equal("14%/d", QuotaPacing.RateCompact(14.2857, "/d"));
        Assert.Equal("14.3%/d", QuotaPacing.RateExact(14.2857, "/d"));
        Assert.Equal("0%/d", QuotaPacing.RateCompact(0, "/d"));
    }

    [Theory]
    [InlineData(41, QuotaTone.Ok)]
    [InlineData(40, QuotaTone.Warn)]
    [InlineData(15, QuotaTone.Warn)]
    [InlineData(14.9, QuotaTone.Crit)]
    [InlineData(double.NaN, QuotaTone.Muted)]
    public void ToneUsesQuotaOverviewThresholds(double remaining, QuotaTone tone) =>
        Assert.Equal(tone, QuotaPacing.Tone(remaining));

    private static IReadOnlyList<QuotaAccount> SampleAccounts() => QuotaAdvice.Accounts(
    [
        new("codex", "codex", "7 d", 55, Now.AddHours(48), Now, QuotaPacing.WeeklyPeriod),
        new("claude", "Opus", "7-day", 64, Now.AddHours(84), Now, QuotaPacing.WeeklyPeriod),
        new("claude", "All models", "5-hour", 71, Now.AddHours(2), Now, QuotaPacing.SessionPeriod),
        new("claude", "All models", "7-day", 38, Now.AddHours(84), Now, QuotaPacing.WeeklyPeriod),
        new("codex", "codex", "5 h", 20, Now.AddHours(4), Now, QuotaPacing.SessionPeriod),
    ]);

    [Fact]
    public void AccountsGroupPoolsInProviderOrderWithMainPoolFirst()
    {
        var accounts = SampleAccounts();

        Assert.Equal(["claude::All models", "claude::Opus", "codex::codex"], accounts.Select(a => a.Key));
        Assert.Equal("All models", accounts[2].PoolLabel);
        Assert.Equal("5-hour", accounts[0].FiveHour?.Window);
        Assert.Equal("7-day", accounts[0].Weekly?.Window);
        Assert.Null(accounts[1].FiveHour);
    }

    [Fact]
    public void WeeklyAdviceShiftsFromOverPacedPoolToSameProviderFirst()
    {
        var advice = QuotaAdvice.Build(SampleAccounts(), QuotaPaceMode.Weekly, Now);

        Assert.Equal(["claude::All models", "codex::codex"], advice.UseMore.Select(i => i.Key));
        Assert.Equal(["claude::Opus"], advice.UseLess.Select(i => i.Key));
        var shift = Assert.Single(advice.Shifts);
        Assert.Equal(("claude::Opus", "claude::All models"), (shift.From.Key, shift.To.Key));
        Assert.Equal("+7.4%/d headroom", shift.DeltaText);
        Assert.Equal("Hits 100% 1.5d early", shift.FromCue);
        Assert.Equal("~24% unused at reset", shift.ToCue);
        Assert.True(shift.SameProvider);
    }

    [Fact]
    public void SessionAdviceUsesFiveHourWindows()
    {
        var advice = QuotaAdvice.Build(SampleAccounts(), QuotaPaceMode.Session, Now);

        Assert.Empty(advice.UseMore);
        Assert.Equal(["claude::All models"], advice.UseLess.Select(i => i.Key));
        Assert.Equal(["codex::codex"], advice.OnPace.Select(i => i.Key));
        Assert.Empty(advice.Shifts);
    }

    [Fact]
    public void UseNextAndHealthSummarizePools()
    {
        var accounts = SampleAccounts();
        var picks = QuotaAdvice.UseNext(accounts, QuotaPaceMode.Weekly, Now);
        var health = QuotaAdvice.Health(accounts);

        Assert.Equal("claude::All models", picks["claude"].Account.Key);
        Assert.Equal(62, picks["claude"].Remaining);
        Assert.Equal("codex::codex", picks["codex"].Account.Key);
        Assert.Equal(new QuotaHealth(3, 1, 2, 0), health);
    }

    [Fact]
    public void WeeklyScheduleStartsOnSundayAndMarksProjectedRunOut()
    {
        var span = QuotaSchedule.Span(QuotaPaceMode.Weekly, 0, Now);
        Assert.Equal(new DateTimeOffset(2026, 12, 20, 0, 0, 0, TimeSpan.Zero), span.Start);
        Assert.Equal(new DateTimeOffset(2027, 1, 3, 0, 0, 0, TimeSpan.Zero), span.End);
        Assert.Equal(14, QuotaSchedule.Columns(QuotaPaceMode.Weekly, span, Now).Count);

        var lanes = QuotaSchedule.Lanes(SampleAccounts(), QuotaPaceMode.Weekly);
        Assert.Equal(3, lanes.Count);

        var opus = lanes.Single(l => l.Id == "claude::Opus");
        var marker = QuotaSchedule.Exhaustion(opus, span, Now);
        Assert.NotNull(marker);
        Assert.Equal(17.633928571428573, marker.LeftPercent, 6);
        Assert.Equal("1.5d", marker.EarlyLabel);

        var bars = QuotaSchedule.Bars(lanes.Single(l => l.Id == "claude::All models"), span, Now, QuotaPaceMode.Weekly);
        (double Left, double Width, QuotaBarState State, double? Remaining, double? Fill)[] expected =
        [
            (0, 28.57142857142857, QuotaBarState.Live, 62, 0),
            (28.57142857142857, 50, QuotaBarState.Next, null, null),
            (78.57142857142857, 21.42857142857143, QuotaBarState.Next, null, null)
        ];
        Assert.Equal(expected.Length, bars.Count);
        foreach (var (bar, want) in bars.Zip(expected))
        {
            Assert.Equal(want.Left, bar.LeftPercent, 6);
            Assert.Equal(want.Width, bar.WidthPercent, 6);
            Assert.Equal(want.State, bar.State);
            Assert.Equal(want.Remaining, bar.Remaining);
            Assert.Equal(want.Fill, bar.UsedFillPercent);
        }
    }

    [Fact]
    public void SessionScheduleShowsFiveHourWindowsAcrossThreeDays()
    {
        var span = QuotaSchedule.Span(QuotaPaceMode.Session, 0, Now);
        Assert.Equal(12, QuotaSchedule.Columns(QuotaPaceMode.Session, span, Now).Count);

        var lanes = QuotaSchedule.Lanes(SampleAccounts(), QuotaPaceMode.Session);
        Assert.Equal(["claude::All models", "codex::codex"], lanes.Select(l => l.Id));

        var bars = QuotaSchedule.Bars(lanes[0], span, Now, QuotaPaceMode.Session);
        Assert.Equal(15, bars.Count);
        var live = bars[2];
        Assert.Equal(QuotaBarState.Live, live.State);
        Assert.Equal(12.5, live.LeftPercent, 6);
        Assert.Equal(29, live.Remaining);
        Assert.Equal(71, live.UsedFillPercent!.Value, 6);
    }
}
