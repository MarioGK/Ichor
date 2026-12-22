using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Extensions.Logging;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Execution.Events;

public sealed partial class ExecutionEventSink
{
    public static EffectId DeriveDeterministicEffectId(
        RunAttemptId? attemptId, RunId runId, OwnerEpoch ownerEpoch, long eventSequence, int effectIndex)
    {
        string key = attemptId is { } aid
            ? string.Create(CultureInfo.InvariantCulture, $"noe:exec-effect:v1:{aid.Value}:{eventSequence}:{effectIndex}")
            : string.Create(CultureInfo.InvariantCulture, $"noe:exec-effect:v1:run:{runId.Value}:{ownerEpoch.Value}:{eventSequence}:{effectIndex}");
        Span<byte> hash = stackalloc byte[32];
        SHA256.HashData(Encoding.UTF8.GetBytes(key), hash);
        Span<byte> guidBytes = stackalloc byte[16];
        hash[..16].CopyTo(guidBytes);
        guidBytes[6] = (byte)((guidBytes[6] & 0x0F) | 0x50);
        guidBytes[8] = (byte)((guidBytes[8] & 0x3F) | 0x80);
        return new EffectId(new Guid(guidBytes, bigEndian: true).ToString("D"));
    }

    private async ValueTask EnsureAttemptAsync(RunState run, ProviderSession session, DateTimeOffset now, CancellationToken ct)
    {
        if (run.Attempt is { } known)
        {
            if (known.Attempt.Status == RunStatus.Queued)
            {
                run.Attempt = known with { Attempt = known.Attempt with { Status = RunStatus.Running, StartedAt = now } };
                await UpsertAttemptAsync(run.Attempt, ct).ConfigureAwait(false);
            }
            return;
        }

        var latest = await _attempts.GetLatestAsync(run.RunId, ct).ConfigureAwait(false);
        if (latest is { IsTerminal: false } && latest.Attempt.ThreadId == session.ThreadId && latest.Attempt.OwnerEpoch == session.OwnerEpoch)
        {
            run.Attempt = latest.Attempt.Status == RunStatus.Queued
                ? latest with { Attempt = latest.Attempt with { Status = RunStatus.Running, StartedAt = now } }
                : latest;
            if (!ReferenceEquals(run.Attempt, latest))
                await UpsertAttemptAsync(run.Attempt, ct).ConfigureAwait(false);
            run.Usage = run.Attempt.Attempt.Usage;
            return;
        }

        if (latest is { IsTerminal: false })
        {
            // The previous attempt belongs to a superseded owner: close it before opening ours.
            await UpsertAttemptAsync(latest with
            {
                Attempt = latest.Attempt with { Status = RunStatus.Cancelled, EndedAt = now, EndReason = RunAttemptEndReason.StaleEpoch },
            }, ct).ConfigureAwait(false);
        }

        var attempt = new RunAttempt(RunAttemptId.New(), run.RunId, session.ThreadId, session.OwnerEpoch,
            (latest?.Attempt.AttemptNumber ?? 0) + 1, session.InstanceId, session.Generation, RunStatus.Running,
            IsGatedContinuation: false, TokenUsage.Zero, now, null, null);
        run.Attempt = new RunAttemptRecord(attempt);
        await UpsertAttemptAsync(run.Attempt, ct).ConfigureAwait(false);
    }

    private async ValueTask UpdateAttemptAsync(RunState run, CancellationToken ct)
    {
        if (run.Attempt is not { IsTerminal: false } current)
            return;
        run.Attempt = current with
        {
            Attempt = current.Attempt with { Usage = run.Usage },
            ToolCallCount = run.ToolCalls,
            CompactionCount = run.Compactions,
        };
        await UpsertAttemptAsync(run.Attempt, ct).ConfigureAwait(false);
    }

    private async ValueTask FinishAttemptAsync(RunState run, RunStatus status, FaultKind? fault, ProviderFailureKind? failure, DateTimeOffset now,
        CancellationToken ct)
    {
        if (run.Attempt is not { IsTerminal: false } current)
            return;
        run.Attempt = current with
        {
            Attempt = current.Attempt with
            {
                Status = status,
                Usage = run.Usage,
                EndedAt = now,
                EndReason = RunAttemptLifecycle.EndReasonOf(status),
            },
            Fault = fault,
            FailureKind = failure,
            ToolCallCount = run.ToolCalls,
            CompactionCount = run.Compactions,
        };
        await UpsertAttemptAsync(run.Attempt, ct).ConfigureAwait(false);
    }

    private async ValueTask UpsertAttemptAsync(RunAttemptRecord record, CancellationToken ct)
    {
        var outcome = await _attempts.UpsertAsync(record, ct).ConfigureAwait(false);
        if (outcome is RunAttemptUpsertOutcome.RejectedConflict or RunAttemptUpsertOutcome.RejectedInvalidTransition or RunAttemptUpsertOutcome.RejectedStaleEpoch)
            _logger.LogWarning("Run attempt {AttemptId} update was {Outcome}.", record.Attempt.AttemptId.Value, outcome);
    }

    private async ValueTask RecordRunFactAsync(RunState run, ThreadId threadId, ProviderGeneration generation, DateTimeOffset now, CancellationToken ct)
    {
        if (run.Attempt is not { } record)
            return;
        var attempt = record.Attempt;
        var descriptor = _descriptors.GetValueOrDefault(run.RunId);
        long durationMs = Math.Max(0, (long)((attempt.EndedAt ?? now) - attempt.StartedAt).TotalMilliseconds);
        var fact = new RunFact(run.RunId, attempt.AttemptId, generation.Kind, generation.Parity, generation.Version,
            descriptor?.ModelId ?? UnknownModel, descriptor?.Tier ?? ModelTier.Standard, attempt.Status, attempt.Usage, durationMs,
            record.ToolCallCount, record.CompactionCount, descriptor?.Foreground ?? false, now);
        var factRecord = new RunFactRecord(fact, threadId, _scopes?.Resolve(threadId)?.ProjectId, descriptor?.Profile?.ProfileId,
            descriptor?.Profile?.Version, descriptor?.Specialist, record.Fault, record.FailureKind);
        try
        {
            await _facts.RecordAsync(factRecord, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // Telemetry never fails ingestion.
            _logger.LogWarning(ex, "Could not record the run fact of attempt {AttemptId}.", attempt.AttemptId.Value);
        }
    }

    private async ValueTask WriteFramesAsync(RunState run, List<JournalFrameDraft>? frames, CancellationToken ct)
    {
        if (_journal is null)
            return;
        if (frames is { Count: > 0 })
            run.Unwritten.AddRange(frames);
        if (run.Unwritten.Count == 0)
            return;

        JournalFrameDraft[] batch = [.. run.Unwritten];
        await _journal.AppendAsync(batch, ct).ConfigureAwait(false);
        run.Unwritten.Clear();
        Interlocked.Increment(ref _journalWrites);
        Interlocked.Add(ref _journalFrames, batch.Length);
        ExecutionEventsTelemetry.JournalWrites.Add(1);
    }

    private ValueTask PublishCollectedAsync(StreamAppend? singleAppend, List<StreamAppend>? extraAppends, CancellationToken ct)
    {
        if (_stream is null)
            return ValueTask.CompletedTask;
        if (singleAppend is not null)
            return PublishSingleAsync(singleAppend, ct);
        if (extraAppends is { Count: > 0 })
            return PublishAsync(extraAppends, ct);
        return ValueTask.CompletedTask;
    }

    private async ValueTask PublishSingleAsync(StreamAppend append, CancellationToken ct)
    {
        if (_stream is null)
            return;
        try
        {
            await _stream.AppendAsync(append, ct).ConfigureAwait(false);
            ExecutionEventsTelemetry.StreamRows.Add(1, ExecutionEventsTelemetry.Of("kind", append.Kind));
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // The stream tier is transient: the UI resyncs with a fat morph. Never fail ingestion for it.
            Interlocked.Increment(ref _streamFailures);
            _logger.LogDebug(ex, "Stream append of {Kind} failed.", append.Kind);
        }
    }

    private async ValueTask PublishAsync(List<StreamAppend> appends, CancellationToken ct)
    {
        if (_stream is null || appends.Count == 0)
            return;
        for (int i = 0; i < appends.Count; i++)
        {
            await PublishSingleAsync(appends[i], ct).ConfigureAwait(false);
        }
    }

    private async ValueTask PublishPendingAsync(PendingEvent pending, CancellationToken ct)
    {
        if (_stream is null)
        {
            pending.NextAppendIndex = pending.PendingAppends.Count;
            return;
        }

        while (pending.NextAppendIndex < pending.PendingAppends.Count)
        {
            await PublishSingleAsync(pending.PendingAppends[pending.NextAppendIndex], ct).ConfigureAwait(false);
            pending.NextAppendIndex++;
        }
    }

    private static IReadOnlyList<OutboxEffectRequest> PreparePlannedEffects(
        IReadOnlyList<OutboxEffectRequest> planned,
        RunAttemptId? attemptId,
        RunId runId,
        OwnerEpoch ownerEpoch,
        long eventSequence)
    {
        if (planned.Count == 0)
            return [];

        var stabilized = new OutboxEffectRequest[planned.Count];
        for (int i = 0; i < planned.Count; i++)
        {
            var request = planned[i];
            var effectId = request.EffectId ?? DeriveDeterministicEffectId(attemptId, runId, ownerEpoch, eventSequence, i);
            var boundAttemptId = request.AttemptId ?? attemptId;
            stabilized[i] = request with { EffectId = effectId, AttemptId = boundAttemptId };
        }
        return stabilized;
    }

    private async ValueTask<NoeError?> EnqueuePendingEffectsAsync(RunState run, PendingEvent pending, CancellationToken ct)
    {
        if (pending.PlannedEffects.Count == 0)
            return null;
        if (_enqueuer is null)
        {
            _logger.LogWarning("Outbox effects were planned but no outbox is registered; {Count} effects dropped.",
                pending.PlannedEffects.Count - pending.NextEffectIndex);
            pending.NextEffectIndex = pending.PlannedEffects.Count;
            return null;
        }

        while (pending.NextEffectIndex < pending.PlannedEffects.Count)
        {
            var request = pending.PlannedEffects[pending.NextEffectIndex];
            var result = await _enqueuer.EnqueueAsync(request, ct).ConfigureAwait(false);
            if (!result.IsSuccess)
            {
                _logger.LogWarning("Planned effect {EffectType} was not enqueued: {Code}. Retaining pending event at index {Index} for retry.",
                    request.EffectType, result.Error.Code, pending.NextEffectIndex);
                await PersistRunStateAsync(run, ct).ConfigureAwait(false);
                return result.Error;
            }

            if (result.Value.Queue is { Status: EnqueueStatus.IdempotencyConflict })
            {
                var conflict = new NoeError(NoeErrorCode.IdempotencyConflict,
                    $"Planned effect '{request.EffectType}' encountered an idempotency conflict.");
                _logger.LogWarning("Planned effect {EffectType} hit idempotency conflict; retaining pending event at index {Index}.",
                    request.EffectType, pending.NextEffectIndex);
                await PersistRunStateAsync(run, ct).ConfigureAwait(false);
                return conflict;
            }

            pending.NextEffectIndex++;
            await PersistRunStateAsync(run, ct).ConfigureAwait(false);
        }

        return null;
    }

    private async ValueTask<RunState?> TryRestoreRunAsync(ThreadState state, ThreadId threadId, RunId runId, CancellationToken ct)
    {
        if (_pendingStore is null)
            return null;

        var snapshot = await _pendingStore.GetAsync(threadId, runId, ct).ConfigureAwait(false);
        if (snapshot is null)
            return null;

        AdvanceIngestSeqFloor(Math.Max(snapshot.LastIngestSeq, snapshot.Pending?.IngestSeq ?? 0));
        var run = state.AddRun(runId, snapshot.OwnerEpoch);
        run.LastSequence = snapshot.LastSequence;
        run.LastIngestSeq = snapshot.LastIngestSeq;
        run.Terminal = snapshot.IsTerminal;
        run.LastActivityAt = snapshot.UpdatedAt;

        if (snapshot.AttemptId is { } attemptId)
        {
            run.Attempt = await _attempts.GetAsync(attemptId, ct).ConfigureAwait(false);
            if (run.Attempt is { } attemptRecord)
            {
                run.Usage = attemptRecord.Attempt.Usage;
                run.ToolCalls = attemptRecord.ToolCallCount;
                run.Compactions = attemptRecord.CompactionCount;
            }
        }

        if (snapshot.Pending is { } pendingSnap)
        {
            if (pendingSnap.UnwrittenFrames.Count > 0)
                run.Unwritten.AddRange(pendingSnap.UnwrittenFrames);

            run.Pending = new PendingEvent(
                pendingSnap.AttemptId,
                pendingSnap.Sequence,
                pendingSnap.IngestSeq,
                pendingSnap.OccurredAt,
                pendingSnap.Terminal,
                [.. pendingSnap.PendingAppends],
                pendingSnap.PlannedEffects)
            {
                Completed = (ProcessingStages)pendingSnap.CompletedStages,
                NextAppendIndex = pendingSnap.NextAppendIndex,
                NextEffectIndex = pendingSnap.NextEffectIndex,
            };
        }

        return run;
    }

    private ValueTask PersistRunStateAsync(RunState run, CancellationToken ct)
    {
        if (_pendingStore is null)
            return ValueTask.CompletedTask;

        ExecutionPendingEventSnapshot? pendingSnap = null;
        if (run.Pending is { } pending)
        {
            pendingSnap = new ExecutionPendingEventSnapshot(
                pending.AttemptId,
                pending.Sequence,
                pending.IngestSeq,
                pending.OccurredAt,
                (int)pending.Completed,
                pending.Terminal,
                [.. run.Unwritten],
                [.. pending.PendingAppends],
                pending.NextAppendIndex,
                pending.PlannedEffects,
                pending.NextEffectIndex);
        }

        var snapshot = new ExecutionRunStateSnapshot(
            run.ThreadId,
            run.RunId,
            run.OwnerEpoch,
            run.Attempt?.Attempt.AttemptId ?? run.Pending?.AttemptId,
            run.LastSequence,
            run.LastIngestSeq,
            run.Terminal,
            pendingSnap,
            _time.GetUtcNow());

        return _pendingStore.SaveAsync(snapshot, ct);
    }

    private void AdvanceIngestSeqFloor(long floor)
    {
        while (true)
        {
            long current = Interlocked.Read(ref _ingestSeq);
            if (current >= floor)
                return;
            if (Interlocked.CompareExchange(ref _ingestSeq, floor, current) == current)
                return;
        }
    }

    private NoeResult<long> StaleOwner(ThreadId threadId, OwnerEpoch epoch) =>
        Reject(ref _staleRejected, NoeErrorCode.StaleEpoch,
            $"Thread {threadId} is owned at epoch {_epochs.GetCurrent(threadId)}; events from epoch {epoch} are stale.");

    private static NoeResult<long> Reject(ref long counter, NoeErrorCode code, string message)
    {
        Interlocked.Increment(ref counter);
        ExecutionEventsTelemetry.EventsRejected.Add(1, ExecutionEventsTelemetry.Of("code", code.ToString()));
        return NoeResult<long>.Failure(code, message);
    }
}
