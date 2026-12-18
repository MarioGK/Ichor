using Noe.Primitives;

namespace Noe.Contracts.Providers;

public enum RunAttemptEndReason { Completed, Failed, Interrupted, Cancelled, RetiredOnRestart, StaleEpoch }

/// <summary>One attempt at executing a run on a specific provider generation (E01).</summary>
public sealed record RunAttempt(
    RunAttemptId AttemptId,
    RunId RunId,
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    int AttemptNumber,
    ProviderInstanceId Provider,
    ProviderGeneration Generation,
    RunStatus Status,
    bool IsGatedContinuation,
    TokenUsage Usage,
    DateTimeOffset StartedAt,
    DateTimeOffset? EndedAt,
    RunAttemptEndReason? EndReason)
{
    /// <summary>An interrupted turn enqueues at most this many gated <c>continue</c> attempts (crash-loop cap, §12.4).</summary>
    public const int MaxGatedContinuations = 3;
}

/// <summary>
/// PII-free run telemetry (<c>run_facts</c>). Carries identifiers, counters and model metadata only: never prompts,
/// message text, tool arguments, paths or user identities.
/// </summary>
public sealed record RunFact(
    RunId RunId,
    RunAttemptId AttemptId,
    ProviderKind ProviderKind,
    HarnessParity Parity,
    string GenerationVersion,
    string ModelId,
    ModelTier Tier,
    RunStatus Status,
    TokenUsage Usage,
    long DurationMs,
    int ToolCallCount,
    int CompactionCount,
    bool Foreground,
    DateTimeOffset RecordedAt);

/// <summary>AIMD governor state per provider instance (§12.4).</summary>
public enum AimdState { Healthy, Probing, Recovering }

public enum QuotaSignal { Success, RateLimited, Overloaded, Failed }

public sealed record QuotaRequest(
    ProviderInstanceId Provider,
    QueueLane Lane,
    bool Foreground,
    long EstimatedTokens,
    int Requests,
    decimal EstimatedCostUsd,
    RunId? RunId);

/// <summary>A leased slice of an account-level quota (<c>quota_leases</c>, M16), renewable before <see cref="ExpiresAt"/>.</summary>
public sealed record QuotaPermit(
    LeaseId LeaseId,
    ProviderInstanceId Provider,
    string AccountKey,
    QueueLane Lane,
    bool Foreground,
    int Concurrency,
    long TokenAllowance,
    int RequestAllowance,
    decimal CostAllowanceUsd,
    AuthorityTerm AuthorityTerm,
    DateTimeOffset ExpiresAt);

public enum FlashRouteReason { Default, Overflow, PeakOverride, Escalated, QuotaExhausted }

/// <summary>Routing request for a flash profile family such as <c>flash-default</c> or <c>flash-code</c> (§15.4).</summary>
public sealed record FlashRouteRequest(
    RunId RunId,
    string ProfileFamily,
    string PrefixFamily,
    Sha256Digest PrefixDigest,
    long EstimatedInputTokens,
    bool Foreground,
    DateTimeOffset RequestedAt);

public sealed record FlashRouteDecision(
    ModelProfileRef Profile,
    ProviderInstanceId Provider,
    FlashRouteReason Reason,
    bool Prime,
    ModelProfileRef? Fallback);

/// <summary>Measured cache telemetry per fan-out and prefix; priming is enabled only on measured savings (M15).</summary>
public sealed record FlashCacheObservation(
    string PrefixFamily,
    Sha256Digest PrefixDigest,
    long CacheHitTokens,
    long CacheMissTokens,
    DateTimeOffset ObservedAt);
