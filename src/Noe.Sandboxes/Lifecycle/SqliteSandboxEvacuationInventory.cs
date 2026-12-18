using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Primitives;

namespace Noe.Sandboxes.Lifecycle;

/// <summary>Generation-bound local history. The journal/transfer producer publishes an authoritative
/// inventory on initial sync and on changes. Omitting a previously hosted thread never erases it.</summary>
public sealed class SqliteSandboxEvacuationInventory(SandboxLifecycleStore store) : ISandboxEvacuationInventory
{
    public ValueTask<bool> RecordAsync(SandboxId id, JournalGeneration generation, OwnerEpoch epoch,
        AuthorityTerm term, SandboxInventory inventory, CancellationToken ct = default) =>
        store.WithSandbox(id, box =>
        {
            if (inventory.InventoryRevision <= 0 || box.Generation != generation || box.Row.OwnerEpoch != epoch.Value || box.Term != term ||
                box.State is SandboxState.Deleting or SandboxState.Deleted)
                return false;
            var rows = box.Db.Set<InventorySnapshot>();
            var row = rows.Find(id.Value, generation.Value);
            if (row is not null && inventory.InventoryRevision <= row.InventoryRevision)
                return false;
            var threads = inventory.Threads.ToDictionary(t => t.ThreadId);
            if (row is null)
            {
                row = new InventorySnapshot { SandboxId = id.Value, Generation = generation.Value };
                rows.Add(row);
            }
            else
            {
                var previous = row.Read();
                var auditId = inventory.SupersessionAuditEntryId;
                bool supersede = !string.IsNullOrWhiteSpace(auditId);
                foreach (var old in previous.Threads)
                {
                    if (threads.TryAdd(old.ThreadId, old))
                        continue;
                    var next = threads[old.ThreadId];
                    if (next.ProjectId != old.ProjectId || next.JournalGeneration < old.JournalGeneration ||
                        (next.JournalGeneration == old.JournalGeneration && (next.CommittedByteEnd < old.CommittedByteEnd ||
                        (next.CommittedByteEnd == old.CommittedByteEnd && next.LastFrameSha256 != old.LastFrameSha256))))
                        return false;

                    bool expanded = next.GitRefs.Except(old.GitRefs, StringComparer.Ordinal).Any() ||
                        (next.HasDirtyWorktree && !old.HasDirtyWorktree);
                    if (expanded && next.GitBundleDigest == old.GitBundleDigest)
                        threads[old.ThreadId] = next = next with { GitBundleDigest = null };
                    if (supersede)
                        continue;
                    // A changed transfer package could silently replace dirty files. Require an
                    // audited revision for that change, even if the journal also advanced.
                    if (old.GitBundleDigest.HasValue && next.GitBundleDigest.HasValue &&
                        next.GitBundleDigest != old.GitBundleDigest)
                        return false;
                    threads[old.ThreadId] = next with
                    {
                        AttachmentDigests = old.AttachmentDigests.Union(next.AttachmentDigests).ToArray(),
                        CheckpointGaps = old.CheckpointGaps.Union(next.CheckpointGaps).ToArray(),
                        GitRefs = old.GitRefs.Union(next.GitRefs).ToArray(),
                        HasDirtyWorktree = old.HasDirtyWorktree || next.HasDirtyWorktree,
                        GitBundleDigest = next.GitBundleDigest ?? (expanded ? null : old.GitBundleDigest)
                    };
                }
                if (supersede)
                {
                    if (box.Db.Set<InventorySupersession>().Find(auditId) is not null)
                        return false;
                    box.Db.Add(new InventorySupersession(auditId!, id.Value, generation.Value,
                        inventory.InventoryRevision, row.InventoryJson, box.NowMs));
                }
                else
                {
                    inventory = inventory with
                    {
                        ScratchDirectories = previous.ScratchDirectories.Union(inventory.ScratchDirectories).ToArray(),
                        RetainedArtifactDigests = previous.RetainedArtifactDigests.Union(inventory.RetainedArtifactDigests).ToArray()
                    };
                }
            }
            row.InventoryRevision = inventory.InventoryRevision;
            row.InventoryJson = JsonSerializer.Serialize(inventory with { Threads = threads.Values.ToArray() });
            row.Digest = Sha256Digest.Compute(row.InventoryJson).Value;
            return true;
        }, ct);

    public SandboxInventory? Read(IWriteUnit unit, SandboxId sandboxId, JournalGeneration generation)
    {
        using var db = LifecycleDb.Open(unit);
        return db.Set<InventorySnapshot>().Find(sandboxId.Value, generation.Value)?.Read();
    }
}

internal sealed class InventorySnapshot
{
    public required string SandboxId { get; init; }
    public long Generation { get; init; }
    public long InventoryRevision { get; set; }
    public string InventoryJson { get; set; } = "";
    public string Digest { get; set; } = "";

    public SandboxInventory Read()
    {
        if (Sha256Digest.Compute(InventoryJson).Value != Digest ||
            JsonSerializer.Deserialize<SandboxInventory>(InventoryJson) is not { } data ||
            data.InventoryRevision != InventoryRevision)
            throw new InvalidDataException("Sandbox inventory digest or revision mismatch.");
        return data;
    }
}

internal sealed record InventorySupersession(string AuditEntryId, string SandboxId, long Generation,
    long InventoryRevision, string PreviousInventoryJson, long RecordedAtMs);
