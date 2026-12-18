using System.Collections.Concurrent;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Compaction.Background;
using Noe.Contracts.Providers;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using static Noe.Compaction.Idle.IdleCompactionOutcome;

namespace Noe.Compaction.Idle;

public sealed partial class IdleCompactionService(
    IClaudeIdleSessionSource sessions,
    IClaudeIdleCompactionExecutor executor,
    ISandboxLifecycleArbiter arbiter,
    CompactionFlightGate flights,
    INoeQueue queue,
    TimeProvider clock,
    IdleCompactionOptions? options = null,
    ICompactionAdoptionStore? adoptions = null)
{
    private readonly IdleCompactionOptions _options = (options ?? new()).Validate();
    private readonly ConcurrentDictionary<ThreadId, CancellationTokenSource> _active = new();

    public void NotifyTurnStarted(ThreadId threadId)
    {
        if (!_active.TryGetValue(threadId, out var work)) return;
        try { work.Cancel(); }
        catch (ObjectDisposedException) { } // The flight ended after the lookup.
    }

    public ValueTask<IdleCompactionOutcome> TryCompactIdleAsync(ThreadId threadId, CancellationToken ct = default) =>
        TryCompactAsync(threadId, null, ct);

    private async ValueTask<IdleCompactionOutcome> TryCompactAsync(ThreadId threadId, IdleCheck? scheduled,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        using var work = CancellationTokenSource.CreateLinkedTokenSource(ct);
        if (!_active.TryAdd(threadId, work)) return SkippedBusy;
        try
        {
            var initial = await sessions.GetSnapshotAsync(threadId, work.Token);
            work.Token.ThrowIfCancellationRequested();
            if (initial == null || !MatchesThread(initial, threadId)) return SkippedSessionChanged;
            if (!initial.IsAwake) return SkippedSandboxNotAwake;
            if (scheduled != null && scheduled != IdleCheck.From(initial)) return SkippedSessionChanged;
            if (Ineligible(initial) is { } reason) return reason;

            // Also exclude K01 preparation, adoption and manual compaction on this native session.
            var session = initial.Session;
            using var flight = flights.TryEnter(session);
            if (flight == null || adoptions != null &&
                await adoptions.HasPendingReferenceAsync(session.InstanceId, session.NativeSessionId, work.Token))
                return SkippedBusy;

            work.Token.ThrowIfCancellationRequested();
            var request = new HoldRequest(initial.SandboxId, HoldKind.Compaction, $"idle-compact:{threadId}",
                initial.AuthorityTerm, _options.HoldTtl, threadId);
            var result = await arbiter.AcquireHoldAsync(request, work.Token);
            if (!result.IsSuccess) return SkippedHoldDenied;
            try
            {
                return await CompactHeldAsync(initial, result.Value, work.Token);
            }
            finally
            {
                await arbiter.ReleaseHoldAsync(result.Value.HoldId, CancellationToken.None);
            }
        }
        catch (OperationCanceledException) when (work.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            return PreemptedByForegroundTurn;
        }
        finally
        {
            _active.TryRemove(threadId, out _);
        }
    }

    private async ValueTask<IdleCompactionOutcome> CompactHeldAsync(ClaudeIdleSessionSnapshot initial,
        LifecycleHold hold, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (hold.SandboxId != initial.SandboxId || hold.Kind != HoldKind.Compaction ||
            hold.AuthorityTerm != initial.AuthorityTerm || hold.ExpiresAtUtc is not { } expires ||
            hold.ThreadId is { } threadId && threadId != initial.Session.ThreadId)
            return SkippedHoldDenied;

        // A delayed grant may already have spent part of its TTL. Never renew an idle hold.
        var remaining = expires - clock.GetUtcNow();
        if (remaining <= TimeSpan.Zero) return TimedOut;
        if (remaining > _options.HoldTtl) remaining = _options.HoldTtl;
        using var timeout = new CancellationTokenSource(remaining, clock);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        var token = linked.Token;
        try
        {
            var current = await sessions.GetSnapshotAsync(initial.Session.ThreadId, token);
            token.ThrowIfCancellationRequested();
            if (current == null || current.Session != initial.Session || current.TurnEpoch != initial.TurnEpoch ||
                current.AuthorityTerm != initial.AuthorityTerm || current.SandboxId != initial.SandboxId)
                return SkippedSessionChanged;
            if (!current.IsAwake) return SkippedSandboxNotAwake;
            if (Ineligible(current) is { } reason) return reason;

            var mode = current.CliVersionVerified ? CompactionMode.IdleWarmCache : CompactionMode.Native;
            var request = new CompactionRequest(mode, CompactionTrigger.Idle, null, null, null);
            token.ThrowIfCancellationRequested();
            var outcome = await executor.CompactAsync(current, request, token);
            token.ThrowIfCancellationRequested();
            return outcome.Kind switch
            {
                CompactionOutcomeKind.Compacted => Compacted,
                CompactionOutcomeKind.Failed => Failed,
                _ => SkippedByProvider
            };
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            return TimedOut;
        }
    }

    private static bool MatchesThread(ClaudeIdleSessionSnapshot snapshot, ThreadId threadId) =>
        snapshot.Session.ThreadId == threadId && snapshot.Session.Generation.Parity == HarnessParity.ClaudeCode &&
        snapshot.SandboxId != default && snapshot.TurnEpoch >= 0;

    private IdleCompactionOutcome? Ineligible(ClaudeIdleSessionSnapshot snapshot)
    {
        var now = clock.GetUtcNow();
        if (snapshot.IsBusy || (!snapshot.CliVersionVerified && snapshot.HasForegroundFocus) ||
            now - snapshot.IdleSinceUtc < _options.MinIdleBeforeCompact)
            return SkippedNotIdle;

        if (snapshot.UsedContextTokens is not { } used) return SkippedBelowWatermark;
        var aboveRatio = snapshot.ContextWindowTokens is { } window && window > 0 &&
            (double)used / window >= _options.TriggerRatio;
        var aboveTokens = _options.TriggerTokens is { } tokens && used >= tokens;
        if (!aboveRatio && !aboveTokens) return SkippedBelowWatermark;

        if (!_options.AllowColdIdleCompaction &&
            (snapshot.LastCacheTouchUtc is not { } touch || touch > now ||
             now - touch > _options.PromptCacheTtl - _options.SafetyMargin))
            return SkippedCacheCold;
        return null;
    }
}
