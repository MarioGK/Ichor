using System.Text.Json.Nodes;

namespace Noe.Events.Replay;

/// <summary>How a call proceeds after <see cref="CallSession.BeginAsync"/>.</summary>
public enum CallDisposition
{
    /// <summary>First execution: the <c>started</c> row is written; run the host operation now.</summary>
    Execute,

    /// <summary>A resumable call left <c>started</c> by a crash: re-attach to the in-flight operation.</summary>
    Reattach,

    /// <summary>The recorded result is returned; the host operation is not run again.</summary>
    Replayed,

    /// <summary>The recorded failure is reproduced; the host operation is not run again.</summary>
    ReplayedFailure,

    /// <summary>An <c>events.waitFor</c> whose event has not arrived yet: suspend again.</summary>
    StillWaiting,
}

/// <summary>A request to begin one durable call.</summary>
public sealed record CallRequest(string Operation, string StepKey, string? ItemKey, JsonObject Arguments, bool Resumable);

/// <summary>The outcome of <see cref="CallSession.BeginAsync"/>.</summary>
public sealed record CallTicket(CallIdentity Identity, CallDisposition Disposition, CallRecord Record)
{
    public string? ResultJson => Record.ResultJson;
}

/// <summary>
/// The durable call ledger (plan §16.5, Astra B10). It separates <see cref="CallIdentity"/> (where a call is) from
/// <see cref="StoredValidation"/> (what it must still be on replay), rejects duplicate live identities, raises
/// <see cref="ReplayDivergenceException"/> on a changed replay, and distinguishes resumable from non-resumable calls.
/// </summary>
public sealed class DurableCallLedger(ICallStore store, TimeProvider? timeProvider = null)
{
    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;

    public ICallStore Store { get; } = store ?? throw new ArgumentNullException(nameof(store));

    /// <summary>Open the call session of one execution attempt of a handler run.</summary>
    public CallSession OpenSession(string handlerRunId, string scriptDigest, int attempt)
    {
        ArgumentException.ThrowIfNullOrEmpty(handlerRunId);
        ArgumentException.ThrowIfNullOrEmpty(scriptDigest);
        ArgumentOutOfRangeException.ThrowIfLessThan(attempt, 1);
        return new CallSession(this, handlerRunId, scriptDigest, attempt);
    }

    /// <summary>
    /// Record the outcome of a persisted <c>events.waitFor</c> (the awaited event or the timeout). The run then resumes by
    /// replaying its callback, which reads this result.
    /// </summary>
    public async ValueTask<bool> ResolveWaitAsync(string handlerRunId, string stepKey, string? itemKey, JsonNode? result, CancellationToken cancellationToken = default)
    {
        var identity = CallIdentity.Compute(handlerRunId, stepKey, itemKey);
        var record = await Store.GetAsync(identity, cancellationToken).ConfigureAwait(false);
        if (record is not { State: CallState.Waiting })
        {
            return false;
        }

        await Store.UpdateAsync(
            record with { State = CallState.Done, ResultJson = Hashing.CanonicalJson(result), CompletedAtMs = NowMs() },
            cancellationToken).ConfigureAwait(false);
        return true;
    }

    internal long NowMs() => _time.GetUtcNow().ToUnixTimeMilliseconds();
}

/// <summary>The calls of one execution attempt. Duplicate identities within an attempt are rejected.</summary>
public sealed class CallSession
{
    private readonly DurableCallLedger _ledger;
    private readonly Lock _gate = new();
    private readonly HashSet<CallIdentity> _seen = [];

    internal CallSession(DurableCallLedger ledger, string handlerRunId, string scriptDigest, int attempt)
    {
        _ledger = ledger;
        HandlerRunId = handlerRunId;
        ScriptDigest = scriptDigest;
        Attempt = attempt;
    }

    public string HandlerRunId { get; }

    public string ScriptDigest { get; }

    public int Attempt { get; }

    /// <summary>
    /// Begin a call: compute its identity, reject a duplicate live identity, and either write the <c>started</c> row
    /// (first execution) or validate it against the recorded call (replay).
    /// </summary>
    /// <exception cref="DuplicateStepKeyException">The identity was already used in this attempt.</exception>
    /// <exception cref="ReplayDivergenceException">The recorded call has a different operation, argument or script digest.</exception>
    /// <exception cref="CallInterruptedException">A non-resumable call was left in flight by a crash.</exception>
    public async ValueTask<CallTicket> BeginAsync(CallRequest request, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var identity = CallIdentity.Compute(HandlerRunId, request.StepKey, request.ItemKey);
        lock (_gate)
        {
            if (!_seen.Add(identity))
            {
                throw new DuplicateStepKeyException(identity, request.StepKey, request.ItemKey);
            }
        }

        var validation = new StoredValidation(request.Operation, Hashing.CanonicalArgumentDigest(request.Arguments), ScriptDigest);
        var store = _ledger.Store;
        var existing = await store.GetAsync(identity, cancellationToken).ConfigureAwait(false);
        if (existing is null)
        {
            var record = new CallRecord
            {
                Identity = identity,
                HandlerRunId = HandlerRunId,
                StepKey = request.StepKey,
                ItemKey = request.ItemKey,
                Validation = validation,
                State = CallState.Started,
                Resumable = request.Resumable,
                Attempt = Attempt,
                StartedAtMs = _ledger.NowMs(),
            };
            if (await store.TryInsertAsync(record, cancellationToken).ConfigureAwait(false))
            {
                return new CallTicket(identity, CallDisposition.Execute, record);
            }

            existing = await store.GetAsync(identity, cancellationToken).ConfigureAwait(false)
                ?? throw new InvalidOperationException($"Call {identity} vanished during insert.");
        }

        if (!existing.Validation.Equals(validation))
        {
            throw new ReplayDivergenceException(identity, request.StepKey, request.ItemKey, existing.Validation, validation);
        }

        return existing.State switch
        {
            CallState.Done => new CallTicket(identity, CallDisposition.Replayed, existing),
            CallState.Failed => new CallTicket(identity, CallDisposition.ReplayedFailure, existing),
            CallState.Waiting => new CallTicket(identity, CallDisposition.StillWaiting, existing),
            CallState.Started when existing.Resumable => new CallTicket(identity, CallDisposition.Reattach, existing),
            _ => throw new CallInterruptedException(identity, existing.Validation.Operation, existing.StepKey),
        };
    }

    /// <summary>Record a completed call.</summary>
    public async ValueTask<CallRecord> CompleteAsync(CallTicket ticket, string? resultJson, CancellationToken cancellationToken = default)
    {
        var record = ticket.Record with { State = CallState.Done, ResultJson = resultJson, CompletedAtMs = _ledger.NowMs() };
        await _ledger.Store.UpdateAsync(record, cancellationToken).ConfigureAwait(false);
        return record;
    }

    /// <summary>Record a failed call; replays reproduce the failure.</summary>
    public async ValueTask<CallRecord> FailAsync(CallTicket ticket, string error, CancellationToken cancellationToken = default)
    {
        var record = ticket.Record with { State = CallState.Failed, Error = error, CompletedAtMs = _ledger.NowMs() };
        await _ledger.Store.UpdateAsync(record, cancellationToken).ConfigureAwait(false);
        return record;
    }

    /// <summary>Persist an <c>events.waitFor</c> subscription; the caller then disposes the engine.</summary>
    public async ValueTask<CallRecord> SuspendAsync(CallTicket ticket, WaitSubscriptionSpec spec, CancellationToken cancellationToken = default)
    {
        var record = ticket.Record with { State = CallState.Waiting, Wait = spec };
        await _ledger.Store.UpdateAsync(record, cancellationToken).ConfigureAwait(false);
        return record;
    }
}
