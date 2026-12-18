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
            if (box.Generation != generation || box.Row.OwnerEpoch != epoch.Value || box.Term != term ||
                box.State is SandboxState.Deleting or SandboxState.Deleted)
                return false;
            var rows = box.Db.Set<InventorySnapshot>();
            var row = rows.Find(id.Value, generation.Value);
            var threads = inventory.Threads.ToDictionary(t => t.ThreadId);
            if (row is null)
            {
                row = new InventorySnapshot { SandboxId = id.Value, Generation = generation.Value };
                rows.Add(row);
            }
            else
            {
                var previous = row.Read();
                foreach (var old in previous.Threads)
                {
                    if (threads.TryAdd(old.ThreadId, old))
                        continue;
                    var next = threads[old.ThreadId];
                    if (next.ProjectId != old.ProjectId || next.JournalGeneration < old.JournalGeneration ||
                        (next.JournalGeneration == old.JournalGeneration && (next.CommittedByteEnd < old.CommittedByteEnd ||
                        (next.CommittedByteEnd == old.CommittedByteEnd && next.LastFrameSha256 != old.LastFrameSha256))))
                        return false;
                }
            }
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
    public string InventoryJson { get; set; } = "";
    public string Digest { get; set; } = "";

    public SandboxInventory Read() =>
        Sha256Digest.Compute(InventoryJson).Value == Digest
            ? JsonSerializer.Deserialize<SandboxInventory>(InventoryJson)!
            : throw new InvalidDataException("Sandbox inventory digest mismatch.");
}
