using Microsoft.Extensions.Time.Testing;
using Noe.Events.Coalescing;

namespace Noe.Events.Tests.Filtering;

public sealed class DeadlineBoundedCoalescerTests
{
    private static readonly DateTimeOffset StartTime = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

    [Fact]
    public void OptionsValidation_EnforcesQuietWindowBounds1To300SecondsAndMaxDelay()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            new DeadlineBoundedCoalescer(new CoalescingOptions { QuietWindow = TimeSpan.FromMilliseconds(999) }));

        Assert.Throws<ArgumentOutOfRangeException>(() =>
            new DeadlineBoundedCoalescer(new CoalescingOptions { QuietWindow = TimeSpan.FromSeconds(301), MaxDelay = TimeSpan.FromSeconds(400) }));

        Assert.Throws<ArgumentOutOfRangeException>(() =>
            new DeadlineBoundedCoalescer(new CoalescingOptions { QuietWindow = TimeSpan.FromSeconds(30), MaxDelay = TimeSpan.FromSeconds(10) }));

        var minValid = new DeadlineBoundedCoalescer(new CoalescingOptions { QuietWindow = TimeSpan.FromSeconds(1), MaxDelay = TimeSpan.FromSeconds(1) });
        var maxValid = new DeadlineBoundedCoalescer(new CoalescingOptions { QuietWindow = TimeSpan.FromSeconds(300), MaxDelay = TimeSpan.FromSeconds(300) });

        Assert.Equal(TimeSpan.FromSeconds(1), minValid.QuietWindow);
        Assert.Equal(TimeSpan.FromSeconds(300), maxValid.QuietWindow);
    }

    [Fact]
    public void SlidingQuietWindow_CoalescesEventsAndFlushesAfterQuietPeriod()
    {
        var time = new FakeTimeProvider(StartTime);
        var coalescer = new DeadlineBoundedCoalescer(
            new CoalescingOptions
            {
                QuietWindow = TimeSpan.FromSeconds(10),
                MaxDelay = TimeSpan.FromSeconds(60),
            },
            time);

        var key = new CoalescingBucketKey("proj-1", 42, "sha-aaa", "pr.updates");

        var d1 = coalescer.Ingest(new CoalesceableEvent("e1", "pr.edited", key));
        Assert.False(d1.FlushedImmediately);
        Assert.Equal(StartTime + TimeSpan.FromSeconds(10), coalescer.GetNextFlushDeadline());

        // Event arrives 6 seconds later -> slides quiet window to t+16s.
        time.Advance(TimeSpan.FromSeconds(6));
        var d2 = coalescer.Ingest(new CoalesceableEvent("e2", "pr.labeled", key));
        Assert.False(d2.FlushedImmediately);
        Assert.Equal(StartTime + TimeSpan.FromSeconds(16), coalescer.GetNextFlushDeadline());

        // At t+15s (only 9s since e2), nothing is due yet.
        time.Advance(TimeSpan.FromSeconds(9));
        Assert.Empty(coalescer.DrainDue());

        // At t+16s (10s since e2), bucket flushes with both events in order.
        time.Advance(TimeSpan.FromSeconds(1));
        var batches = coalescer.DrainDue();
        var batch = Assert.Single(batches);
        Assert.Equal(CoalescingFlushReason.QuietWindowElapsed, batch.Reason);
        Assert.Equal(key, batch.Key);
        Assert.Equal(["e1", "e2"], batch.Events.Select(e => e.EventId).ToArray());
        Assert.Equal(0, coalescer.PendingBucketCount);
    }

    [Fact]
    public void HardMaxFlushDeadline_PreventsContinuousStreamStarvation()
    {
        var time = new FakeTimeProvider(StartTime);
        var coalescer = new DeadlineBoundedCoalescer(
            new CoalescingOptions
            {
                QuietWindow = TimeSpan.FromSeconds(10),
                MaxDelay = TimeSpan.FromSeconds(30),
            },
            time);

        var key = new CoalescingBucketKey("proj-1", 7, "sha-busy", "pr.activity");

        // Continuously push an event every 5 seconds — naive sliding window would starve forever.
        for (var i = 0; i < 6; i++)
        {
            var decision = coalescer.Ingest(new CoalesceableEvent($"e{i}", "pr.commented", key));
            Assert.False(decision.FlushedImmediately);
            Assert.NotNull(decision.PendingBucket);
            Assert.Equal(StartTime + TimeSpan.FromSeconds(30), decision.PendingBucket!.MaxFlushAt);
            Assert.True(decision.PendingBucket.NextFlushAt <= StartTime + TimeSpan.FromSeconds(30));

            if (i < 5)
            {
                time.Advance(TimeSpan.FromSeconds(5));
                Assert.Empty(coalescer.DrainDue());
            }
        }

        // Now at t+25s; next event was at t+25s so quiet window would want t+35s, clamped to t+30s!
        Assert.Equal(StartTime + TimeSpan.FromSeconds(30), coalescer.GetNextFlushDeadline());

        time.Advance(TimeSpan.FromSeconds(5)); // t+30s: hard max deadline reached!
        var batches = coalescer.DrainDue();
        var batch = Assert.Single(batches);
        Assert.Equal(CoalescingFlushReason.MaxDeadlineReached, batch.Reason);
        Assert.Equal(6, batch.Events.Count);
        Assert.Equal(StartTime, batch.FirstEventAt);
        Assert.Equal(StartTime + TimeSpan.FromSeconds(30), batch.MaxFlushAt);
    }

    [Fact]
    public void TerminalEvents_BypassCoalescingAndFlushExistingBucketImmediately()
    {
        var time = new FakeTimeProvider(StartTime);
        var coalescer = new DeadlineBoundedCoalescer(
            new CoalescingOptions
            {
                QuietWindow = TimeSpan.FromSeconds(30),
                MaxDelay = TimeSpan.FromSeconds(120),
            },
            time);

        var prKey = new CoalescingBucketKey("proj-1", 99, "sha-1", "pr.lifecycle");

        // Buffer a non-terminal event.
        coalescer.Ingest(new CoalesceableEvent("e1", "pr.synchronized", prKey));
        Assert.Equal(1, coalescer.PendingBucketCount);

        // Terminal pr.merged arrives 2s later -> flushes immediately preserving e1 + e2.
        time.Advance(TimeSpan.FromSeconds(2));
        var merged = coalescer.Ingest(new CoalesceableEvent("e2", "pr.merged", prKey));
        Assert.True(merged.FlushedImmediately);
        Assert.NotNull(merged.FlushedBatch);
        Assert.Equal(CoalescingFlushReason.TerminalEvent, merged.FlushedBatch!.Reason);
        Assert.Equal(["e1", "e2"], merged.FlushedBatch.Events.Select(e => e.EventId).ToArray());
        Assert.Null(merged.PendingBucket);
        Assert.Equal(0, coalescer.PendingBucketCount);

        // Standalone terminal main.updated bypasses buffering entirely.
        var mainKey = new CoalescingBucketKey("proj-1", null, "sha-main", "branch.main");
        var mainUpdated = coalescer.Ingest(new CoalesceableEvent("e3", "main.updated", mainKey));
        Assert.True(mainUpdated.FlushedImmediately);
        Assert.Equal(CoalescingFlushReason.TerminalEvent, mainUpdated.FlushedBatch!.Reason);
        Assert.Equal(["e3"], mainUpdated.FlushedBatch.Events.Select(e => e.EventId).ToArray());
        Assert.Equal(0, coalescer.PendingBucketCount);
    }

    [Fact]
    public void PassingAndFailingEvents_NeverSilentlySupersedeOneAnother()
    {
        var time = new FakeTimeProvider(StartTime);
        var coalescer = new DeadlineBoundedCoalescer(
            new CoalescingOptions
            {
                QuietWindow = TimeSpan.FromSeconds(15),
                MaxDelay = TimeSpan.FromSeconds(60),
            },
            time);

        var headA = new CoalescingBucketKey("proj-1", 55, "sha-fail", "checks");
        var headB = new CoalescingBucketKey("proj-1", 55, "sha-pass", "checks");

        // Failing check on headA is terminal -> flushes immediately so nothing later can overwrite it.
        var failDecision = coalescer.Ingest(new CoalesceableEvent("fail-1", "checks_failed", headA));
        Assert.True(failDecision.FlushedImmediately);
        Assert.Equal(CoalescingFlushReason.TerminalEvent, failDecision.FlushedBatch!.Reason);
        Assert.Equal("sha-fail", failDecision.FlushedBatch.Key.HeadSha);

        // Non-terminal progress check on headA and headB stay in separate buckets by HeadSha.
        time.Advance(TimeSpan.FromSeconds(2));
        coalescer.Ingest(new CoalesceableEvent("pass-a", "checks.progress", headA));
        coalescer.Ingest(new CoalesceableEvent("pass-b", "checks.progress", headB));
        Assert.Equal(2, coalescer.PendingBucketCount);

        time.Advance(TimeSpan.FromSeconds(15));
        var flushed = coalescer.DrainDue();
        Assert.Equal(2, flushed.Count);
        Assert.Contains(flushed, b => b.Key.HeadSha == "sha-fail" && b.Events.Single().EventId == "pass-a");
        Assert.Contains(flushed, b => b.Key.HeadSha == "sha-pass" && b.Events.Single().EventId == "pass-b");
    }

    [Fact]
    public void RestoreBucket_PreservesPersistedMaxFlushDeadlineAcrossRestarts()
    {
        var time = new FakeTimeProvider(StartTime);
        var opts = new CoalescingOptions
        {
            QuietWindow = TimeSpan.FromSeconds(10),
            MaxDelay = TimeSpan.FromSeconds(25),
        };

        var original = new DeadlineBoundedCoalescer(opts, time);
        var key = new CoalescingBucketKey("proj-1", 12, "sha-abc", "reviews");

        original.Ingest(new CoalesceableEvent("r1", "review.comment", key));
        time.Advance(TimeSpan.FromSeconds(8));
        original.Ingest(new CoalesceableEvent("r2", "review.comment", key));

        var persistedSnapshots = original.GetPendingBuckets();
        var snapshot = Assert.Single(persistedSnapshots);
        Assert.Equal(StartTime + TimeSpan.FromSeconds(25), snapshot.MaxFlushAt);

        // Simulate restart with a brand new coalescer instance.
        var restored = new DeadlineBoundedCoalescer(opts, time);
        restored.RestoreBucket(snapshot);

        // Busy events keep arriving at t+16s and t+22s, but persisted MaxFlushAt (t+25s) still wins.
        time.Advance(TimeSpan.FromSeconds(8)); // t+16s
        restored.Ingest(new CoalesceableEvent("r3", "review.comment", key));
        time.Advance(TimeSpan.FromSeconds(6)); // t+22s
        restored.Ingest(new CoalesceableEvent("r4", "review.comment", key));

        Assert.Equal(StartTime + TimeSpan.FromSeconds(25), restored.GetNextFlushDeadline());

        time.Advance(TimeSpan.FromSeconds(3)); // t+25s
        var batch = Assert.Single(restored.DrainDue());
        Assert.Equal(CoalescingFlushReason.MaxDeadlineReached, batch.Reason);
        Assert.Equal(["r1", "r2", "r3", "r4"], batch.Events.Select(e => e.EventId).ToArray());
    }

    [Fact]
    public void LateIngestAfterDeadline_FlushesOverdueBucketImmediatelyAndStartsFreshBucket()
    {
        var time = new FakeTimeProvider(StartTime);
        var coalescer = new DeadlineBoundedCoalescer(
            new CoalescingOptions
            {
                QuietWindow = TimeSpan.FromSeconds(5),
                MaxDelay = TimeSpan.FromSeconds(15),
            },
            time);

        var key = new CoalescingBucketKey("proj-1", 3, "sha-late", "pr.updates");
        coalescer.Ingest(new CoalesceableEvent("e1", "pr.edited", key));

        // Caller skips DrainDue() and another event arrives after the 5s quiet window elapsed.
        time.Advance(TimeSpan.FromSeconds(7));
        var decision = coalescer.Ingest(new CoalesceableEvent("e2", "pr.edited", key));

        Assert.True(decision.FlushedImmediately);
        Assert.NotNull(decision.FlushedBatch);
        Assert.Equal(CoalescingFlushReason.QuietWindowElapsed, decision.FlushedBatch!.Reason);
        Assert.Equal(["e1"], decision.FlushedBatch.Events.Select(e => e.EventId).ToArray());

        Assert.NotNull(decision.PendingBucket);
        Assert.Equal(["e2"], decision.PendingBucket!.Events.Select(e => e.EventId).ToArray());
        Assert.Equal(StartTime + TimeSpan.FromSeconds(12), decision.PendingBucket.NextFlushAt);
    }
}
