using System.Collections.Concurrent;
using Noe.Abstractions.Providers;
using Noe.Compaction.Background;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Pi;
using Noe.Provider.Pi.Compaction;
using Noe.Provider.Pi.Protocol;
using Noe.Provider.Pi.Transport;

namespace Noe.Compaction.Adapters;

/// <summary>
/// K01 preparation runs only on the E08 --fork helper. The live extension is contacted solely
/// for adoption, after K01 has committed the intent and revalidated the source. Once <c>compact</c>
/// has been sent to the live extension, any unconfirmed result is reported as
/// <see cref="CompactionOutcomeUncertainException"/> so K01 resolves it from the native pointer
/// instead of rolling the intent back.
/// </summary>
public sealed class PiCompactionCoordinator(PiProviderAdapter? adapter = null, ICompactionSessionSource? sessions = null,
    TimeProvider? clock = null, PiProviderOptions? options = null, IPiRpcTransportFactory? transport = null)
    : IPreparedCompactionSupport
{
    /// <summary>
    /// E08 bounds every RPC step (helper get_entries, compact and its compaction_end, get_state; live
    /// prompt, compact and its compaction_end) with RpcResponseTimeout. The overall flow therefore gets
    /// one step budget per sequential wait, so the outer deadline never pre-empts a step that is still
    /// inside its own bound.
    /// </summary>
    internal const int MaxSequentialRpcSteps = 4;
    private static readonly TimeSpan MaxTimerTimeout = TimeSpan.FromMilliseconds(int.MaxValue - 1);

    private readonly ConcurrentDictionary<PreparedCompactionHandle, CompactionContext> _ready = new();
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly TimeSpan _timeout = ComputeTimeout(options?.RpcResponseTimeout);

    private static TimeSpan ComputeTimeout(TimeSpan? configured)
    {
        var step = configured ?? TimeSpan.FromSeconds(30);
        if (step == Timeout.InfiniteTimeSpan)
            return Timeout.InfiniteTimeSpan;
        if (step < TimeSpan.Zero)
            step = TimeSpan.FromSeconds(30);
        var maxStepTicks = MaxTimerTimeout.Ticks / MaxSequentialRpcSteps;
        return step.Ticks >= maxStepTicks
            ? MaxTimerTimeout
            : TimeSpan.FromTicks(step.Ticks * MaxSequentialRpcSteps);
    }

    private CancellationTokenSource CreateDeadline() =>
        _timeout == Timeout.InfiniteTimeSpan
            ? new CancellationTokenSource()
            : new CancellationTokenSource(_timeout, _clock);

    /// <summary>Register this view of the Pi adapter with K01's provider registry.</summary>
    public INoeProviderAdapter AsProvider() =>
        new CompactionProvider(adapter ?? throw new InvalidOperationException("Pi is not configured."), this, IsAvailable);

    /// <summary>
    /// Provider-level availability: the observed transport is installed and the adapter currently exposes
    /// prepared compaction at a supporting version. When false, K01 sees no prepared-compaction support
    /// instead of preparing, failing CapabilityNotSupported and cooling down forever.
    /// </summary>
    private bool IsAvailable() =>
        transport is PiCompactionTransportFactory && adapter?.PreparedCompaction is PiPreparedCompactionSupport &&
        adapter.Generation.IsAtLeast(PiProviderAdapter.ForkAndPreparedCompactionMinimumVersion);

    private PiPreparedCompactionSupport? Support(ProviderSession session) =>
        transport is PiCompactionTransportFactory && adapter?.InstanceId == session.InstanceId && adapter.Generation == session.Generation &&
        session.Generation.IsAtLeast(PiProviderAdapter.ForkAndPreparedCompactionMinimumVersion)
            ? adapter.PreparedCompaction as PiPreparedCompactionSupport : null;

    public async Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(ProviderSession session,
        CompactionRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (sessions == null || Support(session) is not { } support || string.IsNullOrWhiteSpace(session.ResumeToken))
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.CapabilityNotSupported,
                "Pi requires a probed extension, an observed transport and an identified source session file.");
        var source = await sessions.GetCurrentAsync(session.ThreadId, ct);
        if (source?.Session != session)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.StaleEpoch, "StaleEpoch");

        using var deadline = CreateDeadline();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, deadline.Token);
        try
        {
            var result = await support.PrepareAsync(session, request, linked.Token);
            if (!result.IsSuccess) return result;
            var handle = result.Value;
            if (handle.SourceSessionId == handle.CopySessionId || !MatchesPayload(support, handle, session) ||
                source.Cursor != handle.SourceCursor || Support(session) != support || !_ready.TryAdd(handle, source))
            {
                await support.DiscardAsync(handle, CancellationToken.None);
                return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.ValidationFailed,
                    "Pi helper returned a stale cursor or invalid copy.");
            }
            return result;
        }
        catch (Exception e) when (IsTransportFailure(e, ct))
        {
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "Pi helper timed out or disconnected.");
        }
    }

    private static bool MatchesPayload(PiPreparedCompactionSupport support, PreparedCompactionHandle handle,
        ProviderSession session) =>
        support.TryGetPayload(handle.CopySessionId) is { } payload && payload.SessionFile == session.ResumeToken &&
        handle.CutIndex >= 0 && handle.CutIndex < handle.SourceCursor && handle.SourceDigest != handle.CopyDigest &&
        Sha256Digest.Compute(payload.ToJson()) == handle.CopyDigest;

    public async Task<PreparedCompactionValidity> CheckValidityAsync(PreparedCompactionHandle handle,
        long currentCursor, OwnerEpoch currentEpoch, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var validity = handle.CheckValidity(currentCursor, currentEpoch);
        if (validity != PreparedCompactionValidity.Valid) return validity;
        if (!_ready.TryGetValue(handle, out var source) || Support(source.Session) is not { } support)
            return PreparedCompactionValidity.NotReady;
        if (currentCursor != handle.SourceCursor || !MatchesPayload(support, handle, source.Session))
            return PreparedCompactionValidity.SourceChanged;
        return await support.CheckValidityAsync(handle, currentCursor, currentEpoch, ct);
    }

    public async Task<CompactionOutcome> AdoptAsync(ProviderSession session, PreparedCompactionHandle handle,
        CompactionAdoptionIntent intent, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!_ready.TryGetValue(handle, out var source) || sessions == null || Support(source.Session) is not { } support)
            return CompactionProvider.Reject("Pi helper copy unavailable or generation changed.");
        var current = await sessions.GetCurrentAsync(session.ThreadId, ct);
        if (session != source.Session || !CompactionProvider.Matches(session, handle, intent) ||
            !SameSource(source, current) ||
            await CheckValidityAsync(handle, current!.Cursor, session.OwnerEpoch, ct) != PreparedCompactionValidity.Valid)
        {
            await DiscardAsync(handle, CancellationToken.None);
            return CompactionProvider.Reject("Pi owner, cursor or prepared payload changed.");
        }

        if (!_ready.TryRemove(handle, out _)) return CompactionProvider.Reject("Pi copy already claimed.");
        using var deadline = CreateDeadline();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, deadline.Token);
        var receipt = new PiCompactionReceipt();
        try
        {
            // E08 correlates disposition=handled by RPC id and then waits for compaction_end.
            // T06 has no digest field in the response. Bind the acknowledged command to the
            // original payload and verify the returned cut and consumption against that digest.
            var payload = support.TryGetPayload(handle.CopySessionId)!;
            var observer = (PiCompactionTransportFactory)transport!;
            var outcome = await observer.ObserveAsync(payload, receipt,
                () => support.AdoptAsync(session, handle, intent, linked.Token));
            var end = receipt.End;
            if (outcome.Kind != CompactionOutcomeKind.Compacted)
            {
                // Nothing consumed yet (no compact sent) or Pi itself reported the abort: certainly not swapped.
                if (!receipt.CompactDispatched || end is { Aborted: true }) return outcome;
                throw new CompactionOutcomeUncertainException(
                    $"Pi compact was sent but its outcome is unconfirmed ({outcome.Reason ?? outcome.Kind.ToString()}).");
            }

            // From here Pi reported a compaction: anything short of a verified acknowledgement is uncertain.
            if (end is not { Aborted: false, WillRetry: false, Summary: not null, FirstKeptEntryId: not null })
                throw new CompactionOutcomeUncertainException("Missing Pi consumption acknowledgement after compact.");
            var consumed = payload with
            {
                Summary = end.Summary,
                FirstKeptEntryId = end.FirstKeptEntryId,
                TokensBefore = end.TokensBefore,
                EstimatedTokensAfter = end.EstimatedTokensAfter
            };
            if (outcome.ContextBoundaryOrdinal != handle.CutIndex || Sha256Digest.Compute(consumed.ToJson()) != handle.CopyDigest ||
                Support(session) != support || !SameSource(source, await sessions.GetCurrentAsync(session.ThreadId, ct)))
                throw new CompactionOutcomeUncertainException("Mismatched Pi compaction acknowledgement.");
            return outcome;
        }
        catch (Exception e) when (IsTransportFailure(e, ct))
        {
            if (receipt.CompactDispatched)
                throw new CompactionOutcomeUncertainException(
                    "Pi extension timed out or disconnected after compact was sent. Resolve from the native pointer.", e);
            return CompactionProvider.Reject("Pi extension timed out or disconnected. Do not retry this copy.");
        }
        finally
        {
            // E08 discard retires only the helper record. Never replay a possibly consumed prompt.
            await support.DiscardAsync(handle, CancellationToken.None);
        }
    }

    private static bool SameSource(CompactionContext expected, CompactionContext? current) =>
        current?.Session == expected.Session && current.Cursor == expected.Cursor &&
        current.AuthorityTerm == expected.AuthorityTerm && current.SandboxId == expected.SandboxId &&
        current.NativePointerDigest == expected.NativePointerDigest;

    private static bool IsTransportFailure(Exception e, CancellationToken ct) =>
        !ct.IsCancellationRequested && e is OperationCanceledException or TimeoutException or IOException or PiProtocolException;

    public Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return _ready.TryRemove(handle, out var source) && Support(source.Session) is { } support
            ? support.DiscardAsync(handle, ct) : Task.CompletedTask;
    }
}
