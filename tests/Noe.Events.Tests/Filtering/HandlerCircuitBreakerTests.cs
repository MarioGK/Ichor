using Microsoft.Extensions.Time.Testing;
using Noe.Events.Breakers;

namespace Noe.Events.Tests.Filtering;

public sealed class HandlerCircuitBreakerTests
{
    private static readonly DateTimeOffset StartTime = new(2026, 12, 18, 8, 0, 0, TimeSpan.Zero);

    [Fact]
    public void HourlyCap_Default60_Allows60AndSkips61stWithExplicitReasonUntilWindowRolls()
    {
        var time = new FakeTimeProvider(StartTime);
        var skippedEvents = new List<SkippedRunRecord>();
        var breaker = new HandlerCircuitBreaker(timeProvider: time, onSkipped: skippedEvents.Add);

        for (var i = 0; i < 60; i++)
        {
            var allowed = breaker.TryAcquireRun("pr-flow", eventId: $"evt-{i}");
            Assert.True(allowed.Allowed);
            Assert.Equal(SkipReason.None, allowed.SkipReason);
            Assert.Equal(i + 1, allowed.RunsInLastHour);
        }

        // 61st run within the same hour must be explicitly skipped.
        var skipped = breaker.TryAcquireRun("pr-flow", eventId: "evt-60");
        Assert.False(skipped.Allowed);
        Assert.Equal(SkipReason.HourlyCapExceeded, skipped.SkipReason);
        Assert.Equal(StartTime + TimeSpan.FromHours(1), skipped.RetryAfter);

        var recorded = Assert.Single(skippedEvents);
        Assert.Equal(SkipReason.HourlyCapExceeded, recorded.Reason);
        Assert.Equal("evt-60", recorded.EventId);
        Assert.Single(breaker.GetSkippedRuns("pr-flow"));

        // Advancing 59 minutes is still within the rolling hour.
        time.Advance(TimeSpan.FromMinutes(59));
        Assert.Equal(SkipReason.HourlyCapExceeded, breaker.TryAcquireRun("pr-flow").SkipReason);

        // Advancing 1 more minute rolls the hour window and admits runs again.
        time.Advance(TimeSpan.FromMinutes(1));
        var recovered = breaker.TryAcquireRun("pr-flow", eventId: "evt-recovered");
        Assert.True(recovered.Allowed);
        Assert.Equal(1, recovered.RunsInLastHour);
        Assert.Equal(61, recovered.RunsInLastDay);
    }

    [Fact]
    public void DailyCap_Default500_Skips501stWithDailyCapExceededAndRecoversAfter24Hours()
    {
        var time = new FakeTimeProvider(StartTime);
        var breaker = new HandlerCircuitBreaker(timeProvider: time);

        // Execute 8 full hours of 60 runs = 480 runs.
        for (var hour = 0; hour < 8; hour++)
        {
            for (var run = 0; run < 60; run++)
            {
                Assert.True(breaker.TryAcquireRun("daily-handler").Allowed);
            }

            time.Advance(TimeSpan.FromHours(1));
        }

        // In hour 9, execute 20 more runs -> total 500 in last 24h (only 20 in current hour).
        for (var run = 0; run < 20; run++)
        {
            Assert.True(breaker.TryAcquireRun("daily-handler").Allowed);
        }

        // 501st run must hit DailyCapExceeded (not HourlyCapExceeded).
        var capped = breaker.TryAcquireRun("daily-handler", eventId: "evt-501");
        Assert.False(capped.Allowed);
        Assert.Equal(SkipReason.DailyCapExceeded, capped.SkipReason);
        Assert.Equal(20, capped.RunsInLastHour);
        Assert.Equal(500, capped.RunsInLastDay);
        Assert.Equal(StartTime + TimeSpan.FromDays(1), capped.RetryAfter);

        // Advance past 24 hours from StartTime (16 more hours from hour 8 -> t+24h).
        time.Advance(TimeSpan.FromHours(16));
        var nextDay = breaker.TryAcquireRun("daily-handler");
        Assert.True(nextDay.Allowed);
        Assert.Equal(441, nextDay.RunsInLastDay);
    }

    [Fact]
    public void ConsecutiveFailures_AutoDisablesAt10AndResetsStreakOnAnySuccess()
    {
        var time = new FakeTimeProvider(StartTime);
        var breaker = new HandlerCircuitBreaker(timeProvider: time);

        // 9 failures keep handler active.
        for (var i = 1; i <= 9; i++)
        {
            var outcome = breaker.RecordFailure("flaky-handler", $"boom-{i}");
            Assert.False(outcome.AutoDisabled);
            Assert.False(outcome.JustAutoDisabled);
            Assert.Equal(i, outcome.ConsecutiveFailures);
        }

        Assert.True(breaker.TryAcquireRun("flaky-handler").Allowed);

        // Any success resets streak back to 0.
        breaker.RecordSuccess("flaky-handler");
        Assert.Equal(0, breaker.GetState("flaky-handler").ConsecutiveFailures);

        // 9 more failures still do NOT auto-disable.
        for (var i = 1; i <= 9; i++)
        {
            var outcome = breaker.RecordFailure("flaky-handler", $"err-{i}");
            Assert.False(outcome.AutoDisabled);
        }

        // 10th consecutive failure triggers auto-disable and raises NeedsYou.
        var tenth = breaker.RecordFailure("flaky-handler", "err-10");
        Assert.True(tenth.AutoDisabled);
        Assert.True(tenth.JustAutoDisabled);
        Assert.True(tenth.RaisesNeedsYou);
        Assert.Equal(10, tenth.ConsecutiveFailures);

        // Subsequent attempts return AutoDisabled explicitly and never silently drop.
        var blocked = breaker.TryAcquireRun("flaky-handler", eventId: "evt-blocked");
        Assert.False(blocked.Allowed);
        Assert.Equal(SkipReason.AutoDisabled, blocked.SkipReason);
        Assert.True(blocked.RaisesNeedsYou);
        Assert.Single(breaker.GetSkippedRuns("flaky-handler"));

        // Explicit ReEnable restores execution.
        breaker.ReEnable("flaky-handler");
        var afterReEnable = breaker.TryAcquireRun("flaky-handler");
        Assert.True(afterReEnable.Allowed);
        Assert.False(breaker.GetState("flaky-handler").IsAutoDisabled);
    }

    [Fact]
    public void UnifiedAcquireWithSuppressor_RecordsSelfFeedbackAndCausationDepthSkipsVisibly()
    {
        var time = new FakeTimeProvider(StartTime);
        var suppressor = new SelfFeedbackSuppressor(timeProvider: time);
        var breaker = new HandlerCircuitBreaker(timeProvider: time);

        suppressor.RecordOriginatedEffect("eff-loop-1", causationDepth: 1);

        var selfFeedbackDecision = breaker.TryAcquireRun(
            "comment-handler",
            suppressor,
            new FeedbackCheckRequest(BodyText: "Done! <!-- noe:effect:eff-loop-1 -->"),
            eventId: "evt-echo");

        Assert.False(selfFeedbackDecision.Allowed);
        Assert.Equal(SkipReason.SelfFeedback, selfFeedbackDecision.SkipReason);

        var depthDecision = breaker.TryAcquireRun(
            "comment-handler",
            suppressor,
            new FeedbackCheckRequest(IncomingCausationDepth: 9),
            eventId: "evt-deep");

        Assert.False(depthDecision.Allowed);
        Assert.Equal(SkipReason.CausationDepthExceeded, depthDecision.SkipReason);

        var skipped = breaker.GetSkippedRuns("comment-handler");
        Assert.Equal(2, skipped.Count);
        Assert.Equal(SkipReason.SelfFeedback, skipped[0].Reason);
        Assert.Equal(SkipReason.CausationDepthExceeded, skipped[1].Reason);

        // Skipped runs must NOT consume rate budget.
        var state = breaker.GetState("comment-handler");
        Assert.Equal(0, state.RunsInLastHour);
        Assert.Equal(2, state.TotalSkippedRuns);
    }

    [Fact]
    public void HandlersAreIsolated_AndPerHandlerOverridesApplyIndependently()
    {
        var time = new FakeTimeProvider(StartTime);
        var breaker = new HandlerCircuitBreaker(timeProvider: time);

        breaker.ConfigureHandler("strict", new HandlerCircuitBreakerOptions
        {
            MaxRunsPerHour = 2,
            MaxRunsPerDay = 5,
            ConsecutiveFailureThreshold = 2,
        });

        Assert.True(breaker.TryAcquireRun("strict").Allowed);
        Assert.True(breaker.TryAcquireRun("strict").Allowed);
        Assert.Equal(SkipReason.HourlyCapExceeded, breaker.TryAcquireRun("strict").SkipReason);

        // Another handler is completely unaffected.
        Assert.True(breaker.TryAcquireRun("other").Allowed);
    }
}
