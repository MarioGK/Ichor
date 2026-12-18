using System.Text;
using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Providers;

/// <summary>
/// Delivery state of a zero-LLM handoff (§14.4). <see cref="ConfirmedUnsent"/> is the recovery path for handoffs
/// proven never sent.
/// </summary>
public enum HandoffState { Pending, Inline, Injected, ConfirmedUnsent, Adopted, Discarded }

public static class HandoffStates
{
    public static bool IsTerminal(HandoffState state) => state is HandoffState.Adopted or HandoffState.Discarded;

    public static bool CanTransition(HandoffState from, HandoffState to) => (from, to) switch
    {
        (HandoffState.Pending, HandoffState.Inline or HandoffState.Injected or HandoffState.ConfirmedUnsent or HandoffState.Discarded) => true,
        (HandoffState.Inline or HandoffState.Injected, HandoffState.Adopted or HandoffState.ConfirmedUnsent or HandoffState.Discarded) => true,
        (HandoffState.ConfirmedUnsent, HandoffState.Pending or HandoffState.Discarded) => true,
        _ => false
    };
}

/// <summary>
/// Deterministic handoff package. The final serialized UTF-8 payload (coverage text, escaping, omitted IDs and combined
/// pending handoffs) must fit both its computed budget and the hard <see cref="MaxUtf8Bytes"/> ceiling.
/// </summary>
public sealed record ContextHandoffPackage
{
    /// <summary>Hard ceiling for a serialized handoff payload: 64 KiB of UTF-8.</summary>
    public const int MaxUtf8Bytes = 65_536;

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    [JsonConstructor]
    public ContextHandoffPackage(
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        HandoffState state,
        string payload,
        int budgetBytes,
        IReadOnlyList<string> omittedItemIds,
        ProviderInstanceId? targetProvider,
        ModelProfileRef? targetProfile,
        DateTimeOffset createdAt)
    {
        ArgumentNullException.ThrowIfNull(payload);
        ArgumentNullException.ThrowIfNull(omittedItemIds);
        ArgumentOutOfRangeException.ThrowIfNegative(budgetBytes);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(budgetBytes, MaxUtf8Bytes);
        int bytes = StrictUtf8.GetByteCount(payload);
        if (bytes > budgetBytes)
            throw new ArgumentException($"Handoff payload is {bytes} UTF-8 bytes; budget is {budgetBytes}.", nameof(payload));

        ThreadId = threadId;
        OwnerEpoch = ownerEpoch;
        State = state;
        Payload = payload;
        BudgetBytes = budgetBytes;
        OmittedItemIds = omittedItemIds;
        TargetProvider = targetProvider;
        TargetProfile = targetProfile;
        CreatedAt = createdAt;
        PayloadUtf8Bytes = bytes;
    }

    public ThreadId ThreadId { get; }
    public OwnerEpoch OwnerEpoch { get; }
    public HandoffState State { get; }
    public string Payload { get; }
    public int BudgetBytes { get; }
    public IReadOnlyList<string> OmittedItemIds { get; }
    public ProviderInstanceId? TargetProvider { get; }
    public ModelProfileRef? TargetProfile { get; }
    public DateTimeOffset CreatedAt { get; }

    [JsonIgnore]
    public int PayloadUtf8Bytes { get; }

    [JsonIgnore]
    public Sha256Digest PayloadDigest => Sha256Digest.Compute(Payload);

    public static int Utf8ByteCount(string payload) => StrictUtf8.GetByteCount(payload);

    /// <summary>Validating factory that reports an oversize payload as <see cref="NoeErrorCode.BudgetExceeded"/>.</summary>
    public static NoeResult<ContextHandoffPackage> TryCreate(
        ThreadId threadId, OwnerEpoch ownerEpoch, string payload, int budgetBytes, IReadOnlyList<string> omittedItemIds,
        ProviderInstanceId? targetProvider, ModelProfileRef? targetProfile, DateTimeOffset createdAt)
    {
        ArgumentNullException.ThrowIfNull(payload);
        int effectiveBudget = Math.Clamp(budgetBytes, 0, MaxUtf8Bytes);
        int bytes;
        try
        {
            bytes = StrictUtf8.GetByteCount(payload);
        }
        catch (EncoderFallbackException)
        {
            return NoeResult<ContextHandoffPackage>.Failure(NoeErrorCode.ValidationFailed, "Handoff payload is not valid UTF-16.");
        }
        if (bytes > effectiveBudget)
            return NoeResult<ContextHandoffPackage>.Failure(NoeErrorCode.BudgetExceeded,
                $"Handoff payload is {bytes} UTF-8 bytes; budget is {effectiveBudget}.");
        return NoeResult<ContextHandoffPackage>.Success(new(threadId, ownerEpoch, HandoffState.Pending, payload,
            effectiveBudget, omittedItemIds, targetProvider, targetProfile, createdAt));
    }

    public NoeResult<ContextHandoffPackage> WithState(HandoffState next) =>
        HandoffStates.CanTransition(State, next)
            ? NoeResult<ContextHandoffPackage>.Success(new(ThreadId, OwnerEpoch, next, Payload, BudgetBytes, OmittedItemIds,
                TargetProvider, TargetProfile, CreatedAt))
            : NoeResult<ContextHandoffPackage>.Failure(NoeErrorCode.Conflict, $"Handoff cannot move from {State} to {next}.");
}

/// <summary>Inputs for the §14.4 handoff budget; computed by <c>IContextHandoffService</c>.</summary>
public sealed record HandoffRequest(
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    ProviderInstanceId TargetProvider,
    ModelProfileRef TargetProfile,
    string UserText,
    IReadOnlyList<TurnAttachment> Attachments,
    long? ModelContextWindow,
    long? UsedTokens,
    long? MaxTokens,
    long? AutoCompactThreshold,
    long? TokenCap);
