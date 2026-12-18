using Noe.Primitives;

namespace Noe.Contracts.Sandboxes;

public enum EvacuationItemStatus
{
    Pending,
    Replicated,
    ExcludedByUser,
    Missing
}

/// <summary>
/// Per-thread inventory entry included in a sandbox evacuation manifest, including archived threads (§10.6).
/// </summary>
public sealed record EvacuationThreadEntry(
    ThreadId ThreadId,
    ProjectId ProjectId,
    bool IsArchived,
    JournalGeneration JournalGeneration,
    long JournalByteLength,
    Sha256Digest JournalDigest,
    IReadOnlyList<Sha256Digest> AttachmentDigests,
    IReadOnlyList<string> GitRefs,
    bool HasDirtyWorktree,
    Sha256Digest? WorktreeManifestDigest = null,
    IReadOnlyList<string>? CheckpointGaps = null,
    EvacuationItemStatus Status = EvacuationItemStatus.Pending);

/// <summary>
/// Explicitly user-approved exclusion recorded with actor and audit entry during evacuation (§10.6).
/// </summary>
public sealed record EvacuationExclusion(
    string ItemPathOrRef,
    string Reason,
    UserId ApprovedByUserId,
    DateTimeOffset ApprovedAtUtc,
    string AuditEntryId);

/// <summary>
/// Complete generation-bound evacuation manifest required before any sandbox deletion (§10.6).
/// </summary>
public sealed record EvacuationManifest(
    SandboxId SandboxId,
    SandboxExternalId ExternalId,
    JournalGeneration SandboxGeneration,
    OwnerEpoch OwnerEpoch,
    IReadOnlyList<EvacuationThreadEntry> Threads,
    IReadOnlyList<string> ScratchDirectories,
    IReadOnlyList<Sha256Digest> RetainedArtifactDigests,
    IReadOnlyList<EvacuationExclusion> UserApprovedExclusions,
    Sha256Digest ManifestDigest,
    DateTimeOffset CreatedAtUtc)
{
    public bool HasUnresolvedCheckpointGaps =>
        Threads.Any(t => t.CheckpointGaps is { Count: > 0 } && t.Status != EvacuationItemStatus.ExcludedByUser);

    public bool AllMandatoryItemsAccountedFor =>
        Threads.All(t => t.Status is EvacuationItemStatus.Replicated or EvacuationItemStatus.ExcludedByUser) &&
        !HasUnresolvedCheckpointGaps;
}

/// <summary>
/// Generation-bound acknowledgement verifying durable replication of an evacuation manifest (§10.6).
/// </summary>
public sealed record EvacuationAck(
    SandboxId SandboxId,
    JournalGeneration SandboxGeneration,
    Sha256Digest ManifestDigest,
    PeerId ReplicatedToPeerId,
    AuthorityTerm AuthorityTerm,
    bool AnchorReachable,
    bool AllTransfersCertain,
    IReadOnlyList<ThreadId> AcknowledgedThreads,
    DateTimeOffset AcknowledgedAtUtc)
{
    public bool IsCompleteFor(EvacuationManifest manifest)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        if (!AnchorReachable || !AllTransfersCertain)
            return false;
        if (SandboxId != manifest.SandboxId || SandboxGeneration != manifest.SandboxGeneration)
            return false;
        if (ManifestDigest != manifest.ManifestDigest)
            return false;
        if (!manifest.AllMandatoryItemsAccountedFor)
            return false;

        var acked = new HashSet<ThreadId>(AcknowledgedThreads);
        foreach (var thread in manifest.Threads)
        {
            if (thread.Status != EvacuationItemStatus.ExcludedByUser && !acked.Contains(thread.ThreadId))
                return false;
        }

        return true;
    }
}

/// <summary>
/// Persisted receipt authorizing destructive sandbox deletion via <c>ISandboxProvider.DeleteAsync</c> (§10.6, §22).
/// </summary>
public sealed record DeletionReceipt(
    DeletionReceiptId ReceiptId,
    SandboxId SandboxId,
    SandboxExternalId ExternalId,
    JournalGeneration SandboxGeneration,
    Sha256Digest EvacuationManifestDigest,
    EvacuationAck VerificationAck,
    AuthorityTerm AuthorityTerm,
    DateTimeOffset IssuedAtUtc,
    bool NetBirdPeerCleanupScheduled = false,
    string? IssuedBy = null)
{
    public NoeResult<DeletionReceipt> ValidateFor(EvacuationManifest manifest)
    {
        ArgumentNullException.ThrowIfNull(manifest);

        if (string.IsNullOrEmpty(ReceiptId.Value))
        {
            return NoeResult<DeletionReceipt>.Failure(
                NoeErrorCode.ValidationFailed, "Deletion receipt ID is required.");
        }

        if (SandboxId != manifest.SandboxId ||
            ExternalId != manifest.ExternalId ||
            SandboxGeneration != manifest.SandboxGeneration)
        {
            return NoeResult<DeletionReceipt>.Failure(
                NoeErrorCode.EvacuationIncomplete, "Deletion receipt does not match the sandbox generation.");
        }

        if (EvacuationManifestDigest != manifest.ManifestDigest)
        {
            return NoeResult<DeletionReceipt>.Failure(
                NoeErrorCode.EvacuationIncomplete, "Deletion receipt digest does not match the evacuation manifest.");
        }

        if (!VerificationAck.IsCompleteFor(manifest))
        {
            return NoeResult<DeletionReceipt>.Failure(
                NoeErrorCode.EvacuationIncomplete,
                "Deletion refused: mandatory evacuation items lack verified acknowledgement or anchor is unreachable.");
        }

        return NoeResult<DeletionReceipt>.Success(this);
    }
}
