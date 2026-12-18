using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Pi.Protocol;
using Noe.Provider.Pi.Transport;

namespace Noe.Provider.Pi.Compaction;

internal enum PreparedCompactionRecordState
{
    Ready = 0,
    Adopting = 1,
    Consumed = 2,
    Discarded = 3,
}

/// <summary>
/// Internal record of a prepared compaction artifact created by a background <c>pi --mode rpc --fork</c> helper.
/// </summary>
internal sealed record PreparedCompactionRecord(
    PreparedCompactionHandle Handle,
    PiPreparedCompactionPayload Payload,
    string? HelperSessionFile,
    long LiveCompactionEpochAtPrepare,
    PreparedCompactionRecordState State);

/// <summary>
/// Speculative prepared compaction support for Pi (§14.2, T06):
/// <list type="bullet">
/// <item><see cref="PrepareAsync"/> runs a background <c>pi --mode rpc --fork</c> helper (<c>get_entries</c> → <c>compact</c> → <c>get_state</c>).</item>
/// <item><see cref="CheckValidityAsync"/> fences on <see cref="OwnerEpoch"/>, source cursor regression, native source identity, and live compaction collisions.</item>
/// <item><see cref="AdoptAsync"/> delivers <c>/t3-prepared-compaction &lt;base64&gt;</c> to the live Pi extension, verifies <c>disposition=handled</c> acknowledgement, and triggers <c>compact</c> consumption.</item>
/// <item><see cref="DiscardAsync"/> retires an unused Noe-created prepared copy.</item>
/// </list>
/// </summary>
public sealed class PiPreparedCompactionSupport : IPreparedCompactionSupport
{
    public const string PreparedCompactionCommandPrefix = "/t3-prepared-compaction ";

    private readonly PiProviderAdapter _adapter;
    private readonly ConcurrentDictionary<ProviderThreadId, PreparedCompactionRecord> _records = new();

    internal PiPreparedCompactionSupport(PiProviderAdapter adapter)
    {
        _adapter = adapter ?? throw new ArgumentNullException(nameof(adapter));
    }

    /// <summary>Returns the cached prepared payload for inspection/diagnostics, if still tracked.</summary>
    public PiPreparedCompactionPayload? TryGetPayload(ProviderThreadId copySessionId) =>
        _records.TryGetValue(copySessionId, out var record) ? record.Payload : null;

    public async Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(
        ProviderSession session,
        CompactionRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        if (!_adapter.TryGetFencedLiveSession(session, out var liveSession, out var fencingError))
        {
            return NoeResult<PreparedCompactionHandle>.Failure(fencingError!);
        }

        // Prevent a background compaction from colliding with an in-progress live compaction.
        if (liveSession.IsCompacting)
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.Conflict,
                "Cannot prepare background compaction while a live compaction is already in progress on this session.");
        }

        var compactionEpochAtStart = liveSession.CompactionEpoch;
        var launchSpec = _adapter.BuildHelperLaunchSpec(liveSession);

        await using var helperTransport = await _adapter.TransportFactory.StartAsync(launchSpec, ct).ConfigureAwait(false);
        await using var helperConnection = new PiRpcConnection(
            helperTransport,
            _adapter.Options.RpcResponseTimeout,
            _adapter.TimeProvider);

        // 1. Inspect session entries via get_entries.
        var entriesReqId = helperConnection.NextRequestId();
        var entriesResp = await helperConnection
            .SendCommandAsync(entriesReqId, PiRpcJson.SerializeGetEntries(entriesReqId), ct)
            .ConfigureAwait(false);

        if (entriesResp.Success != true || !entriesResp.Root.TryGetProperty("data", out var entriesData))
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Pi helper get_entries failed: {entriesResp.Error ?? "missing data"}");
        }

        var sessionEntries = PiRpcJson.ParseSessionEntries(entriesData);
        if (sessionEntries.Entries.Count == 0 || string.IsNullOrWhiteSpace(sessionEntries.LeafId))
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.ValidationFailed,
                "Pi helper get_entries returned no entries or missing leafId; cannot cut.");
        }

        var sourceDigest = ComputeEntriesDigest(liveSession.SessionFile ?? string.Empty, sessionEntries);

        // 2. Subscribe before sending compact so compaction_start and compaction_end are never missed.
        using var eventSub = helperConnection.SubscribeEvents();
        var compactReqId = helperConnection.NextRequestId();
        var compactResp = await helperConnection
            .SendCommandAsync(compactReqId, PiRpcJson.SerializeCompact(compactReqId), ct)
            .ConfigureAwait(false);

        if (compactResp.Success != true)
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Pi helper compact command failed: {compactResp.Error ?? "unknown error"}");
        }

        PiCompactionEndEvent? compactionEnd = null;
        using (var waitTimeoutCts = new CancellationTokenSource(_adapter.Options.RpcResponseTimeout, _adapter.TimeProvider))
        using (var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, waitTimeoutCts.Token))
        {
            try
            {
                await foreach (var frame in eventSub.Reader.ReadAllAsync(linkedCts.Token).ConfigureAwait(false))
                {
                    if (string.Equals(frame.Type, "compaction_end", StringComparison.Ordinal))
                    {
                        compactionEnd = PiRpcJson.ParseCompactionEnd(frame.Root);
                        break;
                    }
                }
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested && waitTimeoutCts.IsCancellationRequested)
            {
                return NoeResult<PreparedCompactionHandle>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Timed out after {_adapter.Options.RpcResponseTimeout.TotalSeconds:F1}s waiting for Pi helper compaction_end.");
            }
        }

        if (compactionEnd is null)
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.ValidationFailed,
                "Pi helper exited before emitting compaction_end.");
        }

        if (compactionEnd.Aborted
            || string.IsNullOrWhiteSpace(compactionEnd.FirstKeptEntryId)
            || string.IsNullOrWhiteSpace(compactionEnd.Summary))
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.ValidationFailed,
                "Pi helper compaction produced no valid cut or was aborted.");
        }

        var cutIndex = FindEntryIndex(sessionEntries.Entries, compactionEnd.FirstKeptEntryId);
        if (cutIndex < 0)
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Pi helper firstKeptEntryId '{compactionEnd.FirstKeptEntryId}' was not found in inspected entries.");
        }

        // 3. Verify updated helper state via post-compact get_state.
        var stateReqId = helperConnection.NextRequestId();
        var stateResp = await helperConnection
            .SendCommandAsync(stateReqId, PiRpcJson.SerializeGetState(stateReqId), ct)
            .ConfigureAwait(false);

        if (stateResp.Success != true || !stateResp.Root.TryGetProperty("data", out var stateData))
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Pi helper post-compact get_state failed: {stateResp.Error ?? "missing data"}");
        }

        var helperState = PiRpcJson.ParseSessionState(stateData);
        if (helperState.IsCompacting)
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.Conflict,
                "Pi helper reported isCompacting=true after compaction_end.");
        }

        // Verify no live compaction collided while helper was running.
        if (liveSession.IsCompacting || liveSession.CompactionEpoch != compactionEpochAtStart)
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.Conflict,
                "Live session underwent compaction while background helper was running; discarding prepared snapshot.");
        }

        if (liveSession.Session.OwnerEpoch != session.OwnerEpoch)
        {
            return NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.StaleEpoch,
                "Session owner epoch changed during background compaction preparation.");
        }

        // Synchronize live cursor monotonically with the inspected forked snapshot count
        // when the live session was opened without querying initial state or before non-message entries were counted.
        liveSession.SyncCursorAtLeast(sessionEntries.Entries.Count);

        var copySessionId = !string.IsNullOrWhiteSpace(helperState.SessionId)
            ? new ProviderThreadId(helperState.SessionId)
            : ProviderThreadId.New();

        var targetSessionFile = liveSession.SessionFile ?? helperState.SessionFile ?? string.Empty;
        var targetModel = liveSession.ModelQualifiedId
            ?? liveSession.LatestCompactionPoint?.Model
            ?? helperState.Model?.QualifiedId
            ?? liveSession.OpenRequest.Profile.ProfileId;

        var payload = new PiPreparedCompactionPayload(
            SessionFile: targetSessionFile,
            Model: targetModel,
            LeafId: sessionEntries.LeafId,
            Summary: compactionEnd.Summary,
            FirstKeptEntryId: compactionEnd.FirstKeptEntryId,
            TokensBefore: compactionEnd.TokensBefore,
            EstimatedTokensAfter: compactionEnd.EstimatedTokensAfter);

        var copyDigest = Sha256Digest.Compute(payload.ToJson());

        var handle = new PreparedCompactionHandle(
            InstanceId: _adapter.InstanceId,
            ThreadId: session.ThreadId,
            OwnerEpoch: session.OwnerEpoch,
            SourceSessionId: session.NativeSessionId,
            CopySessionId: copySessionId,
            SourceDigest: sourceDigest,
            CopyDigest: copyDigest,
            SourceCursor: sessionEntries.Entries.Count,
            CutIndex: cutIndex,
            State: PreparedCompactionState.Ready,
            PreparedAt: _adapter.TimeProvider.GetUtcNow());

        _records[copySessionId] = new PreparedCompactionRecord(
            Handle: handle,
            Payload: payload,
            HelperSessionFile: helperState.SessionFile,
            LiveCompactionEpochAtPrepare: compactionEpochAtStart,
            State: PreparedCompactionRecordState.Ready);

        return NoeResult<PreparedCompactionHandle>.Success(handle);
    }

    public Task<PreparedCompactionValidity> CheckValidityAsync(
        PreparedCompactionHandle handle,
        long currentCursor,
        OwnerEpoch currentEpoch,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(handle);
        ct.ThrowIfCancellationRequested();

        var baseValidity = handle.CheckValidity(currentCursor, currentEpoch);
        if (baseValidity != PreparedCompactionValidity.Valid)
        {
            return Task.FromResult(baseValidity);
        }

        if (!_records.TryGetValue(handle.CopySessionId, out var record)
            || record.State != PreparedCompactionRecordState.Ready
            || record.Handle != handle)
        {
            return Task.FromResult(PreparedCompactionValidity.NotReady);
        }

        if (!_adapter.TryGetLiveSessionById(handle.SourceSessionId, out var liveSession))
        {
            return Task.FromResult(PreparedCompactionValidity.SourceChanged);
        }

        if (liveSession.Session.OwnerEpoch != currentEpoch || liveSession.Session.ThreadId != handle.ThreadId)
        {
            return Task.FromResult(PreparedCompactionValidity.StaleEpoch);
        }

        // If a live compaction already ran or is running, this prepared snapshot is superseded.
        if (liveSession.IsCompacting || liveSession.CompactionEpoch != record.LiveCompactionEpochAtPrepare)
        {
            return Task.FromResult(PreparedCompactionValidity.SourceChanged);
        }

        if (!string.IsNullOrEmpty(record.Payload.SessionFile)
            && !string.IsNullOrEmpty(liveSession.SessionFile)
            && !string.Equals(record.Payload.SessionFile, liveSession.SessionFile, StringComparison.Ordinal))
        {
            return Task.FromResult(PreparedCompactionValidity.SourceChanged);
        }

        return Task.FromResult(PreparedCompactionValidity.Valid);
    }

    public async Task<CompactionOutcome> AdoptAsync(
        ProviderSession session,
        PreparedCompactionHandle handle,
        CompactionAdoptionIntent intent,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(handle);
        ArgumentNullException.ThrowIfNull(intent);
        ct.ThrowIfCancellationRequested();

        if (intent.State != CompactionAdoptionState.Adopting)
        {
            throw new InvalidOperationException(
                $"Adoption intent must be persisted in '{CompactionAdoptionState.Adopting}' state before calling AdoptAsync (found '{intent.State}').");
        }

        if (intent.ThreadId != session.ThreadId
            || intent.OwnerEpoch != session.OwnerEpoch
            || handle.InstanceId != _adapter.InstanceId
            || handle.SourceSessionId != session.NativeSessionId
            || intent.ProviderThreadId != session.NativeSessionId
            || handle.ThreadId != session.ThreadId
            || handle.OwnerEpoch != session.OwnerEpoch
            || intent.CopyId != handle.CopySessionId
            || intent.SourceDigest != handle.SourceDigest
            || intent.CopyDigest != handle.CopyDigest)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: "Adoption intent or handle metadata failed instance/session/epoch/digest verification.");
        }

        if (!_adapter.TryGetFencedLiveSession(session, out var liveSession, out var fencingError))
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: fencingError!.Message);
        }

        if (liveSession.Session.ThreadId != session.ThreadId
            || liveSession.Session.OwnerEpoch != session.OwnerEpoch)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: "Live session thread or owner epoch did not match adoption session.");
        }

        var validity = handle.CheckValidity(liveSession.CurrentCursor, liveSession.Session.OwnerEpoch);
        if (validity != PreparedCompactionValidity.Valid)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Skipped,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: $"Prepared compaction handle is no longer valid ({validity}).");
        }

        PreparedCompactionRecord record;
        PreparedCompactionRecord adoptingRecord;
        while (true)
        {
            if (!_records.TryGetValue(handle.CopySessionId, out var existing))
            {
                return new CompactionOutcome(
                    CompactionOutcomeKind.Skipped,
                    TokensBefore: 0,
                    TokensAfter: 0,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: "Prepared compaction handle is no longer ready or was already consumed/discarded.");
            }

            if (existing.Handle != handle)
            {
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    TokensBefore: 0,
                    TokensAfter: 0,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: "Prepared compaction handle does not match the recorded prepared compaction handle.");
            }

            if (existing.State != PreparedCompactionRecordState.Ready)
            {
                return new CompactionOutcome(
                    CompactionOutcomeKind.Skipped,
                    TokensBefore: 0,
                    TokensAfter: 0,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: "Prepared compaction handle is no longer ready or was already consumed/discarded.");
            }

            if (!string.IsNullOrEmpty(existing.Payload.SessionFile)
                && !string.IsNullOrEmpty(liveSession.SessionFile)
                && !string.Equals(existing.Payload.SessionFile, liveSession.SessionFile, StringComparison.Ordinal))
            {
                return new CompactionOutcome(
                    CompactionOutcomeKind.Skipped,
                    TokensBefore: existing.Payload.TokensBefore,
                    TokensAfter: existing.Payload.TokensBefore,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: "Live session file changed since prepared compaction snapshot was created.");
            }

            var candidate = existing with { State = PreparedCompactionRecordState.Adopting };
            if (_records.TryUpdate(handle.CopySessionId, candidate, existing))
            {
                record = existing;
                adoptingRecord = candidate;
                break;
            }
        }

        // Prevent collision with any concurrent live compaction.
        if (liveSession.CompactionEpoch != record.LiveCompactionEpochAtPrepare || !liveSession.TryEnterCompaction())
        {
            _records.TryUpdate(handle.CopySessionId, adoptingRecord with { State = PreparedCompactionRecordState.Ready }, adoptingRecord);
            return new CompactionOutcome(
                CompactionOutcomeKind.Skipped,
                TokensBefore: record.Payload.TokensBefore,
                TokensAfter: record.Payload.TokensBefore,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: "Concurrent live compaction already in progress or superseded this prepared snapshot.");
        }

        var extensionHandled = false;
        var finalizedState = false;
        try
        {
            // Deliver base64 PreparedCompaction to the live Pi extension and verify disposition=handled.
            var encodedPayload = record.Payload.ToBase64();
            var deliverCommand = string.Concat(PreparedCompactionCommandPrefix, encodedPayload);
            var deliverReqId = liveSession.Connection.NextRequestId();

            var deliverResp = await liveSession.Connection
                .SendCommandAsync(
                    deliverReqId,
                    PiRpcJson.SerializePrompt(deliverReqId, deliverCommand, streamingBehavior: null),
                    ct)
                .ConfigureAwait(false);

            if (!IsExtensionHandledResponse(deliverResp))
            {
                _records.TryUpdate(handle.CopySessionId, adoptingRecord with { State = PreparedCompactionRecordState.Ready }, adoptingRecord);
                finalizedState = true;
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    TokensBefore: record.Payload.TokensBefore,
                    TokensAfter: record.Payload.TokensBefore,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: $"Pi live extension did not acknowledge /t3-prepared-compaction with disposition=handled: {deliverResp.Error ?? "unhandled"}");
            }

            extensionHandled = true;

            // Re-verify OwnerEpoch immediately before issuing compact.
            if (liveSession.Session.OwnerEpoch != session.OwnerEpoch)
            {
                _records.TryUpdate(handle.CopySessionId, adoptingRecord with { State = PreparedCompactionRecordState.Discarded }, adoptingRecord);
                finalizedState = true;
                return new CompactionOutcome(
                    CompactionOutcomeKind.Skipped,
                    TokensBefore: record.Payload.TokensBefore,
                    TokensAfter: record.Payload.TokensBefore,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: "Session owner epoch changed before live compact could be issued.");
            }

            // Subscribe before sending compact so compaction_start and compaction_end are never missed.
            using var eventSub = liveSession.Connection.SubscribeEvents();
            var compactReqId = liveSession.Connection.NextRequestId();
            var compactResp = await liveSession.Connection
                .SendCommandAsync(compactReqId, PiRpcJson.SerializeCompact(compactReqId), ct)
                .ConfigureAwait(false);

            if (compactResp.Success != true)
            {
                _records.TryUpdate(handle.CopySessionId, adoptingRecord with { State = PreparedCompactionRecordState.Discarded }, adoptingRecord);
                finalizedState = true;
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    TokensBefore: record.Payload.TokensBefore,
                    TokensAfter: record.Payload.TokensBefore,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: $"Pi live compact consumption failed: {compactResp.Error ?? "unknown error"}");
            }

            PiCompactionEndEvent? endEvent = null;
            using (var waitTimeoutCts = new CancellationTokenSource(_adapter.Options.RpcResponseTimeout, _adapter.TimeProvider))
            using (var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, waitTimeoutCts.Token))
            {
                try
                {
                    await foreach (var frame in eventSub.Reader.ReadAllAsync(linkedCts.Token).ConfigureAwait(false))
                    {
                        if (string.Equals(frame.Type, "compaction_end", StringComparison.Ordinal))
                        {
                            endEvent = PiRpcJson.ParseCompactionEnd(frame.Root);
                            break;
                        }
                    }
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested && waitTimeoutCts.IsCancellationRequested)
                {
                    _records.TryUpdate(handle.CopySessionId, adoptingRecord with { State = PreparedCompactionRecordState.Discarded }, adoptingRecord);
                    finalizedState = true;
                    return new CompactionOutcome(
                        CompactionOutcomeKind.Failed,
                        TokensBefore: record.Payload.TokensBefore,
                        TokensAfter: record.Payload.TokensBefore,
                        ContextBoundaryOrdinal: null,
                        RetiredProviderThreadId: null,
                        Reason: $"Timed out after {_adapter.Options.RpcResponseTimeout.TotalSeconds:F1}s waiting for Pi compaction_end during adoption.");
                }
            }

            if (endEvent is null)
            {
                _records.TryUpdate(handle.CopySessionId, adoptingRecord with { State = PreparedCompactionRecordState.Discarded }, adoptingRecord);
                finalizedState = true;
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    TokensBefore: record.Payload.TokensBefore,
                    TokensAfter: record.Payload.TokensBefore,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: "Pi session closed before emitting compaction_end during prepared compaction adoption.");
            }

            if (endEvent.Aborted)
            {
                _records.TryUpdate(handle.CopySessionId, adoptingRecord with { State = PreparedCompactionRecordState.Discarded }, adoptingRecord);
                finalizedState = true;
                return new CompactionOutcome(
                    CompactionOutcomeKind.Skipped,
                    TokensBefore: endEvent.TokensBefore,
                    TokensAfter: endEvent.TokensBefore,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: "Pi live compaction was aborted.");
            }

            _records.TryUpdate(handle.CopySessionId, adoptingRecord with { State = PreparedCompactionRecordState.Consumed }, adoptingRecord);
            finalizedState = true;
            liveSession.AdvanceCompactionEpoch();

            return new CompactionOutcome(
                CompactionOutcomeKind.Compacted,
                TokensBefore: endEvent.TokensBefore > 0 ? endEvent.TokensBefore : record.Payload.TokensBefore,
                TokensAfter: endEvent.EstimatedTokensAfter > 0 ? endEvent.EstimatedTokensAfter : record.Payload.EstimatedTokensAfter,
                ContextBoundaryOrdinal: handle.CutIndex,
                RetiredProviderThreadId: null,
                Reason: endEvent.Summary ?? record.Payload.Summary);
        }
        finally
        {
            if (!finalizedState)
            {
                var fallbackState = extensionHandled
                    ? PreparedCompactionRecordState.Discarded
                    : PreparedCompactionRecordState.Ready;
                _records.TryUpdate(handle.CopySessionId, adoptingRecord with { State = fallbackState }, adoptingRecord);
            }

            liveSession.ExitCompaction();
        }
    }

    public Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(handle);
        ct.ThrowIfCancellationRequested();

        while (_records.TryGetValue(handle.CopySessionId, out var existing))
        {
            if (existing.Handle != handle || existing.State != PreparedCompactionRecordState.Ready)
            {
                return Task.CompletedTask;
            }

            if (_records.TryUpdate(handle.CopySessionId, existing with { State = PreparedCompactionRecordState.Discarded }, existing))
            {
                return Task.CompletedTask;
            }
        }

        return Task.CompletedTask;
    }

    /// <summary>
    /// Verifies that a Pi extension slash-command response returned <c>success: true</c> and <c>data.disposition == "handled"</c>.
    /// </summary>
    internal static bool IsExtensionHandledResponse(PiRpcFrame response)
    {
        if (response.Success != true)
        {
            return false;
        }

        if (!response.Root.TryGetProperty("data", out var dataEl) || dataEl.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        var disposition = PiRpcJson.TryGetString(dataEl, "disposition");
        return string.Equals(disposition, "handled", StringComparison.Ordinal);
    }

    private static Sha256Digest ComputeEntriesDigest(string sessionFile, PiSessionEntries sessionEntries)
    {
        var sb = new StringBuilder();
        sb.Append(sessionFile);
        sb.Append('|');
        sb.Append(sessionEntries.LeafId ?? string.Empty);
        foreach (var entry in sessionEntries.Entries)
        {
            sb.Append('|');
            sb.Append(entry.Id);
            sb.Append(':');
            sb.Append(entry.RawJson);
        }

        return Sha256Digest.Compute(sb.ToString());
    }

    private static int FindEntryIndex(IReadOnlyList<PiSessionEntry> entries, string entryId)
    {
        for (var i = 0; i < entries.Count; i++)
        {
            if (string.Equals(entries[i].Id, entryId, StringComparison.Ordinal))
            {
                return i;
            }
        }

        return -1;
    }
}
