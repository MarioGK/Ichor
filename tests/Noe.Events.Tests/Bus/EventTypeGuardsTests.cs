using Noe.Contracts.Events;
using Noe.Events.Bus;

namespace Noe.Events.Tests.Bus;

/// <summary>The zero-user-cron invariant on <c>custom.*</c> event types (RPTY-M4).</summary>
public sealed class EventTypeGuardsTests
{
    [Theory]
    [InlineData("custom.foo.cron.bar")]
    [InlineData("custom.daily.timer")]
    [InlineData("custom.CRON")]
    [InlineData("custom.a.Schedule")]
    [InlineData("custom.x.scheduled.y")]
    [InlineData("custom.routine")]
    [InlineData("custom.weekly.recurring")]
    [InlineData("Custom.Nightly.Timer")]
    [InlineData("  custom.release.cron  ")]
    public void RecurringSegmentAnywhereAfterCustom_IsRejected(string eventType)
    {
        Assert.True(EventTypeGuards.IsRecurringCustomEventType(eventType));
        var ex = Assert.Throws<RecurringScheduleForbiddenException>(() => EventTypeGuards.ValidateEventTypeNotCron(eventType));
        Assert.Contains("zero-user-cron", ex.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("custom.release.candidate")]
    [InlineData("custom.cronjob.done")]
    [InlineData("custom.timers")]
    [InlineData("custom.reschedule")]
    [InlineData("custom.routines.updated")]
    [InlineData("custom.*")]
    [InlineData("pr.created")]
    [InlineData("checks.completed")]
    [InlineData("proof_of_work.verified")]
    public void OrdinaryEventTypes_StayValid(string eventType)
    {
        Assert.False(EventTypeGuards.IsRecurringCustomEventType(eventType));
        EventTypeGuards.ValidateEventTypeNotCron(eventType);
    }

    [Theory]
    [InlineData("cron")]
    [InlineData("schedule.daily")]
    [InlineData("timer.tick")]
    [InlineData("@daily")]
    [InlineData("*/5 * * * *")]
    public void InfrastructureRules_AreUnchanged(string eventType)
    {
        Assert.False(EventTypeGuards.IsRecurringCustomEventType(eventType));
        Assert.Throws<RecurringScheduleForbiddenException>(() => EventTypeGuards.ValidateEventTypeNotCron(eventType));
    }

    [Theory]
    [InlineData(EventEmitterKind.Handler)]
    [InlineData(EventEmitterKind.User)]
    [InlineData(EventEmitterKind.TrustedRuntime)]
    public void EmitterScope_RejectsARecurringCustomType_ForEveryEmitter(EventEmitterKind emitter)
    {
        Assert.Throws<RecurringScheduleForbiddenException>(() => EventTypeGuards.ValidateEmitterScope("custom.daily.timer", emitter));
        Assert.Throws<RecurringScheduleForbiddenException>(() => EventTypeGuards.ValidateEmitterScope("custom.foo.cron.bar", emitter));
        EventTypeGuards.ValidateEmitterScope("custom.release.candidate", emitter);
    }

    [Fact]
    public void SubscriptionsAndWaits_RejectARecurringCustomType()
    {
        var wait = new WaitForSpec("wait-1", "custom.nightly.schedule", [], TimeSpan.FromMinutes(5), default);
        Assert.Throws<RecurringScheduleForbiddenException>(() => EventTypeGuards.ValidateWaitForNotCron(wait));
        EventTypeGuards.ValidateWaitForNotCron(wait with { EventType = "custom.nightly.build" });
    }
}
