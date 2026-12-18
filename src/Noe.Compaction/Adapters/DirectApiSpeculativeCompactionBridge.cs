using System.Collections.Concurrent;
using Noe.Abstractions.Providers;
using Noe.Compaction.Background;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.DirectApi;

namespace Noe.Compaction.Adapters;

/// <summary>Strict transport-cursor fence around DirectApiPreparedCompaction, including third-party backends.</summary>
public sealed class DirectApiSpeculativeCompactionBridge(DirectApiProviderAdapter? adapter = null,
    ICompactionAdoptionStore? store = null) : IPreparedCompactionSupport
{
    private readonly ConcurrentDictionary<PreparedCompactionHandle, ProviderSession> _ready = new();

    /// <summary>Register this view of the Direct API adapter with K01's provider registry.</summary>
    public INoeProviderAdapter AsProvider() =>
        new CompactionProvider(adapter ?? throw new InvalidOperationException("Direct API is not configured."), this);

    public async Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(ProviderSession session,
        CompactionRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (adapter?.PreparedCompaction is not { } support)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.CapabilityNotSupported, "No speculative backend.");
        var state = adapter.GetSessionState(session.NativeSessionId);
        if (state?.Session != session || session.Generation != adapter.Generation || session.InstanceId != adapter.InstanceId)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.StaleEpoch, "StaleEpoch");

        var cursor = state.Cursor;
        var result = await support.PrepareAsync(session, request, ct);
        if (!result.IsSuccess || result.Value.State == PreparedCompactionState.NoCut) return result;
        var handle = result.Value;
        if (handle.State != PreparedCompactionState.Ready || handle.SourceSessionId != session.NativeSessionId ||
            handle.ThreadId != session.ThreadId || handle.InstanceId != session.InstanceId ||
            handle.OwnerEpoch != session.OwnerEpoch || handle.SourceCursor != cursor || state.Cursor != cursor ||
            handle.CopySessionId == handle.SourceSessionId || handle.CopyDigest == handle.SourceDigest)
        {
            await support.DiscardAsync(handle, CancellationToken.None);
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "StaleCursor or invalid checkpoint.");
        }
        return _ready.TryAdd(handle, session) ? result :
            NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.IdempotencyConflict, "Duplicate preparation.");
    }

    public async Task<PreparedCompactionValidity> CheckValidityAsync(PreparedCompactionHandle handle,
        long currentCursor, OwnerEpoch currentEpoch, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!_ready.TryGetValue(handle, out var session) || adapter?.PreparedCompaction is not { } support)
            return PreparedCompactionValidity.NotReady;
        var validity = handle.CheckValidity(currentCursor, currentEpoch);
        var state = adapter.GetSessionState(handle.SourceSessionId);
        if (validity == PreparedCompactionValidity.Valid)
            validity = state?.Session == session && currentCursor == handle.SourceCursor && state.Cursor == currentCursor
                ? await support.CheckValidityAsync(handle, currentCursor, currentEpoch, ct)
                : PreparedCompactionValidity.SourceChanged;
        if (validity != PreparedCompactionValidity.Valid) await DiscardAsync(handle, CancellationToken.None);
        return validity;
    }

    public async Task<CompactionOutcome> AdoptAsync(ProviderSession session, PreparedCompactionHandle handle,
        CompactionAdoptionIntent intent, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var key = CompactionAdoptionRecord.Key(handle.SourceSessionId, handle.CopySessionId);
        var row = store == null ? null : await store.GetAsync(key, ct);
        if (row?.State == CompactionAdoptionStatus.Completed && row.Handle == handle &&
            CompactionProvider.Matches(session, handle, intent))
            return new(CompactionOutcomeKind.Skipped, 0, 0, null, null, key);

        if (adapter?.PreparedCompaction is not { } support || !_ready.TryGetValue(handle, out var owner))
            return new(CompactionOutcomeKind.Skipped, 0, 0, null, null, "Checkpoint already claimed or discarded.");

        string? failure = null;
        var state = adapter.GetSessionState(handle.SourceSessionId);
        if (session != owner || state?.Session != owner || intent.OwnerEpoch != owner.OwnerEpoch)
            failure = "StaleEpoch";
        else if (!CompactionProvider.Matches(session, handle, intent) ||
            store != null && (row?.State != CompactionAdoptionStatus.Adopting || row.Handle != handle || row.Intent != intent))
            failure = "Invalid or aborted adoption intent.";
        else if (state.Cursor != handle.SourceCursor)
            failure = "StaleCursor";
        else
        {
            var validity = await support.CheckValidityAsync(handle, state.Cursor, owner.OwnerEpoch, ct);
            if (validity != PreparedCompactionValidity.Valid || state.Cursor != handle.SourceCursor)
                failure = validity == PreparedCompactionValidity.StaleEpoch ? "StaleEpoch" : "StaleCursor";
        }

        if (failure != null)
        {
            await DiscardAsync(handle, CancellationToken.None);
            return CompactionProvider.Reject(failure);
        }
        ct.ThrowIfCancellationRequested();
        if (!_ready.TryRemove(handle, out _))
            return new(CompactionOutcomeKind.Skipped, 0, 0, null, null, "Checkpoint already claimed or discarded.");
        var outcome = await support.AdoptAsync(session, handle, intent, ct);
        if (outcome.Kind != CompactionOutcomeKind.Compacted)
            await support.DiscardAsync(handle, CancellationToken.None);
        return outcome;
    }

    public Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return _ready.TryRemove(handle, out _) && adapter?.PreparedCompaction is { } support
            ? support.DiscardAsync(handle, ct) : Task.CompletedTask;
    }
}
