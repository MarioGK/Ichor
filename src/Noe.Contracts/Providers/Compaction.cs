using Noe.Primitives;

namespace Noe.Contracts.Providers;

/// <summary>Compaction layers (§14.1–§14.4).</summary>
public enum CompactionMode { Native, Manual, SpeculativeBackground, IdleWarmCache, Handoff }

public enum CompactionTrigger { Manual, Threshold, Idle, Overflow, ProviderSwitch, Migration }

public enum CompactionOutcomeKind { Compacted, NoCut, Skipped, Failed, FellBackToNative }

public sealed record CompactionRequest(
    CompactionMode Mode,
    CompactionTrigger Trigger,
    CommandId? CommandId,
    long? TargetTokens,
    PreparedCompactionHandle? Prepared);

public sealed record CompactionOutcome(
    CompactionOutcomeKind Kind,
    long TokensBefore,
    long TokensAfter,
    long? ContextBoundaryOrdinal,
    ProviderThreadId? RetiredProviderThreadId,
    string? Reason);

/// <summary>Speculative background compaction state machine (§14.2) plus its terminal states.</summary>
public enum PreparedCompactionState { Starting, Preparing, Ready, Applying, Adopted, Discarded, NoCut, Failed }

public enum PreparedCompactionValidity { Valid, NotReady, StaleEpoch, CursorRegressed, SourceChanged, Expired }

/// <summary>
/// A prepared (not yet adopted) compaction copy. Identity is the Noe-created copy session; validity is bound to the
/// source cursor and owner epoch captured at preparation time.
/// </summary>
public sealed record PreparedCompactionHandle(
    ProviderInstanceId InstanceId,
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    ProviderThreadId SourceSessionId,
    ProviderThreadId CopySessionId,
    Sha256Digest SourceDigest,
    Sha256Digest CopyDigest,
    long SourceCursor,
    long CutIndex,
    PreparedCompactionState State,
    DateTimeOffset PreparedAt)
{
    /// <summary>
    /// Pure fencing check. A newer owner epoch always invalidates; a rewound source cursor (for example after
    /// <c>/clear</c>) invalidates; linear growth past the prepared cursor stays valid for the apply decision.
    /// </summary>
    public PreparedCompactionValidity CheckValidity(long currentCursor, OwnerEpoch currentEpoch)
    {
        if (currentEpoch != OwnerEpoch)
            return PreparedCompactionValidity.StaleEpoch;
        if (State != PreparedCompactionState.Ready)
            return PreparedCompactionValidity.NotReady;
        if (currentCursor < SourceCursor)
            return PreparedCompactionValidity.CursorRegressed;
        return PreparedCompactionValidity.Valid;
    }
}

public enum CompactionAdoptionState { Adopting, Adopted, RolledBack }

public enum AdoptionRecoveryAction { RollForward, RollBack, BlockNativeFallback }

/// <summary>
/// Persisted adoption intent (<c>compaction_adoptions</c>, §14.2). Written as <see cref="CompactionAdoptionState.Adopting"/>
/// before the native pointer swap and completed with a receipt afterwards.
/// </summary>
public sealed record CompactionAdoptionIntent(
    ProviderThreadId ProviderThreadId,
    ProviderThreadId CopyId,
    Sha256Digest SourceDigest,
    Sha256Digest CopyDigest,
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    CompactionAdoptionState State,
    DateTimeOffset CreatedAt,
    string? CompletionReceipt)
{
    /// <summary>
    /// Restart recovery for an <see cref="CompactionAdoptionState.Adopting"/> row: compare the native-session pointer's
    /// digest with both digests. Anything unknown or ambiguous blocks and falls back to native compaction.
    /// </summary>
    public AdoptionRecoveryAction ResolveAfterRestart(Sha256Digest? nativePointerDigest)
    {
        if (State != CompactionAdoptionState.Adopting || nativePointerDigest is not { } pointer || SourceDigest == CopyDigest)
            return AdoptionRecoveryAction.BlockNativeFallback;
        if (pointer == CopyDigest)
            return AdoptionRecoveryAction.RollForward;
        if (pointer == SourceDigest)
            return AdoptionRecoveryAction.RollBack;
        return AdoptionRecoveryAction.BlockNativeFallback;
    }
}

public sealed record ForkRequest(
    CommandId? CommandId,
    ThreadId TargetThreadId,
    long? AtCursor,
    string? AtMessageId,
    bool RequireSettled);

public sealed record ForkOutcome(
    ProviderThreadId ForkedSessionId,
    ThreadId TargetThreadId,
    long? ForkedAtCursor,
    string? ResumeToken);
