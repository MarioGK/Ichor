using System.Text.Json.Nodes;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Events.Replay;
using Noe.Ledger;
using Noe.Primitives;
using LedgerCallIdentity = Noe.Primitives.CallIdentity;
using LedgerValidation = Noe.Contracts.Policy.StoredValidation;
using ScriptCallIdentity = Noe.Events.Replay.CallIdentity;
using ScriptValidation = Noe.Events.Replay.StoredValidation;

namespace Noe.Events.Execution;

/// <summary>A ledger-level replay mismatch with the exact <see cref="LedgerValidation"/> fields that changed.</summary>
public sealed record LedgerDivergence(LedgerCallIdentity Identity, string StepKey, string? ItemKey, IReadOnlyList<string> ChangedFields);

/// <summary>
/// Bridges V02's <see cref="ICallStore"/> to D07's <see cref="IExecutionLedger"/> for <b>one execution attempt</b> of a
/// handler run. Every host call is persisted through <see cref="IExecutionLedger.BeginCallAsync"/> before it runs and
/// through <see cref="IExecutionLedger.CompleteCallAsync"/> after, with a <see cref="LedgerValidation"/> covering the
/// operation, the canonical input digest, the script digest, the manifest digest and the policy digest.
/// </summary>
/// <remarks>
/// <para>
/// The ledger's atomic <c>BeginCall</c> is the single point of comparison, so <see cref="GetAsync"/> only returns the
/// calls this attempt has begun: every call of the attempt reaches <see cref="TryInsertAsync"/>, which maps the
/// ledger's verdict onto V02's call states:
/// </para>
/// <list type="bullet">
/// <item><c>New</c> → <c>true</c>: the call executes.</item>
/// <item><c>Cached</c> → the recorded <see cref="CallResult"/> (a done or failed envelope) is replayed.</item>
/// <item><c>InFlightResumable</c> → re-attach (or, for <c>events.waitFor</c>, still waiting / the resolved wait).</item>
/// <item><c>ValidationMismatch</c> → <see cref="ReplayDivergenceException"/>: the run is interrupted, no second effect.</item>
/// <item><c>DuplicateKeyInRun</c> → <see cref="DuplicateStepKeyException"/> when this attempt began the call; a call a
/// previous attempt left in flight is non-resumable with an unknown outcome → <see cref="CallInterruptedException"/>.</item>
/// </list>
/// </remarks>
public sealed class LedgerCallStore : ICallStore
{
    /// <summary>The operation whose in-flight calls are persisted waits rather than re-attachable effects.</summary>
    public const string WaitForOperation = "events.waitFor";

    private readonly IExecutionLedger _ledger;
    private readonly HandlerRunId _runId;
    private readonly int _attempt;
    private readonly Sha256Digest _manifestDigest;
    private readonly Sha256Digest _policyDigest;
    private readonly IWaitSubscriptionStore? _waits;
    private readonly ILedgerCallReader? _reader;
    private readonly Func<CallRecord, CancellationToken, ValueTask>? _onSuspend;
    private readonly TimeProvider _time;
    private readonly Lock _gate = new();
    private readonly Dictionary<ScriptCallIdentity, CallRecord> _records = [];
    private readonly List<ScriptCallIdentity> _order = [];
    private readonly HashSet<LedgerCallIdentity> _begunHere = [];
    private readonly List<LedgerDivergence> _divergences = [];
    private PinnedRunVersion? _pinnedRun;

    public LedgerCallStore(
        IExecutionLedger ledger,
        HandlerRunId runId,
        int attempt,
        Sha256Digest manifestDigest,
        Sha256Digest policyDigest,
        IWaitSubscriptionStore? waits = null,
        ILedgerCallReader? reader = null,
        Func<CallRecord, CancellationToken, ValueTask>? onSuspend = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(ledger);
        ArgumentException.ThrowIfNullOrEmpty(runId.Value);
        ArgumentOutOfRangeException.ThrowIfLessThan(attempt, 1);
        _ledger = ledger;
        _runId = runId;
        _attempt = attempt;
        _manifestDigest = manifestDigest;
        _policyDigest = policyDigest;
        _waits = waits;
        _reader = reader;
        _onSuspend = onSuspend;
        _time = timeProvider ?? TimeProvider.System;
    }

    public HandlerRunId RunId => _runId;

    public int Attempt => _attempt;

    /// <summary>The ledger mismatches this attempt hit, with the exact changed fields.</summary>
    public IReadOnlyList<LedgerDivergence> Divergences
    {
        get
        {
            lock (_gate)
            {
                return [.. _divergences];
            }
        }
    }

    /// <summary>The ledger identity of a call: <c>CallIdentity.Create(handlerRunId, stepKey, itemKey)</c> (D07).</summary>
    public static LedgerCallIdentity LedgerIdentity(HandlerRunId runId, string stepKey, string? itemKey) =>
        LedgerCallIdentity.Create(runId, stepKey, itemKey);

    /// <summary>The full ledger validation of a V02 call under this attempt's manifest and policy digests.</summary>
    public LedgerValidation ToLedgerValidation(ScriptValidation validation)
    {
        ArgumentNullException.ThrowIfNull(validation);
        return new LedgerValidation(
            validation.Operation,
            new Sha256Digest(validation.CanonicalArgumentDigest),
            new Sha256Digest(validation.ScriptDigest),
            _manifestDigest,
            _policyDigest);
    }

    public ValueTask<CallRecord?> GetAsync(ScriptCallIdentity identity, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            return ValueTask.FromResult(_records.GetValueOrDefault(identity));
        }
    }

    public async ValueTask<bool> TryInsertAsync(CallRecord record, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        var identity = LedgerIdentity(_runId, record.StepKey, record.ItemKey);
        var validation = ToLedgerValidation(record.Validation);

        // The run-aware overload also records handler_run_id, which the replay debugger lists calls by. Ask for the
        // capability, not the concrete SQLite ledger: Mode B wraps it in a quorum ledger that forwards the same overload
        // (RNEW4-M14).
        var replay = _ledger is IRunScopedCallLedger runScoped
            ? await runScoped.BeginCallAsync(_runId, record.StepKey, record.ItemKey, validation, record.Resumable, cancellationToken).ConfigureAwait(false)
            : await _ledger.BeginCallAsync(identity, validation, record.Resumable, cancellationToken).ConfigureAwait(false);

        switch (replay.Status)
        {
            case CallReplayStatus.New:
                lock (_gate)
                {
                    _begunHere.Add(identity);
                }

                Remember(record with { Attempt = _attempt });
                return true;

            case CallReplayStatus.Cached:
                Remember(CallResultEnvelope.Apply(record, replay.Result ?? throw new InvalidDataException($"Cached call {identity} has no result.")));
                return false;

            case CallReplayStatus.InFlightResumable:
                Remember(await ResumeInFlightAsync(record, identity, cancellationToken).ConfigureAwait(false));
                return false;

            case CallReplayStatus.DuplicateKeyInRun:
                bool mine;
                lock (_gate)
                {
                    mine = _begunHere.Contains(identity);
                }

                if (mine)
                {
                    throw new DuplicateStepKeyException(record.Identity, record.StepKey, record.ItemKey);
                }

                throw new CallInterruptedException(record.Identity, record.Validation.Operation, record.StepKey);

            case CallReplayStatus.ValidationMismatch:
                var stored = await ReadStoredAsync(identity, cancellationToken).ConfigureAwait(false);
                var divergence = LedgerDivergences.Create(record, identity, stored, validation);
                lock (_gate)
                {
                    _divergences.Add(divergence.Detail);
                }

                throw divergence.Exception;

            default:
                throw new InvalidOperationException($"Unknown ledger replay status '{replay.Status}'.");
        }
    }

    public async ValueTask UpdateAsync(CallRecord record, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        var identity = LedgerIdentity(_runId, record.StepKey, record.ItemKey);
        switch (record.State)
        {
            case CallState.Done:
                await _ledger.CompleteCallAsync(identity, new CallResult(CallResultEnvelope.Ok(record.ResultJson)), cancellationToken).ConfigureAwait(false);
                break;
            case CallState.Failed:
                await _ledger.CompleteCallAsync(identity, new CallResult(CallResultEnvelope.Error(record.Error ?? "failed")), cancellationToken).ConfigureAwait(false);
                break;
            case CallState.Waiting when _onSuspend is not null:
                await _onSuspend(record, cancellationToken).ConfigureAwait(false);
                break;
        }

        Remember(record);
    }

    public ValueTask<IReadOnlyList<CallRecord>> ListByRunAsync(string handlerRunId, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            IReadOnlyList<CallRecord> list = string.Equals(handlerRunId, _runId.Value, StringComparison.Ordinal)
                ? [.. _order.Select(id => _records[id])]
                : [];
            return ValueTask.FromResult(list);
        }
    }

    public async ValueTask<PinnedRunVersion> GetOrPinRunAsync(PinnedRunVersion header, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(header);
        if (_reader is not null)
        {
            var recorded = await _reader.ListByRunAsync(_runId, cancellationToken).ConfigureAwait(false);
            if (recorded.Count > 0)
            {
                var first = recorded[0].Validation;
                var pinned = new PinnedRunVersion(
                    header.HandlerRunId,
                    first.ScriptDigest.Value,
                    header.HandlerVersion,
                    first.ManifestDigest.Value,
                    first.PolicyDigest.Value);
                lock (_gate)
                {
                    _pinnedRun ??= pinned;
                    return _pinnedRun;
                }
            }
        }

        lock (_gate)
        {
            _pinnedRun ??= header;
            return _pinnedRun;
        }
    }

    public async ValueTask<bool> TryCompleteWaitingAsync(
        ScriptCallIdentity identity,
        string? resultJson,
        long completedAtMs,
        CancellationToken cancellationToken = default)
    {
        CallRecord updated;
        lock (_gate)
        {
            if (!_records.TryGetValue(identity, out var existing) || existing.State != CallState.Waiting)
            {
                return false;
            }

            updated = existing with { State = CallState.Done, ResultJson = resultJson, CompletedAtMs = completedAtMs };
            _records[identity] = updated;
        }

        var ledgerIdentity = LedgerIdentity(_runId, updated.StepKey, updated.ItemKey);
        await CompleteWaitAsync(ledgerIdentity, updated.StepKey, updated.ItemKey, resultJson, cancellationToken).ConfigureAwait(false);
        return true;
    }

    /// <summary>
    /// Record a resolved wait's result. The ledger refusing the result itself (secret-bearing data) is terminal: no
    /// replay could ever settle the call (RNEW4-M12). A subscription that stored <see cref="WaitResultGuard.RedactedResult"/>
    /// in place of a secret-bearing result is the same refusal: the placeholder is never recorded as the call's result.
    /// </summary>
    private async ValueTask CompleteWaitAsync(LedgerCallIdentity identity, string stepKey, string? itemKey, string? resultJson, CancellationToken cancellationToken)
    {
        if (WaitResultGuard.IsRedacted(resultJson))
        {
            throw new WaitResultRejectedException(stepKey, itemKey);
        }

        try
        {
            await _ledger.CompleteCallAsync(identity, new CallResult(CallResultEnvelope.Ok(resultJson)), cancellationToken).ConfigureAwait(false);
        }
        catch (InvalidOperationException ex) when (LedgerRefusals.IsSecretRejection(ex))
        {
            throw new WaitResultRejectedException(stepKey, itemKey, ex);
        }
    }

    private async ValueTask<CallRecord> ResumeInFlightAsync(CallRecord record, LedgerCallIdentity identity, CancellationToken cancellationToken)
    {
        if (!string.Equals(record.Validation.Operation, WaitForOperation, StringComparison.Ordinal) || _waits is null)
        {
            return record with { Resumable = true };
        }

        var subscription = await _waits.GetByKeyAsync(WaitSubscription.KeyFor(identity), cancellationToken).ConfigureAwait(false);
        if (subscription is { IsResolved: true, ResultJson: { } result })
        {
            // Resolved but the ledger write was lost (crash between the two): settle the call now, idempotently.
            await CompleteWaitAsync(identity, record.StepKey, record.ItemKey, result, cancellationToken).ConfigureAwait(false);
            return record with { State = CallState.Done, ResultJson = result, CompletedAtMs = _time.GetUtcNow().ToUnixTimeMilliseconds() };
        }

        if (subscription is { State: WaitSubscriptionState.Waiting })
        {
            return record with { State = CallState.Waiting, Wait = subscription.ToSpec(record.Identity) };
        }

        // No subscription yet (crash before it was persisted): re-attach, which suspends and persists it again.
        return record with { Resumable = true };
    }

    private async ValueTask<LedgerValidation?> ReadStoredAsync(LedgerCallIdentity identity, CancellationToken cancellationToken)
    {
        if (_reader is null)
        {
            return null;
        }

        var calls = await _reader.ListByRunAsync(_runId, cancellationToken).ConfigureAwait(false);
        return calls.FirstOrDefault(c => c.Identity == identity)?.Validation;
    }

    private void Remember(CallRecord record)
    {
        lock (_gate)
        {
            if (!_records.ContainsKey(record.Identity))
            {
                _order.Add(record.Identity);
            }

            _records[record.Identity] = record;
        }
    }
}

/// <summary>
/// The durable form of a call outcome in <c>handler_calls.result_json</c>: <c>{"ok":true,"value":…}</c> for a done call
/// and <c>{"error":…,"ok":false}</c> for a failed one, so replays reproduce both without a side table.
/// </summary>
public static class CallResultEnvelope
{
    public static string Ok(string? valueJson) =>
        valueJson is null ? """{"ok":true}""" : Hashing.CanonicalJson(new JsonObject { ["ok"] = true, ["value"] = JsonNode.Parse(valueJson) });

    public static string Error(string error) => Hashing.CanonicalJson(new JsonObject { ["error"] = error, ["ok"] = false });

    /// <summary>Decode a durable result: (<c>true</c>, value JSON) or (<c>false</c>, error text).</summary>
    public static (bool Ok, string? ValueJson, string? Error) Decode(string resultJson)
    {
        if (JsonNode.Parse(resultJson) is JsonObject envelope && envelope["ok"] is JsonValue ok && ok.TryGetValue<bool>(out var flag))
        {
            return flag
                ? (true, envelope.ContainsKey("value") ? Hashing.CanonicalJson(envelope["value"]) : null, null)
                : (false, null, envelope["error"] is JsonValue e && e.TryGetValue<string>(out var text) ? text : "failed");
        }

        // A result written by another producer: replay it verbatim.
        return (true, Hashing.CanonicalJson(JsonNode.Parse(resultJson)), null);
    }

    internal static CallRecord Apply(CallRecord record, CallResult result) => Apply(record, result.ResultJson);

    internal static CallRecord Apply(CallRecord record, string resultJson)
    {
        var (ok, value, error) = Decode(resultJson);
        return ok
            ? record with { State = CallState.Done, ResultJson = value, Error = null }
            : record with { State = CallState.Failed, ResultJson = null, Error = error };
    }
}

/// <summary>How D07's <see cref="IExecutionLedger.CompleteCallAsync"/> refusals are told apart.</summary>
internal static class LedgerRefusals
{
    /// <summary>
    /// D07 validates a result before touching the database and refuses secret-bearing data with an
    /// <see cref="InvalidOperationException"/> whose message starts with this text. Its other refusal of the same type
    /// ("Cannot complete a missing, secret-bearing or already settled call.") concerns the call, not the result.
    /// </summary>
    public const string SecretRejectionPrefix = "Secret-bearing data";

    /// <summary>The start of D07's refusal of the call itself (missing, already settled or a secret request).</summary>
    public const string CallRefusalPrefix = "Cannot complete a missing";

    public static bool IsSecretRejection(InvalidOperationException exception) =>
        IsPlain(exception) && exception.Message.StartsWith(SecretRejectionPrefix, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Whether <paramref name="exception"/> is D07's refusal of the call (not of its result). Derived exception types
    /// (<c>ChannelClosedException</c> and <c>ObjectDisposedException</c> from a stopping writer) never are.
    /// </summary>
    public static bool IsCallRefusal(InvalidOperationException exception) =>
        IsPlain(exception) && exception.Message.StartsWith(CallRefusalPrefix, StringComparison.Ordinal);

    // D07 throws exactly InvalidOperationException for both refusals.
    private static bool IsPlain(InvalidOperationException exception) => exception.GetType() == typeof(InvalidOperationException);
}

/// <summary>Builds <see cref="ReplayDivergenceException"/>s from ledger-level mismatches.</summary>
internal static class LedgerDivergences
{
    public static IReadOnlyList<string> Compare(LedgerValidation stored, LedgerValidation replayed, bool operationAndInputOnly = false)
    {
        var fields = new List<string>(5);
        if (!string.Equals(stored.Operation, replayed.Operation, StringComparison.Ordinal))
        {
            fields.Add(nameof(LedgerValidation.Operation));
        }

        if (stored.InputDigest != replayed.InputDigest)
        {
            fields.Add(nameof(LedgerValidation.InputDigest));
        }

        if (operationAndInputOnly)
        {
            return fields;
        }

        if (stored.ScriptDigest != replayed.ScriptDigest)
        {
            fields.Add(nameof(LedgerValidation.ScriptDigest));
        }

        if (stored.ManifestDigest != replayed.ManifestDigest)
        {
            fields.Add(nameof(LedgerValidation.ManifestDigest));
        }

        if (stored.PolicyDigest != replayed.PolicyDigest)
        {
            fields.Add(nameof(LedgerValidation.PolicyDigest));
        }

        return fields;
    }

    /// <summary>
    /// V02's <see cref="ScriptValidation"/> has three fields; the script, manifest and policy digests are folded into its
    /// <c>ScriptDigest</c> ("the pinned bundle") so any of them shows as a change, while
    /// <see cref="LedgerDivergence.ChangedFields"/> names the exact ledger fields.
    /// </summary>
    public static (ReplayDivergenceException Exception, LedgerDivergence Detail) Create(
        CallRecord record, LedgerCallIdentity identity, LedgerValidation? stored, LedgerValidation replayed, bool operationAndInputOnly = false)
    {
        IReadOnlyList<string> changed = stored is null ? ["StoredValidation"] : Compare(stored, replayed, operationAndInputOnly);
        var storedScript = stored is null
            ? new ScriptValidation(record.Validation.Operation, record.Validation.CanonicalArgumentDigest, "unknown")
            : new ScriptValidation(stored.Operation, stored.InputDigest.Value, Bundle(stored));
        var replayedScript = new ScriptValidation(replayed.Operation, replayed.InputDigest.Value, Bundle(replayed));
        if (operationAndInputOnly)
        {
            storedScript = storedScript with { ScriptDigest = replayedScript.ScriptDigest };
        }

        var exception = new ReplayDivergenceException(record.Identity, record.StepKey, record.ItemKey, storedScript, replayedScript);
        return (exception, new LedgerDivergence(identity, record.StepKey, record.ItemKey, changed));
    }

    private static string Bundle(LedgerValidation validation) =>
        $"script={validation.ScriptDigest.Value};manifest={validation.ManifestDigest.Value};policy={validation.PolicyDigest.Value}";
}
