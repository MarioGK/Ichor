using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Providers;

public enum TransferTrigger { UserRequest, Rebalance, PreDeleteEvacuation }

/// <summary>Request to move thread ownership to another peer (§14.6).</summary>
public sealed record TransferRequest(
    TransferId TransferId,
    CommandId CommandId,
    ThreadId ThreadId,
    PeerId FromPeer,
    OwnerEpoch FromEpoch,
    PeerId ToPeer,
    TransferTrigger Trigger,
    bool CarryChildrenAsBranches,
    DateTimeOffset RequestedAt);

/// <summary>The authoritative 7-state migration machine (§14.6) over <see cref="TransferState"/>.</summary>
public static class TransferStateMachine
{
    /// <summary>The seven forward states, in order.</summary>
    public static IReadOnlyList<TransferState> ForwardStates { get; } =
    [
        TransferState.Requested, TransferState.SourceFrozen, TransferState.PackageDurable, TransferState.DestinationPrepared,
        TransferState.OwnershipCommitted, TransferState.DestinationActivated, TransferState.SourceRetired
    ];

    /// <summary>Rollback is allowed only before this state.</summary>
    public const TransferState PointOfNoReturn = TransferState.OwnershipCommitted;

    public static bool IsTerminal(TransferState state) =>
        state is TransferState.SourceRetired or TransferState.RolledBack or TransferState.Failed;

    public static bool IsCommitted(TransferState state) =>
        state is TransferState.OwnershipCommitted or TransferState.DestinationActivated or TransferState.SourceRetired;

    public static bool CanAbort(TransferState state) =>
        state is TransferState.Requested or TransferState.SourceFrozen or TransferState.PackageDurable or TransferState.DestinationPrepared;

    public static bool CanTransition(TransferState from, TransferState to)
    {
        if (to is TransferState.RolledBack or TransferState.Failed)
            return CanAbort(from);
        int index = IndexOf(from);
        return index >= 0 && index + 1 < ForwardStates.Count && ForwardStates[index + 1] == to;
    }

    private static int IndexOf(TransferState state)
    {
        for (int i = 0; i < ForwardStates.Count; i++)
            if (ForwardStates[i] == state)
                return i;
        return -1;
    }
}

/// <summary>
/// One persisted row per transfer (<c>thread_transfers</c>). The package digest is fixed once durable: an uncertain
/// destination response is resolved by receipt lookup on <c>(TransferId, PackageDigest)</c>, never by regeneration.
/// </summary>
public sealed record ThreadTransferRecord(
    TransferId TransferId,
    ThreadId ThreadId,
    PeerId FromPeer,
    OwnerEpoch FromEpoch,
    PeerId ToPeer,
    Sha256Digest? PackageDigest,
    TransferState State,
    AuthorityTerm AuthorityTerm,
    DateTimeOffset UpdatedAt,
    string? Reason)
{
    /// <summary>The epoch the authority commits for the destination: exactly one more than the source epoch.</summary>
    [JsonIgnore]
    public OwnerEpoch DestinationEpoch => FromEpoch.Next();

    public static ThreadTransferRecord Start(TransferRequest request, AuthorityTerm term)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (request.FromPeer == request.ToPeer)
            throw new ArgumentException("A transfer needs a different destination peer.", nameof(request));
        return new(request.TransferId, request.ThreadId, request.FromPeer, request.FromEpoch, request.ToPeer,
            null, TransferState.Requested, term, request.RequestedAt, null);
    }

    public bool MatchesReceipt(TransferId transferId, Sha256Digest packageDigest) =>
        TransferId == transferId && PackageDigest == packageDigest;

    /// <summary>Validated transition. Stale authority terms, skipped states and package regeneration are refused.</summary>
    public NoeResult<ThreadTransferRecord> Advance(TransferState next, AuthorityTerm term, DateTimeOffset at,
        Sha256Digest? packageDigest = null, string? reason = null)
    {
        if (term < AuthorityTerm)
            return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.StaleTerm,
                $"Transfer {TransferId} is at term {AuthorityTerm}; term {term} is stale.");
        if (!TransferStateMachine.CanTransition(State, next))
            return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.Conflict,
                $"Transfer {TransferId} cannot move from {State} to {next}.");
        if (packageDigest is { } offered && PackageDigest is { } fixedDigest && offered != fixedDigest)
            return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.IdempotencyConflict,
                $"Transfer {TransferId} already has package {fixedDigest}.");

        var digest = PackageDigest ?? (next == TransferState.PackageDurable ? packageDigest : null);
        if (next == TransferState.PackageDurable && digest is null)
            return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.ValidationFailed,
                "A durable package requires its digest.");

        return NoeResult<ThreadTransferRecord>.Success(this with
        {
            State = next,
            PackageDigest = digest,
            AuthorityTerm = term,
            UpdatedAt = at,
            Reason = reason
        });
    }

    public NoeResult<ThreadTransferRecord> Abort(AuthorityTerm term, DateTimeOffset at, string reason, bool failed = false) =>
        Advance(failed ? TransferState.Failed : TransferState.RolledBack, term, at, reason: reason);
}

/// <summary>A journal segment carried by a transfer package.</summary>
public sealed record JournalSegmentRef(JournalGeneration Generation, long FirstSequence, long LastSequence, Sha256Digest Digest);

public sealed record CarriedGitRef(string Name, GitRevision Target);

/// <summary>
/// Git transfer bundle (§14.5). HEAD, index tree and working tree are preserved separately so staged and unstaged edits
/// stay distinct. <see cref="Head"/> is null for an unborn branch.
/// </summary>
public sealed record GitTransferBundle(
    Sha256Digest BundleDigest,
    long SizeBytes,
    bool SelfContained,
    GitRevision? Head,
    string? HeadRef,
    bool HeadDetached,
    Sha256Digest IndexTreeDigest,
    Sha256Digest WorkingTreeDigest,
    Sha256Digest UntrackedManifestDigest,
    IReadOnlyList<CarriedGitRef> CarriedRefs,
    bool Shallow,
    bool LfsGapRecorded);

/// <summary>
/// Session metadata in a transfer package. Native CLI sessions are never copied: the destination opens a fresh native
/// session hydrated by the Layer 4 handoff.
/// </summary>
public sealed record TransferSessionMetadata(
    ProviderInstanceId? Provider,
    ProviderGeneration? Generation,
    ModelProfileRef? Profile,
    HandoffState HandoffState,
    Sha256Digest? HandoffDigest,
    IReadOnlyList<ProviderThreadId> RetiredNativeSessions);

/// <summary>Persisted on the anchor at <see cref="TransferState.PackageDurable"/>.</summary>
public sealed record TransferPackageManifest(
    TransferId TransferId,
    ThreadId ThreadId,
    OwnerEpoch SourceEpoch,
    Sha256Digest PackageDigest,
    IReadOnlyList<JournalSegmentRef> JournalRefs,
    GitTransferBundle Git,
    TransferSessionMetadata Session,
    DateTimeOffset CreatedAt);
