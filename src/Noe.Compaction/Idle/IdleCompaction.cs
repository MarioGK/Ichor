using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Compaction.Idle;

public sealed record IdleCompactionOptions
{
    public static readonly TimeSpan DefaultPromptCacheTtl = TimeSpan.FromMinutes(5);
    public static readonly TimeSpan ExtendedPromptCacheTtl = TimeSpan.FromHours(1);
    public const double DefaultTriggerRatio = 0.72;

    public bool UseExtendedPromptCacheTtl { get; init; }
    public bool AllowColdIdleCompaction { get; init; }
    public TimeSpan SafetyMargin { get; init; } = TimeSpan.FromSeconds(45);
    public TimeSpan MinIdleBeforeCompact { get; init; } = TimeSpan.FromMinutes(1);
    public TimeSpan HoldTtl { get; init; } = TimeSpan.FromMinutes(3);
    public double TriggerRatio { get; init; } = DefaultTriggerRatio;
    public long? TriggerTokens { get; init; }

    internal TimeSpan PromptCacheTtl => UseExtendedPromptCacheTtl ? ExtendedPromptCacheTtl : DefaultPromptCacheTtl;

    internal IdleCompactionOptions Validate()
    {
        if (TriggerRatio is not (> 0 and <= 1)) throw new ArgumentOutOfRangeException(nameof(TriggerRatio));
        if (TriggerTokens is <= 0) throw new ArgumentOutOfRangeException(nameof(TriggerTokens));
        if (SafetyMargin < TimeSpan.Zero || SafetyMargin >= PromptCacheTtl)
            throw new ArgumentOutOfRangeException(nameof(SafetyMargin));
        if (MinIdleBeforeCompact < TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(MinIdleBeforeCompact));
        if (HoldTtl < TimeSpan.FromSeconds(1) || HoldTtl > TimeSpan.FromDays(1))
            throw new ArgumentOutOfRangeException(nameof(HoldTtl));
        return this;
    }
}

/// <summary>
/// Owner-side observations. TurnEpoch advances on every turn, even if it finishes between reads.
/// LastCacheTouchUtc is the last known prompt cache write or hit, independent of UI activity.
/// Evacuation is tracked separately from the provider's sandbox state.
/// </summary>
public sealed record ClaudeIdleSessionSnapshot(
    ProviderSession Session,
    SandboxId SandboxId,
    SandboxState SandboxState,
    AuthorityTerm AuthorityTerm,
    long TurnEpoch,
    DateTimeOffset IdleSinceUtc,
    DateTimeOffset? LastCacheTouchUtc,
    long? UsedContextTokens,
    long? ContextWindowTokens,
    bool HasActiveTurn,
    bool HasOpenToolCall,
    bool HasForegroundFocus,
    bool IsEvacuating,
    bool CliVersionVerified = false)
{
    internal bool IsAwake => SandboxState == SandboxState.Running && !IsEvacuating;
    internal bool IsBusy => HasActiveTurn || HasOpenToolCall;

    public override string ToString() => $"ClaudeIdleSessionSnapshot({Session.ThreadId}, {TurnEpoch}, {SandboxState})";
}

public interface IClaudeIdleSessionSource
{
    /// <summary>Read owner metadata only. Never open a session, contact the guest or wake a sandbox.</summary>
    ValueTask<ClaudeIdleSessionSnapshot?> GetSnapshotAsync(ThreadId threadId, CancellationToken ct);
}

public interface IClaudeIdleCompactionExecutor
{
    /// <summary>
    /// Native requests are blocking /compact only. IdleWarmCache permits a verified fork.
    /// Fence live changes against the snapshot's owner and turn epochs and honor cancellation
    /// before committing. Return only after stopping any work that depends on the hold.
    /// </summary>
    Task<CompactionOutcome> CompactAsync(ClaudeIdleSessionSnapshot snapshot, CompactionRequest request,
        CancellationToken ct);
}

public enum IdleCompactionOutcome
{
    Compacted,
    SkippedSandboxNotAwake,
    SkippedSessionChanged,
    SkippedNotIdle,
    SkippedBelowWatermark,
    SkippedCacheCold,
    SkippedHoldDenied,
    SkippedBusy,
    SkippedByProvider,
    PreemptedByForegroundTurn,
    TimedOut,
    Failed
}
