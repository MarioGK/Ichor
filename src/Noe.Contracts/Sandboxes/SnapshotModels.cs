using System.Text.Json;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Contracts.Sandboxes;

/// <summary>
/// Expanded golden-snapshot cache stamp covering every immutable snapshot dimension (§10.8).
/// </summary>
public sealed record SnapshotStamp(
    Sha256Digest TemplateDigest,
    Sha256Digest SetupScriptDigest,
    string NoeVersion,
    IReadOnlyDictionary<string, string> CliVersions,
    string Region,
    SandboxPoolType RuntimeType,
    int DiskGb,
    string Architecture,
    IReadOnlyDictionary<string, string>? TemplateSettings = null)
{
    public Sha256Digest ComputeDigest()
    {
        string json = JsonSerializer.Serialize(this, NoeJsonConventions.Options);
        string canonical = NoeJsonConventions.Canonicalize(json);
        return Sha256Digest.Compute(canonical);
    }

    public NoeResult<SnapshotStamp> Validate()
    {
        if (string.IsNullOrEmpty(TemplateDigest.Value))
            return NoeResult<SnapshotStamp>.Failure(NoeErrorCode.ValidationFailed, "TemplateDigest is required.");
        if (string.IsNullOrEmpty(SetupScriptDigest.Value))
            return NoeResult<SnapshotStamp>.Failure(NoeErrorCode.ValidationFailed, "SetupScriptDigest is required.");
        if (string.IsNullOrWhiteSpace(NoeVersion))
            return NoeResult<SnapshotStamp>.Failure(NoeErrorCode.ValidationFailed, "NoeVersion is required.");
        if (string.IsNullOrWhiteSpace(Region))
            return NoeResult<SnapshotStamp>.Failure(NoeErrorCode.ValidationFailed, "Region is required.");
        if (string.IsNullOrWhiteSpace(Architecture))
            return NoeResult<SnapshotStamp>.Failure(NoeErrorCode.ValidationFailed, "Architecture is required.");
        if (DiskGb <= 0)
            return NoeResult<SnapshotStamp>.Failure(NoeErrorCode.ValidationFailed, "DiskGb must be positive.");
        if (RuntimeType == SandboxPoolType.Vm && DiskGb > SandboxDefaults.VmMaxDiskGb)
        {
            return NoeResult<SnapshotStamp>.Failure(
                NoeErrorCode.ValidationFailed,
                $"VM snapshot disk_gb ({DiskGb}) exceeds the maximum of {SandboxDefaults.VmMaxDiskGb} GB.");
        }

        return NoeResult<SnapshotStamp>.Success(this);
    }
}

/// <summary>
/// Result of creating a sandbox snapshot (§10.2, §10.8, §22).
/// </summary>
public sealed record SnapshotOutcome(
    SnapshotId SnapshotId,
    SandboxExternalId SourceSandboxExternalId,
    SnapshotMode Mode,
    SandboxPoolType RuntimeType,
    string Region,
    int DiskGb,
    long StoredBytes,
    Sha256Digest StampDigest,
    bool CredentialFreeVerified,
    DateTimeOffset CreatedAtUtc,
    string? ExternalSnapshotRef = null)
{
    public decimal EstimatedMonthlyStorageUsd =>
        SandboxCostEstimate.ComputeStorageUsd(StoredBytes);
}

/// <summary>
/// Request to build a credential-free golden snapshot via builder mode (§10.8, S05).
/// </summary>
public sealed record SnapshotBuildRequest(
    string PoolName,
    SnapshotStamp Stamp,
    SnapshotMode Mode = SnapshotMode.Filesystem,
    bool VerifyTwoChildHygiene = true);

/// <summary>
/// Result of the two-child snapshot hygiene verification gate (§10.8, RG2).
/// </summary>
public sealed record SnapshotHygieneReport(
    SnapshotId SnapshotId,
    bool Passed,
    bool DistinctPeerIdentities,
    bool EmptyCredentialStores,
    bool IndependentStorage,
    DateTimeOffset VerifiedAtUtc,
    IReadOnlyList<string>? Failures = null);
