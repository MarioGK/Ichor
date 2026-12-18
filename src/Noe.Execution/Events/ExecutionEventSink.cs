using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>Point-in-time counters of an <see cref="ExecutionEventSink"/>.</summary>
public sealed record ExecutionEventSinkCounters(
    long Ingested,
    long StaleEpochRejected,
    long DuplicatesRejected,
    long InvalidRejected,
    long LateEventsIgnored,
    long TokenDeltasPublished,
    long TokenDeltasSuppressed,
    long StatusPublished,
    long BlocksFinalized,
    long JournalWrites,
    long JournalFrames,
    long StreamFailures);

/// <summary>
/// Durable ingestion of provider events (E01, §6.3, §12). For every event emitted by
/// <see cref="INoeProviderAdapter.RunTurnAsync"/> it:
/// <list type="number">
/// <item>fences ownership: the event must match the session's <c>(ThreadId, OwnerEpoch)</c> and no newer epoch may be known;</item>
/// <item>enforces strictly increasing <see cref="ProviderEvent.Sequence"/> per <c>(RunId, ThreadId)</c> attempt window;</item>
/// <item>tracks the <see cref="RunAttempt"/> lifecycle (<c>Queued → Running → terminal</c>) in <see cref="IRunAttemptStore"/>;</item>
/// <item>journals at block boundaries, tool calls, turn end and at most every 5 s of a long block, never per token (§5.9);</item>
/// <item>publishes <c>token.delta</c> only while a viewer focuses the thread, otherwise throttled <c>status</c> rows (§5.8);</item>
/// <item>always publishes <c>block.final</c>, <c>tool.*</c>, <c>turn.*</c>, <c>compaction.triggered</c>, <c>subagent.spawned</c>;</item>
/// <item>records one PII-free <see cref="RunFact"/> per finished attempt.</item>
/// </list>
/// Events of one thread are processed serially; threads are processed in parallel.
/// </summary>
public sealed class ExecutionEventSink : IExecutionEventSink, IAsyncDisposable, IDisposable
{
    private const string UnknownModel = "unknown";

    private readonly IRunAttemptStore _attempts;
    private readonly RunFactRecorder _facts;
    private readonly IOwnerEpochTracker _epochs;
    private readonly IThreadFocusChecker _focus;
    private readonly IEventStream? _stream;
    private readonly IJournalFrameAppender? _journal;
    private readonly IThreadStreamScopeResolver? _scopes;
    private readonly IOutboxEffectPlanner? _planner;
    private readonly IOutboxEffectEnqueuer? _enqueuer;
    private readonly IExecutionPendingEventStore? _pendingStore;
    private readonly ExecutionEventsOptions _options;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly ConcurrentDictionary<ThreadId, ThreadState> _threads = new();
    private readonly ConcurrentDictionary<RunId, RunDescriptor> _descriptors = new();
    private readonly SemaphoreSlim _flushGate = new(1, 1);
    private readonly ITimer? _flushTimer;
    private long _ingestSeq;

    private long _ingested, _staleRejected, _duplicatesRejected, _invalidRejected, _lateIgnored;
    private long _deltasPublished, _deltasSuppressed, _statusPublished, _blocksFinalized, _journalWrites, _journalFrames, _streamFailures;

    public ExecutionEventSink(
        IRunAttemptStore attempts,
        RunFactRecorder facts,
        IOwnerEpochTracker epochs,
        IThreadFocusChecker? focus = null,
        IEventStream? stream = null,
        IJournalFrameAppender? journal = null,
        IThreadStreamScopeResolver? scopes = null,
        ExecutionEventsOptions? options = null,
        TimeProvider? timeProvider = null,
        IOutboxEffectPlanner? planner = null,
        IOutboxEffectEnqueuer? enqueuer = null,
        ILogger<ExecutionEventSink>? logger = null,
        IExecutionPendingEventStore? pendingStore = null)
    {
        _attempts = attempts ?? throw new ArgumentNullException(nameof(attempts));
        _facts = facts ?? throw new ArgumentNullException(nameof(facts));
        _epochs = epochs ?? throw new ArgumentNullException(nameof(epochs));
        _focus = focus ?? AlwaysFocusedThreadFocusChecker.Instance;
        _stream = stream;
        _journal = journal;
        _scopes = scopes;
        _planner = planner;
        _enqueuer = enqueuer;
        _pendingStore = pendingStore;
        _options = options ?? new ExecutionEventsOptions();
        if (_options.JournalMaxBlockAge <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(options), "JournalMaxBlockAge must be positive.");
        _time = timeProvider ?? TimeProvider.System;
        _logger = (ILogger?)logger ?? NullLogger.Instance;

        if (_options.BackgroundFlushInterval is { } interval && interval > TimeSpan.Zero)
            _flushTimer = _time.CreateTimer(static state => ((ExecutionEventSink)state!).OnFlushTimer(), this, interval, interval);
    }

    public ExecutionEventSinkCounters Counters => new(
        Interlocked.Read(ref _ingested), Interlocked.Read(ref _staleRejected), Interlocked.Read(ref _duplicatesRejected),
        Interlocked.Read(ref _invalidRejected), Interlocked.Read(ref _lateIgnored), Interlocked.Read(ref _deltasPublished),
        Interlocked.Read(ref _deltasSuppressed), Interlocked.Read(ref _statusPublished), Interlocked.Read(ref _blocksFinalized),
        Interlocked.Read(ref _journalWrites), Interlocked.Read(ref _journalFrames), Interlocked.Read(ref _streamFailures));

    /// <summary>Registers PII-free run metadata (model, tier, profile, specialist) used for the run's <see cref="RunFact"/>.</summary>
    public void DescribeRun(RunDescriptor descriptor)
    {
        ArgumentNullException.ThrowIfNull(descriptor);
        _descriptors[descriptor.RunId] = descriptor;
    }

    /// <summary>
    /// Ingests one provider event. Fails with <see cref="NoeErrorCode.StaleEpoch"/> when the event does not belong to the
    /// session's owner or a newer owner epoch is known, <see cref="NoeErrorCode.Conflict"/> for a duplicate or out-of-order
    /// sequence (already ingested: skip it), and <see cref="NoeErrorCode.ValidationFailed"/> for a malformed event. A
    /// rejected event has no side effects. Journal failures propagate (the event is not acknowledged); redelivering the
    /// same last sequence retries the pending journal write.
    /// </summary>
    /// <returns>
    /// The sink's monotonically increasing ingest sequence for the event. Token deltas are deliberately not journaled
    /// one by one (§5.9); they become durable with the block, tool, turn-end or 5 s frame that contains them.
    /// </returns>
    public async ValueTask<NoeResult<long>> IngestAsync(ProviderSession session, ProviderEvent providerEvent, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(providerEvent);
        var threadId = session.ThreadId;

        if (!providerEvent.IsOwnedBy(threadId, session.OwnerEpoch))
        {
            return Reject(ref _staleRejected, NoeErrorCode.StaleEpoch,
                $"Event ({providerEvent.ThreadId}, epoch {providerEvent.OwnerEpoch}) does not belong to session owner ({threadId}, epoch {session.OwnerEpoch}).");
        }
        if (providerEvent.InstanceId != session.InstanceId || providerEvent.Sequence < 0 || string.IsNullOrEmpty(providerEvent.RunId.Value))
            return Reject(ref _invalidRejected, NoeErrorCode.ValidationFailed, "Event instance, run or sequence is invalid for this session.");
        if (_epochs.Advance(threadId, session.OwnerEpoch) > session.OwnerEpoch)
            return StaleOwner(threadId, session.OwnerEpoch);

        var state = await AcquireThreadAsync(threadId, ct).ConfigureAwait(false);
        try
        {
            // Ownership may have moved while this event waited for the thread gate.
            if (_epochs.IsStale(threadId, session.OwnerEpoch))
                return StaleOwner(threadId, session.OwnerEpoch);

            var run = state.GetRun(providerEvent.RunId);
            if (run is null && _pendingStore is not null)
                run = await TryRestoreRunAsync(state, threadId, providerEvent.RunId, ct).ConfigureAwait(false);
            if (run is not null && run.OwnerEpoch < session.OwnerEpoch)
            {
                // A newer owner continues the run: start a fresh attempt window.
                state.Runs.Remove(providerEvent.RunId);
                run = null;
            }
            run ??= state.AddRun(providerEvent.RunId, session.OwnerEpoch);

            if (run.Pending is { } pending)
            {
                if (providerEvent.Sequence <= run.LastSequence)
                {
                    return Reject(ref _duplicatesRejected, NoeErrorCode.Conflict,
                        $"Duplicate or out-of-order sequence {providerEvent.Sequence} for run {providerEvent.RunId} (last accepted {run.LastSequence}).");
                }

                if (providerEvent.Sequence == pending.Sequence
                    && (pending.AttemptId is null || run.Attempt?.Attempt.AttemptId == pending.AttemptId))
                {
                    // Redelivery after a failed durable stage: resume from the first incomplete stage.
                    var pendingError = await CompletePendingAsync(run, pending, session, providerEvent, ct).ConfigureAwait(false);
                    if (pendingError is not null)
                        return NoeResult<long>.Failure(pendingError);
                    Interlocked.Increment(ref _ingested);
                    ExecutionEventsTelemetry.EventsIngested.Add(1);
                    return NoeResult<long>.Success(run.LastIngestSeq);
                }

                // A later sequence arrived while the previous event still has incomplete durable stages:
                // finish the earlier event before accepting the next one.
                var drainError = await CompletePendingAsync(run, pending, pending.Session, pending.Event, ct).ConfigureAwait(false);
                if (drainError is not null)
                    return NoeResult<long>.Failure(drainError);
                Interlocked.Increment(ref _ingested);
                ExecutionEventsTelemetry.EventsIngested.Add(1);
            }

            if (providerEvent.Sequence <= run.LastSequence)
            {
                return Reject(ref _duplicatesRejected, NoeErrorCode.Conflict,
                    $"Duplicate or out-of-order sequence {providerEvent.Sequence} for run {providerEvent.RunId} (last accepted {run.LastSequence}).");
            }

            run.LastActivityAt = _time.GetUtcNow();

            if (run.Terminal)
            {
                run.LastSequence = providerEvent.Sequence;
                run.LastIngestSeq = Interlocked.Increment(ref _ingestSeq);
                Interlocked.Increment(ref _lateIgnored);
                await PersistRunStateAsync(run, ct).ConfigureAwait(false);
                return NoeResult<long>.Success(run.LastIngestSeq);
            }

            var processError = await ProcessAsync(state, run, session, providerEvent, ct).ConfigureAwait(false);
            if (processError is not null)
                return NoeResult<long>.Failure(processError);
            Interlocked.Increment(ref _ingested);
            ExecutionEventsTelemetry.EventsIngested.Add(1);
            return NoeResult<long>.Success(run.LastIngestSeq);
        }
        finally
        {
            state.Gate.Release();
        }
    }

    public async ValueTask RecordAttemptAsync(RunAttempt attempt, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(attempt);
        var state = await AcquireThreadAsync(attempt.ThreadId, ct).ConfigureAwait(false);
        try
        {
            // Check ownership under the per-thread gate before mutating the attempt store.
            if (_epochs.IsStale(attempt.ThreadId, attempt.OwnerEpoch))
            {
                _logger.LogDebug("Ignoring stale run attempt {AttemptId} for thread {ThreadId} at epoch {Epoch} (current {Current}).",
                    attempt.AttemptId.Value, attempt.ThreadId.Value, attempt.OwnerEpoch.Value, _epochs.GetCurrent(attempt.ThreadId)?.Value);
                return;
            }

            var existing = await _attempts.GetAsync(attempt.AttemptId, ct).ConfigureAwait(false);
            var record = existing is null ? new RunAttemptRecord(attempt) : existing with { Attempt = attempt };
            var outcome = await _attempts.UpsertAsync(record, ct).ConfigureAwait(false);
            if (outcome is not (RunAttemptUpsertOutcome.Inserted or RunAttemptUpsertOutcome.Updated))
            {
                _logger.LogDebug("Run attempt {AttemptId} upsert was {Outcome}.", attempt.AttemptId.Value, outcome);
                return;
            }

            _epochs.Advance(attempt.ThreadId, attempt.OwnerEpoch);

            var run = state.GetRun(attempt.RunId);
            if (run is null && _pendingStore is not null)
                run = await TryRestoreRunAsync(state, attempt.ThreadId, attempt.RunId, ct).ConfigureAwait(false);

            if (!record.IsTerminal)
            {
                // A new attempt for the run opens a fresh sequence window (retries restart adapter sequences).
                if (run is null || run.Terminal || run.Attempt?.Attempt.AttemptId != attempt.AttemptId)
                {
                    state.Runs.Remove(attempt.RunId);
                    run = state.AddRun(attempt.RunId, attempt.OwnerEpoch);
                }
                run.Attempt = record;
                run.LastActivityAt = _time.GetUtcNow();
                await PersistRunStateAsync(run, ct).ConfigureAwait(false);
                return;
            }

            if (run is { Terminal: false } && run.Attempt?.Attempt.AttemptId == attempt.AttemptId)
            {
                // The kernel ended the attempt (cancel, interrupt): close buffered blocks and record the fact.
                var now = _time.GetUtcNow();
                var frames = new List<JournalFrameDraft>();
                var appends = new List<StreamAppend>();
                CloseBlocks(state, run, attempt.ThreadId, attempt.OwnerEpoch, frames, appends, now);
                run.Attempt = record with
                {
                    ToolCallCount = Math.Max(record.ToolCallCount, run.ToolCalls),
                    CompactionCount = Math.Max(record.CompactionCount, run.Compactions),
                };
                await RecordRunFactAsync(run, attempt.ThreadId, attempt.Generation, now, ct).ConfigureAwait(false);
                await WriteFramesAsync(run, frames, ct).ConfigureAwait(false);
                await PublishAsync(appends, ct).ConfigureAwait(false);
                run.Terminal = true;
                run.LastActivityAt = now;
                await PersistRunStateAsync(run, ct).ConfigureAwait(false);
            }
        }
        finally
        {
            state.Gate.Release();
        }
    }

    public async ValueTask RecordFactAsync(RunFact fact, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(fact);
        await _facts.RecordAsync(fact, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Writes a partial journal frame for every open block whose oldest un-journaled text is at least
    /// <see cref="ExecutionEventsOptions.JournalMaxBlockAge"/> old, retries pending writes and evicts finished runs.
    /// Returns the number of frames written.
    /// </summary>
    public async ValueTask<int> FlushDueAsync(CancellationToken ct = default)
    {
        await _flushGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await FlushDueCoreAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            _flushGate.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (_flushTimer is not null)
            await _flushTimer.DisposeAsync().ConfigureAwait(false);
    }

    public void Dispose() => _flushTimer?.Dispose();

    private async ValueTask<NoeError?> ProcessAsync(ThreadState state, RunState run, ProviderSession session, ProviderEvent e, CancellationToken ct)
    {
        var now = _time.GetUtcNow();
        var threadId = session.ThreadId;
        var epoch = session.OwnerEpoch;
        var frames = new List<JournalFrameDraft>();
        var appends = new List<StreamAppend>();
        (RunStatus Status, FaultKind? Fault, ProviderFailureKind? Failure)? terminal = null;

        await EnsureAttemptAsync(run, session, now, ct).ConfigureAwait(false);

        switch (e)
        {
            case ProviderEvent.TextDelta text:
                OnDelta(state, run, session, e, BlockChannel.Text, text.Text, frames, appends, now);
                break;

            case ProviderEvent.ReasoningDelta reasoning:
                OnDelta(state, run, session, e, BlockChannel.Reasoning, reasoning.Text, frames, appends, now);
                break;

            case ProviderEvent.ToolCallStarted started:
                CloseBlocks(state, run, threadId, epoch, frames, appends, now);
                run.ToolCalls++;
                frames.Add(Frame(run, threadId, epoch, JournalFrameKind.ToolCallStarted, now, started, static (w, s) =>
                {
                    w.WriteString("toolCallId", s.ToolCallId);
                    w.WriteString("toolName", s.ToolName);
                    WriteOptional(w, "parentToolCallId", s.ParentToolCallId);
                    WriteOptional(w, "argumentsJson", s.ArgumentsJson);
                }));
                appends.Add(Append(state, ExecutionStreamKinds.ToolStarted, now, (run.RunId, started), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    w.WriteString("toolCallId", s.started.ToolCallId);
                    w.WriteString("toolName", s.started.ToolName);
                    WriteOptional(w, "parentToolCallId", s.started.ParentToolCallId);
                }));
                break;

            case ProviderEvent.ToolCallCompleted completed:
                CloseBlocks(state, run, threadId, epoch, frames, appends, now);
                frames.Add(Frame(run, threadId, epoch, JournalFrameKind.ToolCallCompleted, now, completed, static (w, s) =>
                {
                    w.WriteString("toolCallId", s.ToolCallId);
                    w.WriteString("outcome", s.Outcome.ToString());
                    WriteOptional(w, "resultSummary", s.ResultSummary);
                }));
                appends.Add(Append(state, ExecutionStreamKinds.ToolCompleted, now, (run.RunId, completed), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    w.WriteString("toolCallId", s.completed.ToolCallId);
                    w.WriteString("outcome", s.completed.Outcome.ToString());
                }));
                break;

            case ProviderEvent.UsageUpdated usage:
                run.Usage = usage.Usage;
                await UpdateAttemptAsync(run, ct).ConfigureAwait(false);
                break;

            case ProviderEvent.CompactionTriggered compaction:
                FlushPartial(run, threadId, epoch, frames, now);
                run.Compactions++;
                frames.Add(Frame(run, threadId, epoch, JournalFrameKind.CompactionTriggered, now, compaction, static (w, s) => WriteCompaction(w, s)));
                appends.Add(Append(state, ExecutionStreamKinds.CompactionTriggered, now, (run.RunId, compaction), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    WriteCompaction(w, s.compaction);
                }));
                break;

            case ProviderEvent.SubagentSpawned spawned:
                FlushPartial(run, threadId, epoch, frames, now);
                frames.Add(Frame(run, threadId, epoch, JournalFrameKind.SubagentSpawned, now, spawned, static (w, s) => WriteSubagent(w, s)));
                appends.Add(Append(state, ExecutionStreamKinds.SubagentSpawned, now, (run.RunId, spawned), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    WriteSubagent(w, s.spawned);
                }));
                break;

            case ProviderEvent.TurnCompleted completed:
            {
                CloseBlocks(state, run, threadId, epoch, frames, appends, now);
                run.Usage = completed.Usage;
                frames.Add(Frame(run, threadId, epoch, JournalFrameKind.TurnCompleted, now, completed, static (w, s) =>
                {
                    w.WriteString("stopReason", s.StopReason.ToString());
                    WriteUsage(w, s.Usage);
                }));
                appends.Add(Append(state, ExecutionStreamKinds.TurnCompleted, now, (run.RunId, completed), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    w.WriteString("stopReason", s.completed.StopReason.ToString());
                    WriteUsage(w, s.completed.Usage);
                }));
                terminal = (RunAttemptLifecycle.StatusOf(completed), null, null);
                break;
            }

            case ProviderEvent.TurnFailed failed:
            {
                CloseBlocks(state, run, threadId, epoch, frames, appends, now);
                frames.Add(Frame(run, threadId, epoch, JournalFrameKind.TurnFailed, now, failed, static (w, s) =>
                {
                    w.WriteString("failure", s.Failure.ToString());
                    w.WriteBoolean("retryable", s.Retryable);
                    w.WriteString("message", s.Message);
                }));
                string message = Truncate(failed.Message, _options.MaxStreamFailureMessageChars);
                appends.Add(Append(state, ExecutionStreamKinds.TurnFailed, now, (run.RunId, failed, message), static (w, s) =>
                {
                    w.WriteString("runId", s.RunId.Value);
                    w.WriteString("failure", s.failed.Failure.ToString());
                    w.WriteBoolean("retryable", s.failed.Retryable);
                    w.WriteString("message", s.message);
                }));
                var status = failed.Failure == ProviderFailureKind.Cancelled ? RunStatus.Cancelled : RunStatus.Failed;
                terminal = (status, RunAttemptLifecycle.FaultOf(failed.Failure), failed.Failure);
                break;
            }

            default:
                // Heartbeat and RawDiagnostic: liveness only, never journaled, rendered or used for decisions.
                break;
        }

        FlushAged(run, threadId, epoch, frames, now);

        if (frames.Count > 0)
            run.Unwritten.AddRange(frames);

        ExecutionPendingTerminalState? terminalState = terminal is { } end
            ? new ExecutionPendingTerminalState(end.Status, end.Fault, end.Failure, run.Usage, run.ToolCalls, run.Compactions, session.Generation)
            : null;

        // Establish and persist retryable pending state BEFORE running fallible attempt finish,
        // fact recording, effect planning, journal append, or effect enqueue. Terminal is only
        // marked true after the pending terminal event is fully persisted and drained.
        var pending = new PendingEvent(
            run.Attempt?.Attempt.AttemptId,
            e.Sequence,
            Interlocked.Increment(ref _ingestSeq),
            now,
            terminalState,
            appends,
            [])
        {
            Completed = ProcessingStages.Built,
            Session = session,
            Event = e,
        };
        run.Pending = pending;
        await PersistRunStateAsync(run, ct).ConfigureAwait(false);

        return await CompletePendingAsync(run, pending, session, e, ct).ConfigureAwait(false);
    }

    private async ValueTask<NoeError?> CompletePendingAsync(
        RunState run,
        PendingEvent pending,
        ProviderSession? session,
        ProviderEvent? providerEvent,
        CancellationToken ct)
    {
        if (_planner is not null
            && !pending.Completed.HasFlag(ProcessingStages.EffectsPrepared)
            && (session is null || providerEvent is null))
        {
            return new NoeError(
                NoeErrorCode.Conflict,
                $"Pending event sequence {pending.Sequence} for run {run.RunId} requires redelivery before effects can be planned.");
        }

        if (!pending.Completed.HasFlag(ProcessingStages.AttemptFinished))
        {
            if (pending.Terminal is { } term)
            {
                run.Usage = term.Usage;
                run.ToolCalls = Math.Max(run.ToolCalls, term.ToolCallCount);
                run.Compactions = Math.Max(run.Compactions, term.CompactionCount);
                await FinishAttemptAsync(run, term.Status, term.Fault, term.FailureKind, pending.OccurredAt, ct).ConfigureAwait(false);
            }
            pending.Completed |= ProcessingStages.AttemptFinished;
            await PersistRunStateAsync(run, ct).ConfigureAwait(false);
        }

        if (!pending.Completed.HasFlag(ProcessingStages.FactRecorded))
        {
            if (pending.Terminal is { } term)
                await RecordRunFactAsync(run, run.ThreadId, term.Generation, pending.OccurredAt, ct).ConfigureAwait(false);
            pending.Completed |= ProcessingStages.FactRecorded;
            await PersistRunStateAsync(run, ct).ConfigureAwait(false);
        }

        if (!pending.Completed.HasFlag(ProcessingStages.EffectsPrepared))
        {
            if (_planner is not null && session is not null && providerEvent is not null)
            {
                pending.PlannedEffects = PreparePlannedEffects(
                    _planner.Plan(session, providerEvent),
                    pending.AttemptId ?? run.Attempt?.Attempt.AttemptId,
                    run.RunId,
                    run.OwnerEpoch,
                    pending.Sequence);
            }
            pending.Completed |= ProcessingStages.EffectsPrepared;
            await PersistRunStateAsync(run, ct).ConfigureAwait(false);
        }

        if (!pending.Completed.HasFlag(ProcessingStages.Journaled))
        {
            await WriteFramesAsync(run, [], ct).ConfigureAwait(false);
            pending.Completed |= ProcessingStages.Journaled;
            await PersistRunStateAsync(run, ct).ConfigureAwait(false);
        }

        if (!pending.Completed.HasFlag(ProcessingStages.Published))
        {
            await PublishPendingAsync(pending, ct).ConfigureAwait(false);
            pending.Completed |= ProcessingStages.Published;
            await PersistRunStateAsync(run, ct).ConfigureAwait(false);
        }

        if (!pending.Completed.HasFlag(ProcessingStages.EffectsPlanned))
        {
            var enqueueError = await EnqueuePendingEffectsAsync(run, pending, ct).ConfigureAwait(false);
            if (enqueueError is not null)
                return enqueueError;
            pending.Completed |= ProcessingStages.EffectsPlanned;
        }

        run.LastSequence = pending.Sequence;
        run.LastIngestSeq = pending.IngestSeq;
        if (pending.Terminal is not null)
            run.Terminal = true;
        run.Pending = null;
        await PersistRunStateAsync(run, ct).ConfigureAwait(false);
        return null;
    }

    private void OnDelta(ThreadState state, RunState run, ProviderSession session, ProviderEvent e, BlockChannel channel, string text,
        List<JournalFrameDraft> frames, List<StreamAppend> appends, DateTimeOffset now)
    {
        var block = run.Channel(channel);
        block.OpenIndex ??= state.NextBlockIndex++;
        long deltaBlock = block.OpenIndex.Value;

        var completed = run.Scratch;
        completed.Clear();
        block.Splitter.Append(text, completed);
        if (channel == BlockChannel.Text)
            run.TextChars += text.Length;
        else
            run.ReasoningChars += text.Length;

        if (_focus.HasFocusedViewer(session.ThreadId))
        {
            Interlocked.Increment(ref _deltasPublished);
            appends.Add(Append(state, ExecutionStreamKinds.TokenDelta, now, (run.RunId, e.Sequence, channel, deltaBlock, text), static (w, s) =>
            {
                w.WriteString("runId", s.RunId.Value);
                w.WriteNumber("seq", s.Sequence);
                w.WriteString("channel", ChannelName(s.channel));
                w.WriteNumber("block", s.deltaBlock);
                w.WriteString("text", s.text);
            }));
        }
        else
        {
            Interlocked.Increment(ref _deltasSuppressed);
            ExecutionEventsTelemetry.TokenDeltasSuppressed.Add(1);
            if (state.LastStatusAt is not { } last || now - last >= _options.EffectiveStatusInterval)
            {
                state.LastStatusAt = now;
                Interlocked.Increment(ref _statusPublished);
                appends.Add(Append(state, ExecutionStreamKinds.Status, now, run, static (w, r) =>
                {
                    w.WriteString("runId", r.RunId.Value);
                    w.WriteString("state", "streaming");
                    w.WriteNumber("textChars", r.TextChars);
                    w.WriteNumber("reasoningChars", r.ReasoningChars);
                    w.WriteNumber("toolCalls", r.ToolCalls);
                    w.WriteNumber("tokens", r.Usage.Total);
                }));
            }
        }

        foreach (var done in completed)
            EmitFinalBlock(state, run, session.ThreadId, session.OwnerEpoch, channel, done, frames, appends, now);

        if (completed.Count > 0)
            block.BufferedSince = block.Splitter.UnjournaledLength > 0 ? now : null;
        else if (block.BufferedSince is null && block.Splitter.UnjournaledLength > 0)
            block.BufferedSince = now;
        if (block.Splitter.HasPending)
            block.OpenIndex ??= state.NextBlockIndex++;
    }

    private void EmitFinalBlock(ThreadState state, RunState run, ThreadId threadId, OwnerEpoch epoch, BlockChannel channel, CompletedBlock done,
        List<JournalFrameDraft> frames, List<StreamAppend> appends, DateTimeOffset now)
    {
        var block = run.Channel(channel);
        long index = block.OpenIndex ?? state.NextBlockIndex++;
        block.OpenIndex = null;
        Interlocked.Increment(ref _blocksFinalized);
        frames.Add(BlockFrame(run, threadId, epoch, channel, index, done.UnjournaledText, final: true, done.IsContinuation, now));
        appends.Add(Append(state, ExecutionStreamKinds.BlockFinal, now, (run.RunId, channel, index, done.Text), static (w, s) =>
        {
            w.WriteString("runId", s.RunId.Value);
            w.WriteString("channel", ChannelName(s.channel));
            w.WriteNumber("block", s.index);
            w.WriteString("text", s.Text);
        }));
    }

    private void CloseBlocks(ThreadState state, RunState run, ThreadId threadId, OwnerEpoch epoch, List<JournalFrameDraft> frames,
        List<StreamAppend> appends, DateTimeOffset now)
    {
        foreach (var channel in BlockChannels)
        {
            var block = run.Channel(channel);
            if (block.Splitter.Close() is { } done)
                EmitFinalBlock(state, run, threadId, epoch, channel, done, frames, appends, now);
            block.OpenIndex = null;
            block.BufferedSince = null;
        }
    }

    /// <summary>Journals open blocks as partial frames (keeps journal order ahead of a structural frame).</summary>
    private static void FlushPartial(RunState run, ThreadId threadId, OwnerEpoch epoch, List<JournalFrameDraft> frames, DateTimeOffset now)
    {
        foreach (var channel in BlockChannels)
        {
            var block = run.Channel(channel);
            string text = block.Splitter.TakeUnjournaled();
            block.BufferedSince = null;
            if (text.Length > 0)
                frames.Add(BlockFrame(run, threadId, epoch, channel, block.OpenIndex ?? -1, text, final: false, continuation: true, now));
        }
    }

    private void FlushAged(RunState run, ThreadId threadId, OwnerEpoch epoch, List<JournalFrameDraft> frames, DateTimeOffset now)
    {
        foreach (var channel in BlockChannels)
        {
            var block = run.Channel(channel);
            if (block.BufferedSince is not { } since || now - since < _options.JournalMaxBlockAge)
                continue;
            string text = block.Splitter.TakeUnjournaled();
            block.BufferedSince = null;
            if (text.Length > 0)
                frames.Add(BlockFrame(run, threadId, epoch, channel, block.OpenIndex ?? -1, text, final: false, continuation: true, now));
        }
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

    private async ValueTask WriteFramesAsync(RunState run, List<JournalFrameDraft> frames, CancellationToken ct)
    {
        if (_journal is null)
            return;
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

    private async ValueTask PublishAsync(List<StreamAppend> appends, CancellationToken ct)
    {
        if (_stream is null || appends.Count == 0)
            return;
        foreach (var append in appends)
        {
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
            var append = pending.PendingAppends[pending.NextAppendIndex];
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
            pending.NextAppendIndex++;
        }
    }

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

    private void OnFlushTimer()
    {
        if (!_flushGate.Wait(0))
            return;
        _ = RunTimerFlushAsync();
    }

    private async Task RunTimerFlushAsync()
    {
        try
        {
            await FlushDueCoreAsync(CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Background journal flush failed; it is retried on the next tick.");
        }
        finally
        {
            _flushGate.Release();
        }
    }

    private async ValueTask<int> FlushDueCoreAsync(CancellationToken ct)
    {
        int written = 0;
        foreach (var (threadId, state) in _threads)
        {
            await state.Gate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (state.Removed)
                    continue;
                var now = _time.GetUtcNow();
                foreach (var run in state.Runs.Values)
                {
                    if (run.Terminal && run.Unwritten.Count == 0)
                        continue;
                    var frames = new List<JournalFrameDraft>();
                    if (!run.Terminal)
                        FlushAged(run, threadId, run.OwnerEpoch, frames, now);
                    int pending = frames.Count + run.Unwritten.Count;
                    if (pending == 0)
                        continue;
                    await WriteFramesAsync(run, frames, ct).ConfigureAwait(false);
                    if (run.Pending is { } pendingEvent && !pendingEvent.Completed.HasFlag(ProcessingStages.Journaled))
                    {
                        pendingEvent.Completed |= ProcessingStages.Journaled;
                        await PersistRunStateAsync(run, ct).ConfigureAwait(false);
                    }
                    written += _journal is null ? 0 : pending;
                }

                Evict(state, now);
                if (state.Runs.Count == 0)
                {
                    state.Removed = true;
                    _threads.TryRemove(new KeyValuePair<ThreadId, ThreadState>(threadId, state));
                }
            }
            finally
            {
                state.Gate.Release();
            }
        }
        return written;
    }

    private void Evict(ThreadState state, DateTimeOffset now)
    {
        var finished = state.Runs.Values
            .Where(static r => r.Terminal && r.Unwritten.Count == 0 && r.Pending is null)
            .OrderByDescending(static r => r.LastActivityAt)
            .ToList();
        for (int i = 0; i < finished.Count; i++)
        {
            var run = finished[i];
            if (i >= _options.MaxTerminalRunsPerThread || now - run.LastActivityAt >= _options.TerminalRunRetention)
            {
                state.Runs.Remove(run.RunId);
                _descriptors.TryRemove(run.RunId, out _);
            }
        }
    }

    private async ValueTask<ThreadState> AcquireThreadAsync(ThreadId threadId, CancellationToken ct)
    {
        while (true)
        {
            var state = _threads.GetOrAdd(threadId, static id => new ThreadState(id));
            await state.Gate.WaitAsync(ct).ConfigureAwait(false);
            if (!state.Removed)
                return state;
            state.Gate.Release();
        }
    }

    private StreamAppend Append<TState>(ThreadState state, string kind, DateTimeOffset now, TState payloadState, Action<Utf8JsonWriter, TState> write)
    {
        var scope = _scopes?.Resolve(state.ThreadId);
        return new StreamAppend(state.Topic, scope?.WorkspaceId ?? _options.EffectiveFallbackWorkspace, kind,
            JsonBuffer.Build(payloadState, write), now, scope?.ProjectId, state.ThreadId);
    }

    private static JournalFrameDraft Frame<TState>(RunState run, ThreadId threadId, OwnerEpoch epoch, JournalFrameKind kind, DateTimeOffset now,
        TState state, Action<Utf8JsonWriter, TState> write) =>
        new(threadId, epoch, run.RunId, run.Attempt?.Attempt.AttemptId, kind, JsonBuffer.Build(state, write), now);

    private static JournalFrameDraft BlockFrame(RunState run, ThreadId threadId, OwnerEpoch epoch, BlockChannel channel, long index, string text,
        bool final, bool continuation, DateTimeOffset now) =>
        Frame(run, threadId, epoch, channel == BlockChannel.Text ? JournalFrameKind.TextBlock : JournalFrameKind.ReasoningBlock, now,
            (channel, index, text, final, continuation), static (w, s) =>
            {
                w.WriteString("channel", ChannelName(s.channel));
                w.WriteNumber("block", s.index);
                w.WriteBoolean("final", s.final);
                w.WriteBoolean("continuation", s.continuation);
                w.WriteString("text", s.text);
            });

    private NoeResult<long> StaleOwner(ThreadId threadId, OwnerEpoch epoch) =>
        Reject(ref _staleRejected, NoeErrorCode.StaleEpoch,
            $"Thread {threadId} is owned at epoch {_epochs.GetCurrent(threadId)}; events from epoch {epoch} are stale.");

    private static NoeResult<long> Reject(ref long counter, NoeErrorCode code, string message)
    {
        Interlocked.Increment(ref counter);
        ExecutionEventsTelemetry.EventsRejected.Add(1, ExecutionEventsTelemetry.Of("code", code.ToString()));
        return NoeResult<long>.Failure(code, message);
    }

    private static void WriteOptional(Utf8JsonWriter writer, string name, string? value)
    {
        if (value is not null)
            writer.WriteString(name, value);
    }

    private static void WriteUsage(Utf8JsonWriter writer, TokenUsage usage)
    {
        writer.WriteStartObject("usage");
        writer.WriteNumber("input", usage.Input);
        writer.WriteNumber("output", usage.Output);
        writer.WriteNumber("cacheRead", usage.CacheRead);
        writer.WriteNumber("cacheWrite", usage.CacheWrite);
        writer.WriteNumber("reasoning", usage.Reasoning);
        writer.WriteNumber("costUsd", usage.CostUsd);
        writer.WriteEndObject();
    }

    private static void WriteCompaction(Utf8JsonWriter writer, ProviderEvent.CompactionTriggered compaction)
    {
        writer.WriteString("mode", compaction.Mode.ToString());
        writer.WriteString("trigger", compaction.Trigger.ToString());
        if (compaction.TokensBefore is { } tokens)
            writer.WriteNumber("tokensBefore", tokens);
    }

    private static void WriteSubagent(Utf8JsonWriter writer, ProviderEvent.SubagentSpawned spawned)
    {
        writer.WriteString("childSessionId", spawned.ChildSessionId.Value);
        if (spawned.ChildThreadId is { } child)
            writer.WriteString("childThreadId", child.Value);
        WriteOptional(writer, "name", spawned.Name);
    }

    private static string Truncate(string value, int max) => value.Length <= max ? value : value[..Math.Max(0, max)];

    private static string ChannelName(BlockChannel channel) => channel == BlockChannel.Text ? "text" : "reasoning";

    private static readonly BlockChannel[] BlockChannels = [BlockChannel.Reasoning, BlockChannel.Text];

    private enum BlockChannel { Text, Reasoning }

    private sealed class ThreadState(ThreadId threadId)
    {
        public ThreadId ThreadId { get; } = threadId;
        public TopicKey Topic { get; } = ExecutionStreamKinds.ThreadTopic(threadId);
        public SemaphoreSlim Gate { get; } = new(1, 1);
        public Dictionary<RunId, RunState> Runs { get; } = [];
        public DateTimeOffset? LastStatusAt { get; set; }
        public long NextBlockIndex { get; set; }
        public bool Removed { get; set; }

        public RunState? GetRun(RunId runId) => Runs.GetValueOrDefault(runId);

        public RunState AddRun(RunId runId, OwnerEpoch epoch)
        {
            var run = new RunState(ThreadId, runId, epoch);
            Runs[runId] = run;
            return run;
        }
    }

    private sealed class BlockState
    {
        public MarkdownBlockSplitter Splitter { get; } = new();
        public long? OpenIndex { get; set; }
        public DateTimeOffset? BufferedSince { get; set; }
    }

    [Flags]
    private enum ProcessingStages
    {
        None = 0,
        Built = 1 << 0,
        AttemptFinished = 1 << 1,
        FactRecorded = 1 << 2,
        EffectsPrepared = 1 << 3,
        Journaled = 1 << 4,
        Published = 1 << 5,
        EffectsPlanned = 1 << 6,
    }

    private sealed class PendingEvent(
        RunAttemptId? attemptId,
        long sequence,
        long ingestSeq,
        DateTimeOffset occurredAt,
        ExecutionPendingTerminalState? terminal,
        List<StreamAppend> pendingAppends,
        IReadOnlyList<OutboxEffectRequest> plannedEffects)
    {
        public RunAttemptId? AttemptId { get; } = attemptId;
        public long Sequence { get; } = sequence;
        public long IngestSeq { get; } = ingestSeq;
        public DateTimeOffset OccurredAt { get; } = occurredAt;
        public ExecutionPendingTerminalState? Terminal { get; } = terminal;
        public ProcessingStages Completed { get; set; }
        public List<StreamAppend> PendingAppends { get; } = pendingAppends;
        public int NextAppendIndex { get; set; }
        public IReadOnlyList<OutboxEffectRequest> PlannedEffects { get; set; } = plannedEffects;
        public int NextEffectIndex { get; set; }
        public ProviderSession? Session { get; set; }
        public ProviderEvent? Event { get; set; }
    }

    private sealed class RunState(ThreadId threadId, RunId runId, OwnerEpoch ownerEpoch)
    {
        private readonly BlockState _text = new();
        private readonly BlockState _reasoning = new();

        public ThreadId ThreadId { get; } = threadId;
        public RunId RunId { get; } = runId;
        public OwnerEpoch OwnerEpoch { get; } = ownerEpoch;
        public long LastSequence { get; set; } = -1;
        public long LastIngestSeq { get; set; }
        public DateTimeOffset LastActivityAt { get; set; }
        public RunAttemptRecord? Attempt { get; set; }
        public PendingEvent? Pending { get; set; }
        public bool Terminal { get; set; }
        public TokenUsage Usage { get; set; }
        public int ToolCalls { get; set; }
        public int Compactions { get; set; }
        public long TextChars { get; set; }
        public long ReasoningChars { get; set; }
        public List<CompletedBlock> Scratch { get; } = [];
        public List<JournalFrameDraft> Unwritten { get; } = [];

        public BlockState Channel(BlockChannel channel) => channel == BlockChannel.Text ? _text : _reasoning;
    }
}
