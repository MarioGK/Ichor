using System.Collections.Concurrent;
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
public sealed partial class ExecutionEventSink : IExecutionEventSink, IAsyncDisposable, IDisposable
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
    private readonly Lock _disposeLock = new();
    private readonly ITimer? _flushTimer;
    private Task _activeTimerFlush = Task.CompletedTask;
    private int _activeFlushCount;
    private long _ingestSeq;
    private bool _disposed;
    private int _flushGateDisposed;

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
            ReleaseThread(state);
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
                List<JournalFrameDraft>? frames = null;
                StreamAppend? singleAppend = null;
                List<StreamAppend>? extraAppends = null;
                CloseBlocks(state, run, attempt.ThreadId, attempt.OwnerEpoch, ref frames, ref singleAppend, ref extraAppends, now);
                run.Attempt = record with
                {
                    ToolCallCount = Math.Max(record.ToolCallCount, run.ToolCalls),
                    CompactionCount = Math.Max(record.CompactionCount, run.Compactions),
                };
                await RecordRunFactAsync(run, attempt.ThreadId, attempt.Generation, now, ct).ConfigureAwait(false);
                await WriteFramesAsync(run, frames, ct).ConfigureAwait(false);
                await PublishCollectedAsync(singleAppend, extraAppends, ct).ConfigureAwait(false);
                run.Terminal = true;
                run.LastActivityAt = now;
                await PersistRunStateAsync(run, ct).ConfigureAwait(false);
            }
        }
        finally
        {
            ReleaseThread(state);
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
        lock (_disposeLock)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            _activeFlushCount++;
        }

        bool gateAcquired = false;
        try
        {
            await _flushGate.WaitAsync(ct).ConfigureAwait(false);
            gateAcquired = true;
            return await FlushDueCoreAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            if (gateAcquired)
                _flushGate.Release();

            ReleaseFlushUser();
        }
    }

    public async ValueTask DisposeAsync()
    {
        Task activeFlush;
        lock (_disposeLock)
        {
            if (_disposed)
                return;
            _disposed = true;
            activeFlush = _activeTimerFlush;
        }

        if (_flushTimer is not null)
            await _flushTimer.DisposeAsync().ConfigureAwait(false);

        try
        {
            await activeFlush.ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            // Background timer flush already logs non-fatal errors.
        }

        bool canDisposeGateNow;
        lock (_disposeLock)
        {
            canDisposeGateNow = _activeFlushCount == 0;
        }

        if (canDisposeGateNow)
            DisposeFlushGateOnce();

        DisposeThreadStates();
    }

    public void Dispose()
    {
        bool canDisposeGateNow;
        lock (_disposeLock)
        {
            if (_disposed)
                return;
            _disposed = true;
            canDisposeGateNow = _activeFlushCount == 0;
        }

        _flushTimer?.Dispose();

        // Only dispose _flushGate immediately if no flush (manual or timer) currently holds or awaits it;
        // otherwise the last active flush disposes it in finally after releasing the gate.
        if (canDisposeGateNow)
            DisposeFlushGateOnce();

        DisposeThreadStates();
    }

    private void ReleaseFlushUser()
    {
        bool shouldDisposeGate;
        lock (_disposeLock)
        {
            _activeFlushCount--;
            shouldDisposeGate = _disposed && _activeFlushCount == 0;
        }

        if (shouldDisposeGate)
            DisposeFlushGateOnce();
    }

    private void DisposeFlushGateOnce()
    {
        if (Interlocked.Exchange(ref _flushGateDisposed, 1) == 0)
            _flushGate.Dispose();
    }

    private void DisposeThreadStates()
    {
        foreach (var (threadId, state) in _threads)
        {
            if (_threads.TryRemove(new KeyValuePair<ThreadId, ThreadState>(threadId, state)))
            {
                state.Removed = true;
                state.ReleaseRef();
            }
        }
    }

    private void OnFlushTimer()
    {
        lock (_disposeLock)
        {
            if (_disposed)
                return;
            if (!_flushGate.Wait(0))
                return;
            _activeFlushCount++;
            _activeTimerFlush = RunTimerFlushAsync();
        }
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
            ReleaseFlushUser();
        }
    }

    private async ValueTask<int> FlushDueCoreAsync(CancellationToken ct)
    {
        int written = 0;
        foreach (var (threadId, state) in _threads)
        {
            if (!state.TryAddRef())
                continue;

            try
            {
                await state.Gate.WaitAsync(ct).ConfigureAwait(false);
                bool evicted = false;
                try
                {
                    if (state.Removed)
                        continue;
                    var now = _time.GetUtcNow();
                    foreach (var run in state.Runs.Values)
                    {
                        if (run.Terminal && run.Unwritten.Count == 0)
                            continue;
                        List<JournalFrameDraft>? frames = null;
                        if (!run.Terminal)
                            FlushAged(run, threadId, run.OwnerEpoch, ref frames, now);
                        int pending = (frames?.Count ?? 0) + run.Unwritten.Count;
                        if (pending == 0)
                            continue;
                        await WriteFramesAsync(run, frames, ct).ConfigureAwait(false);
                        if (run.Pending is { } pendingEvent && !pendingEvent.Completed.HasFlag(ProcessingStages.Journaled))
                            pendingEvent.Completed |= ProcessingStages.Journaled;
                        await PersistRunStateAsync(run, ct).ConfigureAwait(false);
                        written += _journal is null ? 0 : pending;
                    }

                    Evict(state, now);
                    if (state.Runs.Count == 0)
                    {
                        state.Removed = true;
                        evicted = _threads.TryRemove(new KeyValuePair<ThreadId, ThreadState>(threadId, state));
                    }
                }
                finally
                {
                    state.Gate.Release();
                }

                if (evicted)
                    state.ReleaseRef();
            }
            finally
            {
                state.ReleaseRef();
            }
        }
        return written;
    }

    private void Evict(ThreadState state, DateTimeOffset now)
    {
        List<RunState>? finished = null;
        foreach (var run in state.Runs.Values)
        {
            if (run.Terminal && run.Unwritten.Count == 0 && run.Pending is null)
            {
                finished ??= [];
                finished.Add(run);
            }
        }

        if (finished is null)
            return;

        if (finished.Count > 1)
            finished.Sort(static (left, right) => right.LastActivityAt.CompareTo(left.LastActivityAt));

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
            if (!state.TryAddRef())
            {
                _threads.TryRemove(new KeyValuePair<ThreadId, ThreadState>(threadId, state));
                continue;
            }

            try
            {
                await state.Gate.WaitAsync(ct).ConfigureAwait(false);
            }
            catch
            {
                state.ReleaseRef();
                throw;
            }

            if (!state.Removed)
                return state;

            state.Gate.Release();
            state.ReleaseRef();
        }
    }

    private static void ReleaseThread(ThreadState state)
    {
        state.Gate.Release();
        state.ReleaseRef();
    }
}
