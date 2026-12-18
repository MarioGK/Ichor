using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Policy;

public sealed record EffectIntent(
    IntentKey IntentKey,
    string EffectKind,
    ProjectId ProjectId,
    string PayloadJson,
    string CorrelationId);

/// <summary>Includes the original intent data so reconciliation can run after a process restart.</summary>
public sealed record EffectRecord(
    EffectId EffectId,
    IntentKey IntentKey,
    string EffectKind,
    [property: JsonRequired] EffectState EffectState,
    AuthorityTerm PlannedTerm,
    AuthorityTerm? DispatchedTerm,
    int Attempts,
    string? ReceiptJson,
    string? FailureReason,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    ProjectId ProjectId,
    string PayloadJson,
    string CorrelationId);

public sealed record ExternalReceipt(string ReceiptJson, int? ResponseCode = null, Sha256Digest? ResponseDigest = null);
public sealed record EffectFailure(string Reason, int? ResponseCode = null, Sha256Digest? ResponseDigest = null);

public enum ReconcileOutcome { Confirmed, Failed, StillUnknown, Retryable }

public sealed record ReconcileResult(
    [property: JsonRequired] ReconcileOutcome Outcome,
    ExternalReceipt? Receipt = null,
    EffectFailure? Failure = null);

/// <summary>
/// Compared on replay, never hashed into CallIdentity. InputDigest covers the canonical JSON arguments.
/// </summary>
public sealed record StoredValidation(
    [property: JsonRequired] string Operation,
    [property: JsonRequired] Sha256Digest InputDigest,
    [property: JsonRequired] Sha256Digest ScriptDigest,
    [property: JsonRequired] Sha256Digest ManifestDigest,
    [property: JsonRequired] Sha256Digest PolicyDigest);

public enum CallReplayStatus { New, Cached, ValidationMismatch, DuplicateKeyInRun, InFlightResumable }

public sealed record CallReplay(
    [property: JsonRequired] CallIdentity Identity,
    [property: JsonRequired] CallReplayStatus Status,
    [property: JsonRequired] StoredValidation Validation,
    CallResult? Result = null);

/// <summary>Durable host result. Secret values and one-use handles must never be recorded here.</summary>
public sealed record CallResult(string ResultJson, EffectId? EffectId = null);
