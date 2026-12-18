using System.Collections.Concurrent;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Compaction.Background;

public sealed partial class BackgroundCompactionService(
    ICompactionAdoptionStore store,
    ICompactionSessionSource sessions,
    IProviderCapabilityRegistry providers,
    CompactionFlightGate flights,
    TimeProvider clock,
    BackgroundCompactionOptions? options = null,
    ISandboxLifecycleArbiter? arbiter = null,
    INoeQueue? queue = null,
    ILogger<BackgroundCompactionService>? logger = null) : IBackgroundCompactionService
{
    private readonly BackgroundCompactionOptions _options = (options ?? new()).Validate();
    private readonly ConcurrentDictionary<(ThreadId, ProviderInstanceId), Skip> _skips = new();
    private sealed record Skip(OwnerEpoch Epoch, ProviderThreadId Source, long? NoCutCursor, DateTimeOffset Until);

    private IPreparedCompactionSupport? Support(ProviderSession session)
    {
        var adapter = providers.Get(session.InstanceId);
        if (adapter == null || adapter.InstanceId != session.InstanceId || adapter.Generation != session.Generation ||
            !adapter.Capabilities.HasAll(ProviderCapabilities.PreparedCompaction) ||
            adapter.Capabilities.HasAll(ProviderCapabilities.NativeAsyncCompaction) ||
            session.Generation.Parity is not (HarnessParity.DirectApi or HarnessParity.OpenCodeV1 or
                HarnessParity.ClaudeCode or HarnessParity.Pi)) return null;
        return adapter.PreparedCompaction;
    }

    public bool ShouldPrepare(CompactionContext context) =>
        Support(context.Session) != null && AboveThreshold(context);

    private bool AboveThreshold(CompactionContext context)
    {
        var session = context.Session;
        if (context.ContextWindowTokens is not > 0 || context.UsedContextTokens is not > 0 ||
            (double)context.UsedContextTokens.Value / context.ContextWindowTokens.Value < _options.Watermark)
            return false;

        return !_skips.TryGetValue((session.ThreadId, session.InstanceId), out var skip) ||
            skip.Epoch != session.OwnerEpoch || skip.Source != session.NativeSessionId ||
            skip.NoCutCursor is { } cursor && cursor != context.Cursor || skip.Until <= clock.GetUtcNow();
    }

    public async ValueTask ScheduleAsync(ThreadId threadId, OwnerEpoch ownerEpoch, CompactionTrigger trigger, CancellationToken ct)
    {
        var context = await sessions.GetCurrentAsync(threadId, ct);
        if (context == null || context.Session.ThreadId != threadId || context.Session.OwnerEpoch != ownerEpoch ||
            !ShouldPrepare(context)) return;

        if (queue == null)
            await PrepareAsync(context, trigger, ct);
        else
            await CompactionWorker.EnqueueAsync(queue, context, trigger, ct);
    }

    public async ValueTask<NoeResult<PreparedCompactionHandle>> PrepareAsync(
        ThreadId threadId, OwnerEpoch ownerEpoch, CompactionTrigger trigger, CancellationToken ct = default)
    {
        var context = await sessions.GetCurrentAsync(threadId, ct);
        if (context == null || context.Session.ThreadId != threadId || context.Session.OwnerEpoch != ownerEpoch)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.StaleEpoch, "The thread owner changed.");

        return await PrepareAsync(context, trigger, ct);
    }

    internal async ValueTask<NoeResult<PreparedCompactionHandle>> PrepareAsync(
        CompactionContext context, CompactionTrigger trigger, CancellationToken ct)
    {
        var session = context.Session;
        var threadId = session.ThreadId;
        var ownerEpoch = session.OwnerEpoch;
        using var flight = flights.TryEnter(session);
        if (flight == null)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "Compaction already in progress.");
        if (Support(session) is not { } support)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.CapabilityNotSupported,
                "Prepared compaction is unavailable. Use native compaction.");
        if (!AboveThreshold(context))
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.RateLimited, "Below watermark or cooling down.");

        var open = await store.ListOpenAsync(threadId, ct);
        if (open.Any(r => r.ProviderInstanceId == session.InstanceId &&
            r.State is CompactionAdoptionStatus.Adopting or CompactionAdoptionStatus.FallbackNative))
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "Adoption is pending recovery.");
        if (Ready(open, context) is { } ready) return NoeResult<PreparedCompactionHandle>.Success(ready);

        await using var hold = await AcquireAsync(context, ct);
        if (context.SandboxId != null && hold == null)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "Sandbox hold unavailable.");

        var current = await sessions.GetCurrentAsync(threadId, hold?.Token ?? ct);
        if (current == null || current.Session != session || current.SandboxId != context.SandboxId ||
            current.AuthorityTerm != context.AuthorityTerm || !ShouldPrepare(current))
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "Session changed before preparation.");

        var key = (threadId, session.InstanceId);
        void CoolDown(long? noCut = null) => _skips[key] = new(ownerEpoch, session.NativeSessionId,
            noCut, clock.GetUtcNow() + _options.FailureCooldown);

        NoeResult<PreparedCompactionHandle> result;
        try
        {
            var request = new CompactionRequest(CompactionMode.SpeculativeBackground, trigger, null, null, null);
            result = await support.PrepareAsync(session, request, hold?.Token ?? ct);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            CoolDown();
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict,
                $"Preparation failed ({e.GetType().Name}). Use native compaction.");
        }
        if (!result.IsSuccess)
        {
            CoolDown();
            return result;
        }

        var handle = result.Value;
        var row = new CompactionAdoptionRecord(handle, session.Generation, context.SandboxId,
            CompactionAdoptionStatus.Prepared, clock.GetUtcNow());
        if (!row.IsPreparation || !Matches(handle, current) || handle.OwnerEpoch != ownerEpoch)
        {
            CoolDown(handle.State == PreparedCompactionState.NoCut ? current.Cursor : null);
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.ValidationFailed,
                $"Invalid prepared copy ({handle.State}). Use native compaction.");
        }

        // Once an adapter hands back a fork, track it even if cancellation raced its completion.
        if (!await store.TryAddAsync(row, CancellationToken.None))
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.IdempotencyConflict, "Copy identity already recorded.");
        _skips.TryRemove(key, out _);
        var token = hold?.Token ?? ct;
        token.ThrowIfCancellationRequested();
        // Re-read after a potentially long preparation. A stale but known fork still needs cleanup.
        var latest = await sessions.GetCurrentAsync(threadId, token);
        if (latest == null || !IsCurrent(row, latest))
        {
            await FinishAsync(row, CompactionAdoptionStatus.Aborted);
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "Preparation expired or source changed.");
        }
        return result;
    }

    public async ValueTask<PreparedCompactionHandle?> GetPreparedAsync(ThreadId threadId, CancellationToken ct)
    {
        var context = await sessions.GetCurrentAsync(threadId, ct);
        if (context == null || context.Session.ThreadId != threadId || Support(context.Session) == null) return null;
        return Ready(await store.ListOpenAsync(threadId, ct), context);
    }

    private PreparedCompactionHandle? Ready(IReadOnlyList<CompactionAdoptionRecord> rows, CompactionContext context) =>
        rows.Where(r => r.State == CompactionAdoptionStatus.Prepared && IsCurrent(r, context))
            .MaxBy(r => r.Handle.PreparedAt)?.Handle;

    private static bool Matches(PreparedCompactionHandle handle, CompactionContext context) =>
        handle.ThreadId == context.Session.ThreadId && handle.InstanceId == context.Session.InstanceId &&
        handle.SourceSessionId == context.Session.NativeSessionId;

    private bool IsCurrent(CompactionAdoptionRecord row, CompactionContext context) =>
        Matches(row.Handle, context) && row.Generation == context.Session.Generation && row.SandboxId == context.SandboxId &&
        clock.GetUtcNow() - row.Handle.PreparedAt < _options.ArtifactTtl &&
        row.Handle.CheckValidity(context.Cursor, context.Session.OwnerEpoch) == PreparedCompactionValidity.Valid;

    private ValueTask<CompactionHold?> AcquireAsync(CompactionContext context, CancellationToken ct) =>
        context.SandboxId == null || arbiter == null ? ValueTask.FromResult<CompactionHold?>(null) :
            CompactionHold.AcquireAsync(arbiter, context, _options.HoldTtl, clock, ct);

    /// <summary>Manual/native and idle callers use the same gate as preparation and adoption.</summary>
    public async ValueTask<CompactionOutcome> CompactAsync(ProviderSession session, CompactionRequest request, CancellationToken ct)
    {
        using var flight = flights.TryEnter(session);
        if (flight == null) return SkipBusy();
        var context = await sessions.GetCurrentAsync(session.ThreadId, ct);
        if (context == null || context.Session != session || request.Prepared != null ||
            request.Mode is not (CompactionMode.Native or CompactionMode.Manual or CompactionMode.IdleWarmCache) ||
            providers.Get(session.InstanceId) is not { } adapter || adapter.Generation != session.Generation)
            return Fallback("Invalid session or compaction mode.");
        if ((await store.ListOpenAsync(session.ThreadId, ct)).Any(r => r.State == CompactionAdoptionStatus.Adopting &&
            r.ProviderInstanceId == session.InstanceId)) return SkipBusy();
        await using var hold = await AcquireAsync(context, ct);
        if (context.SandboxId != null && hold == null) return SkipBusy();
        return await adapter.CompactAsync(session, request, hold?.Token ?? ct);
    }

    private static CompactionOutcome SkipBusy() =>
        new(CompactionOutcomeKind.Skipped, 0, 0, null, null, "Compaction busy or sandbox unavailable.");

    private static CompactionOutcome Fallback(string reason) =>
        new(CompactionOutcomeKind.FellBackToNative, 0, 0, null, null, reason);
}
