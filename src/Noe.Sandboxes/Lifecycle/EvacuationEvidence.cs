using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Data.Entities;
using Noe.Primitives;

namespace Noe.Sandboxes.Lifecycle;

/// <summary>Local authoritative inventory, read in the catalog transaction. Include every thread ever
/// hosted here, even after archival or transfer. Return null if history is incomplete. Never probe a guest.</summary>
public interface ISandboxEvacuationInventory
{
    SandboxInventory? Read(IWriteUnit unit, SandboxId sandboxId, JournalGeneration generation);
}

public sealed record SandboxInventory(
    IReadOnlyList<HostedThread> Threads, IReadOnlyList<string> ScratchDirectories,
    IReadOnlyList<Sha256Digest> RetainedArtifactDigests,
    long InventoryRevision = 1, string? SupersessionAuditEntryId = null);

/// <summary>The transfer package covers Git refs, index, worktree and untracked files. Its digest
/// occupies WorktreeManifestDigest in the shared contract. JournalDigest binds the last committed frame.</summary>
public sealed record HostedThread(
    ThreadId ThreadId, ProjectId ProjectId, ThreadVisibility Visibility, JournalGeneration JournalGeneration,
    long CommittedByteEnd, Sha256Digest LastFrameSha256, IReadOnlyList<Sha256Digest> AttachmentDigests,
    IReadOnlyList<string> GitRefs, bool HasDirtyWorktree, Sha256Digest? GitBundleDigest, IReadOnlyList<string> CheckpointGaps)
{
    internal EvacuationThreadEntry Entry(IReadOnlyList<EvacuationExclusion> exclusions)
    {
        var gaps = CheckpointGaps.Where(g => !exclusions.Any(e => e.ItemPathOrRef == GapRef(ThreadId, g)))
            .Order(StringComparer.Ordinal).ToArray();
        return new(ThreadId, ProjectId, Visibility == ThreadVisibility.Archived, JournalGeneration,
            CommittedByteEnd, LastFrameSha256, AttachmentDigests.Order().ToArray(), GitRefs.Order(StringComparer.Ordinal).ToArray(),
            HasDirtyWorktree, GitBundleDigest, gaps);
    }

    public static string GapRef(ThreadId id, string gap) => $"thread/{Uri.EscapeDataString(id.Value)}/{gap}";
}

public sealed record EvacuationThreadAck(ThreadId ThreadId, JournalGeneration JournalGeneration,
    long AckedByteEnd, Sha256Digest Sha256, Sha256Digest? GitBundleDigest, IReadOnlyList<Sha256Digest> AttachmentDigests);

/// <summary>One durable anchor receipt, including the evidence omitted from the summary contract.</summary>
public sealed record EvacuationEvidence(EvacuationAck Ack, IReadOnlyList<EvacuationThreadAck> Threads,
    IReadOnlyList<string> ScratchDirectories, IReadOnlyList<Sha256Digest> RetainedArtifactDigests);

public sealed record DeletionEligibility(IReadOnlyList<string> BlockingReasons)
{
    public bool Eligible => BlockingReasons.Count == 0;
}

internal sealed class TransferEvidence
{
    public required string AckId { get; init; }
    public required string EvidenceJson { get; init; }
}

internal static class EvacuationChecks
{
    public static Sha256Digest Digest<T>(T value) => Sha256Digest.Compute(JsonSerializer.SerializeToUtf8Bytes(value));

    // Status is derived from evidence. Receiving an acknowledgement must not change what it acknowledged.
    public static Sha256Digest ManifestDigest(EvacuationManifest m) => Digest(new
    {
        m.SandboxId, m.ExternalId, m.SandboxGeneration, m.OwnerEpoch,
        Threads = m.Threads.Select(t => t with { Status = EvacuationItemStatus.Pending }),
        m.ScratchDirectories, m.RetainedArtifactDigests, m.UserApprovedExclusions, m.CreatedAtUtc
    });

    public static bool Matches(EvacuationManifest supplied, EvacuationManifest live) =>
        supplied.ManifestDigest == live.ManifestDigest && ManifestDigest(supplied) == live.ManifestDigest;

    public static string? Mismatch(SandboxTransaction box, EvacuationManifest m, EvacuationEvidence proof)
    {
        var ack = proof.Ack;
        if (ack.SandboxId != m.SandboxId || ack.SandboxGeneration != m.SandboxGeneration ||
            ack.ManifestDigest != m.ManifestDigest || ack.AuthorityTerm != box.Term ||
            ack.ReplicatedToPeerId == default || ack.ReplicatedToPeerId.Value == box.Row.MeshPeerId ||
            box.ExpectedAnchorPeerId is not { } expected || string.IsNullOrWhiteSpace(expected.Value) ||
            ack.ReplicatedToPeerId != expected)
            return "Acknowledgement does not match sandbox, generation, manifest digest, peer or authority term.";
        if (proof.Threads.DistinctBy(p => p.ThreadId).Count() != proof.Threads.Count ||
            !ack.AcknowledgedThreads.Order().SequenceEqual(proof.Threads.Select(p => p.ThreadId).Order()))
            return "Acknowledged thread IDs do not match unique per-thread evidence.";
        var index = m.Threads.ToDictionary(t => t.ThreadId);
        foreach (var p in proof.Threads)
        {
            if (!index.TryGetValue(p.ThreadId, out var t) || p.JournalGeneration != t.JournalGeneration)
                return $"Thread {p.ThreadId}: unknown thread or journal generation mismatch.";
            if (p.Sha256 != t.JournalDigest || p.AckedByteEnd < 0 || p.AckedByteEnd > t.JournalByteLength)
                return $"Thread {t.ThreadId}: journal SHA-256 or committed byte end mismatch.";
            if (p.GitBundleDigest.HasValue && p.GitBundleDigest != t.WorktreeManifestDigest)
                return $"Thread {t.ThreadId}: Git package digest mismatch.";
            if (p.AttachmentDigests.Except(t.AttachmentDigests).Any())
                return $"Thread {t.ThreadId}: attachment digest mismatch.";
        }
        return null;
    }

    public static DeletionEligibility Evaluate(SandboxTransaction box, EvacuationManifest m, EvacuationEvidence? evidence,
        LeaseId? evacuationHoldId = null, bool evidenceOnly = false)
    {
        var reasons = new List<string>();
        if (!evidenceOnly)
        {
            foreach (var hold in box.Holds.Where(h => h.HoldId != evacuationHoldId?.Value ||
                         !h.Kind.Equals(nameof(HoldKind.Evacuation), StringComparison.OrdinalIgnoreCase)))
                reasons.Add($"Active {hold.Kind} hold {hold.HoldId} ({hold.OwnerRef}).");
            if (box.Reservations != 0)
                reasons.Add("Active placement reservations remain.");
            if (box.Row.MeshPeerId is not null && box.Control.NetBirdPeerId is null)
                reasons.Add("Missing external NetBird identity for enrolled peer.");
        }
        if (evidence is null)
            reasons.Add("No durable anchor acknowledgement for this manifest.");
        else
        {
            if (Mismatch(box, m, evidence) is { } mismatch)
                reasons.Add(mismatch);
            if (!evidence.Ack.AnchorReachable)
                reasons.Add("Replication anchor unreachable.");
            if (!evidence.Ack.AllTransfersCertain)
                reasons.Add("Uncertain evacuation transfers.");
        }
        var proofs = evidence?.Threads.ToDictionary(p => p.ThreadId);
        foreach (var thread in m.Threads)
        {
            var label = $"{(thread.IsArchived ? "Archived thread" : "Thread")} {thread.ThreadId}";
            var p = proofs?.GetValueOrDefault(thread.ThreadId);
            if (p is null || p.AckedByteEnd < thread.JournalByteLength)
                reasons.Add($"{label}: journal acknowledgement missing or short ({p?.AckedByteEnd ?? 0}/{thread.JournalByteLength} bytes).");
            if ((thread.HasDirtyWorktree || thread.GitRefs.Count > 0 || thread.WorktreeManifestDigest.HasValue) &&
                (p?.GitBundleDigest is null || p.GitBundleDigest != thread.WorktreeManifestDigest))
                reasons.Add($"{label}: durable Git/transfer package acknowledgement required.");
            if (thread.AttachmentDigests.Except(p?.AttachmentDigests ?? []).Any())
                reasons.Add($"{label}: unacknowledged attachments.");
            foreach (var gap in thread.CheckpointGaps ?? [])
                reasons.Add($"{label}: checkpoint gap {gap} requires an audited user exclusion.");
        }
        foreach (var path in m.ScratchDirectories.Except(evidence?.ScratchDirectories ?? []))
            reasons.Add($"Unacknowledged scratch directory {path}.");
        if (m.RetainedArtifactDigests.Except(evidence?.RetainedArtifactDigests ?? []).Any())
            reasons.Add("Unacknowledged retained artifact digests.");
        return new(reasons);
    }
}
