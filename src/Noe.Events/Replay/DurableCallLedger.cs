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
    public CallSession OpenSession(
        string handlerRunId,
        string scriptDigest,
        int attempt,
        string? handlerVersion = null,
        string? manifestDigest = null,
        string? policyDigest = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(handlerRunId);
        ArgumentException.ThrowIfNullOrEmpty(scriptDigest);
        ArgumentOutOfRangeException.ThrowIfLessThan(attempt, 1);
        var header = new PinnedRunVersion(handlerRunId, scriptDigest, handlerVersion, manifestDigest, policyDigest);
        return new CallSession(this, header, attempt);
    }

    /// <summary>
    /// Open and atomically pin/validate the call session of one execution attempt of a handler run before any host call
    /// is accepted or dispatched (RMERGE-H9).
    /// </summary>
    /// <exception cref="ReplayDivergenceException">The run's pinned script, handler version, manifest or policy digest changed.</exception>
    public async ValueTask<CallSession> OpenSessionAsync(
        string handlerRunId,
        string scriptDigest,
        int attempt,
        string? handlerVersion = null,
        string? manifestDigest = null,
        string? policyDigest = null,
        CancellationToken cancellationToken = default)
    {
        var session = OpenSession(handlerRunId, scriptDigest, attempt, handlerVersion, manifestDigest, policyDigest);
        await session.EnsurePinnedAsync(cancellationToken).ConfigureAwait(false);
        return session;
    }

    /// <summary>
    /// Atomically record the outcome of a persisted <c>events.waitFor</c> (the awaited event or the timeout).
    /// Only records currently in <see cref="CallState.Waiting"/> transition to <see cref="CallState.Done"/>; concurrent
    /// completions return <c>false</c> without overwriting the winning result (RMERGE-M6).
    /// </summary>
    public ValueTask<bool> ResolveWaitAsync(string handlerRunId, string stepKey, string? itemKey, JsonNode? result, CancellationToken cancellationToken = default)
    {
        var identity = CallIdentity.Compute(handlerRunId, stepKey, itemKey);
        return Store.TryCompleteWaitingAsync(identity, Hashing.CanonicalJson(result), NowMs(), cancellationToken);
    }

    internal long NowMs() => _time.GetUtcNow().ToUnixTimeMilliseconds();
}

/// <summary>The calls of one execution attempt. Duplicate identities within an attempt are rejected.</summary>
public sealed class CallSession
{
    private readonly DurableCallLedger _ledger;
    private readonly Lock _gate = new();
    private readonly HashSet<CallIdentity> _seen = [];
    private volatile bool _pinnedValidated;

    internal CallSession(DurableCallLedger ledger, PinnedRunVersion runVersion, int attempt)
    {
        _ledger = ledger;
        RunVersion = runVersion;
        Attempt = attempt;
    }

    public PinnedRunVersion RunVersion { get; }

    public string HandlerRunId => RunVersion.HandlerRunId;

    public string ScriptDigest => RunVersion.ScriptDigest;

    public string? HandlerVersion => RunVersion.HandlerVersion;

    public string? ManifestDigest => RunVersion.ManifestDigest;

    public string? PolicyDigest => RunVersion.PolicyDigest;

    public int Attempt { get; }

    /// <summary>
    /// Atomically persists or validates the run's pinned version header against the store before any call executes.
    /// </summary>
    /// <exception cref="ReplayDivergenceException">The recorded run header has a different script, handler version, manifest or policy digest.</exception>
    public async ValueTask EnsurePinnedAsync(CancellationToken cancellationToken = default)
    {
        if (_pinnedValidated)
        {
            return;
        }

        var pinned = await _ledger.Store.GetOrPinRunAsync(RunVersion, cancellationToken).ConfigureAwait(false);
        if (pinned.Differences(RunVersion).Count > 0)
        {
            throw new ReplayDivergenceException(pinned, RunVersion);
        }

        _pinnedValidated = true;
    }

    /// <summary>
    /// Begin a call: validate the run-level pinned version, compute its identity, reject a duplicate live identity, and
    /// either write the <c>started</c> row (first execution) or validate it against the recorded call (replay).
    /// </summary>
    /// <exception cref="DuplicateStepKeyException">The identity was already used in this attempt.</exception>
    /// <exception cref="ReplayDivergenceException">The run version or recorded call has a different operation, argument or script digest.</exception>
    /// <exception cref="CallInterruptedException">A non-resumable call was left in flight by a crash.</exception>
    public async ValueTask<CallTicket> BeginAsync(CallRequest request, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        await EnsurePinnedAsync(cancellationToken).ConfigureAwait(false);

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
