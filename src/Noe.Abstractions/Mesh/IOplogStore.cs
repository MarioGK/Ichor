using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Abstractions.Mesh;

public interface IOplogStore
{
    ValueTask<IReadOnlyList<PeerCursor>> GetCursorsAsync(CancellationToken ct);

    /// <summary>Read one contiguous page after the cursor. Install a required snapshot before pulling deltas.</summary>
    ValueTask<OplogPage> ReadPageAsync(PeerCursor after, int limit, CancellationToken ct);

    /// <summary>Merge in order and persist the contiguous cursor with the mutations. Quarantine future clocks.</summary>
    ValueTask<NoeResult<PeerCursor>> ApplyAsync(PeerIncarnation origin, IReadOnlyList<OplogEntry> entries, CancellationToken ct);
}

public interface IOplogSnapshotSync
{
    ValueTask<OplogSnapshotMeta?> GetLatestAsync(CancellationToken ct);
    ValueTask<Stream> OpenReadAsync(SnapshotId snapshotId, CancellationToken ct);

    /// <summary>Verify the digest, install atomically and rebase unacknowledged local work.</summary>
    ValueTask<NoeResult<SnapshotInstallResult>> InstallAsync(OplogSnapshotMeta snapshot, Stream content, CancellationToken ct);
}
