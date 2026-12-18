using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Abstractions.Sandboxes;

/// <summary>
/// Credential-free golden snapshot builder and two-child hygiene verification pipeline (§10.8, S05).
/// </summary>
public interface ISandboxSnapshotPipeline
{
    ValueTask<SnapshotOutcome?> FindByStampAsync(Sha256Digest stampDigest, CancellationToken ct);
    ValueTask<NoeResult<SnapshotOutcome>> BuildGoldenSnapshotAsync(SnapshotBuildRequest request, CancellationToken ct);
    ValueTask<NoeResult<SnapshotHygieneReport>> VerifyTwoChildHygieneAsync(SnapshotId snapshotId, CancellationToken ct);
    ValueTask<IReadOnlyList<SnapshotOutcome>> ListSnapshotsAsync(string? poolName, CancellationToken ct);
}
