using System.Collections.Immutable;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Registry.Skills;

/// <summary>
/// Provenance classification for a registered skill bundle.
/// </summary>
public enum SkillSourceOrigin
{
    BuiltIn,
    Workspace,
    Repository,
    LocalImport,
    Url
}

/// <summary>
/// Approval lifecycle state for a skill registration.
/// </summary>
public enum SkillApprovalStatus
{
    Approved,
    PendingApproval,
    Rejected
}

/// <summary>
/// Execution harnesses supported by the sandbox skill sync manifest (§13).
/// </summary>
public enum SkillHarnessKind
{
    DirectApi,
    ClaudeCode,
    Codex,
    OpenCode,
    Antigravity,
    Pi
}

/// <summary>
/// Helper conversions between <see cref="SkillSourceOrigin"/> and the contract <see cref="SkillOrigin"/>.
/// </summary>
public static class SkillSourceOriginExtensions
{
    public static SkillOrigin ToContractOrigin(this SkillSourceOrigin origin) => origin switch
    {
        SkillSourceOrigin.BuiltIn => SkillOrigin.BuiltIn,
        SkillSourceOrigin.Workspace => SkillOrigin.Project,
        SkillSourceOrigin.Repository => SkillOrigin.Repository,
        SkillSourceOrigin.LocalImport => SkillOrigin.Global,
        SkillSourceOrigin.Url => SkillOrigin.Global,
        _ => throw new ArgumentOutOfRangeException(nameof(origin), origin, "Unknown skill source origin.")
    };

    public static SkillSourceOrigin FromContractOrigin(SkillOrigin origin) => origin switch
    {
        SkillOrigin.BuiltIn => SkillSourceOrigin.BuiltIn,
        SkillOrigin.Project => SkillSourceOrigin.Workspace,
        SkillOrigin.Repository => SkillSourceOrigin.Repository,
        SkillOrigin.Global => SkillSourceOrigin.LocalImport,
        _ => throw new ArgumentOutOfRangeException(nameof(origin), origin, "Unknown contract skill origin.")
    };

    public static bool TryParse(string? raw, out SkillSourceOrigin origin)
    {
        origin = default;
        if (string.IsNullOrWhiteSpace(raw))
        {
            return false;
        }

        switch (raw.Trim().ToLowerInvariant())
        {
            case "builtin":
            case "built-in":
            case "built_in":
                origin = SkillSourceOrigin.BuiltIn;
                return true;
            case "workspace":
            case "project":
                origin = SkillSourceOrigin.Workspace;
                return true;
            case "repository":
            case "repo":
                origin = SkillSourceOrigin.Repository;
                return true;
            case "localimport":
            case "local-import":
            case "local_import":
            case "global":
                origin = SkillSourceOrigin.LocalImport;
                return true;
            case "url":
            case "remote":
                origin = SkillSourceOrigin.Url;
                return true;
            default:
                return false;
        }
    }
}

/// <summary>
/// Classifies declared skill permissions to identify privileged skills (D13 / Astra H19 / §11.4).
/// </summary>
public static class SkillPermissionClassifier
{
    /// <summary>
    /// Returns <see langword="true"/> if a single permission token is strictly read-only.
    /// </summary>
    public static bool IsReadOnlyPermission(string permission)
    {
        if (string.IsNullOrWhiteSpace(permission))
        {
            return false;
        }

        var trimmed = permission.Trim();
        return trimmed.Equals("read", StringComparison.OrdinalIgnoreCase)
            || (trimmed.StartsWith("read:", StringComparison.OrdinalIgnoreCase)
                && trimmed.Length > 5
                && !trimmed.Contains('*', StringComparison.Ordinal));
    }

    /// <summary>
    /// Returns <see langword="true"/> when any declared permission extends beyond read-only access.
    /// </summary>
    public static bool IsPrivileged(IEnumerable<string> permissions)
    {
        ArgumentNullException.ThrowIfNull(permissions);
        foreach (var permission in permissions)
        {
            if (!IsReadOnlyPermission(permission))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>
    /// Normalizes, deduplicates, and sorts permissions ordinally for deterministic storage and sync manifests.
    /// </summary>
    public static ImmutableArray<string> Normalize(IEnumerable<string>? permissions)
    {
        if (permissions is null)
        {
            return [];
        }

        var set = new HashSet<string>(StringComparer.Ordinal);
        foreach (var permission in permissions)
        {
            var trimmed = permission.Trim();
            if (trimmed.Length > 0)
            {
                set.Add(trimmed);
            }
        }

        if (set.Count == 0)
        {
            return [];
        }

        var sorted = set.ToArray();
        Array.Sort(sorted, StringComparer.Ordinal);
        return [.. sorted];
    }
}

/// <summary>
/// Policy capabilities checked by the skill manager.
/// </summary>
public static class SkillCapabilities
{
    public static readonly Capability ApproveShadow = new("skill.shadow.approve");
}

/// <summary>
/// Result of parsing a <c>SKILL.md</c> document.
/// </summary>
public sealed record ParsedSkillDocument(
    string Name,
    string Description,
    ImmutableArray<string> Permissions,
    string Version,
    SkillSourceOrigin? DeclaredOrigin,
    string Body,
    Sha256Digest DocumentDigest);

/// <summary>
/// A single canonicalized file entry inside a skill bundle directory.
/// </summary>
public sealed record SkillBundleFileEntry(
    string RelativePath,
    Sha256Digest Digest,
    long ByteLength);

/// <summary>
/// Canonical SHA-256 digest of a skill bundle directory and its sorted file entries.
/// </summary>
public sealed record SkillBundleDigest(
    Sha256Digest Digest,
    ImmutableArray<SkillBundleFileEntry> Files);

/// <summary>
/// Full metadata record persisted for a skill in the registry.
/// </summary>
public sealed record SkillRecord(
    SkillId SkillId,
    string Name,
    string Description,
    string Version,
    SkillSourceOrigin Origin,
    Sha256Digest Digest,
    ImmutableArray<string> Permissions,
    bool IsPrivileged,
    SkillApprovalStatus ApprovalStatus,
    string? ApprovedBy,
    RequestId? ApprovalRequestId,
    DateTimeOffset? ApprovedAt,
    DateTimeOffset RegisteredAt,
    DateTimeOffset UpdatedAt,
    ProjectId? ProjectId = null,
    GitRevision? Revision = null,
    string? SourceUri = null,
    SkillId? ShadowsSkillId = null,
    ImmutableArray<SkillBundleFileEntry> BundleFiles = default)
{
    public ImmutableArray<SkillBundleFileEntry> BundleFiles { get; init; } = BundleFiles.IsDefault ? [] : BundleFiles;
    public ImmutableArray<string> Permissions { get; init; } = Permissions.IsDefault ? [] : Permissions;

    public SkillOrigin ContractOrigin => Origin.ToContractOrigin();

    public SkillManifest ToManifest() =>
        new(SkillId, Name, ContractOrigin, Digest, Permissions, ProjectId, Revision);
}

/// <summary>
/// Immutable per-run skill pin locking the exact skill version and SHA-256 digest.
/// </summary>
public sealed record ResolvedSkillPin(
    RunId RunId,
    SkillId SkillId,
    string Name,
    string Version,
    Sha256Digest Digest,
    SkillSourceOrigin Origin,
    ImmutableArray<string> Permissions,
    bool IsPrivileged,
    DateTimeOffset PinnedAt,
    ImmutableArray<SkillBundleFileEntry> BundleFiles = default)
{
    public ImmutableArray<string> Permissions { get; init; } = Permissions.IsDefault ? [] : Permissions;
    public ImmutableArray<SkillBundleFileEntry> BundleFiles { get; init; } = BundleFiles.IsDefault ? [] : BundleFiles;

    public SkillPin ToContractPin() => new(RunId, SkillId, Digest);
}

/// <summary>
/// Owner approval evidence for permitting a repository or workspace skill to shadow a built-in or privileged skill.
/// </summary>
public sealed record SkillOwnerApproval(
    Principal? Approver = null,
    string? ApprovedBy = null,
    RequestId? ApprovalRequestId = null,
    bool ExplicitApproved = false)
{
    public static SkillOwnerApproval ForOwner(Principal approver, RequestId? approvalRequestId = null)
    {
        ArgumentNullException.ThrowIfNull(approver);
        return new(
            Approver: approver,
            ApprovedBy: approver.UserId?.Value ?? approver.ExternalLogin ?? approver.PeerId?.Value,
            ApprovalRequestId: approvalRequestId ?? RequestId.New(),
            ExplicitApproved: true);
    }

    public static SkillOwnerApproval Explicit(string approvedBy, RequestId? approvalRequestId = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(approvedBy);
        return new(
            Approver: null,
            ApprovedBy: approvedBy.Trim(),
            ApprovalRequestId: approvalRequestId ?? RequestId.New(),
            ExplicitApproved: true);
    }
}

/// <summary>
/// Request to register or update a skill record in <see cref="SkillRegistryService"/>.
/// </summary>
public sealed record SkillRegistrationRequest(
    string Name,
    string Description,
    string Version,
    SkillSourceOrigin Origin,
    Sha256Digest Digest,
    ImmutableArray<string> Permissions,
    SkillId? SkillId = null,
    ProjectId? ProjectId = null,
    GitRevision? Revision = null,
    string? SourceUri = null,
    bool? IsPrivilegedOverride = null,
    Sha256Digest? ExpectedDigest = null,
    SkillOwnerApproval? OwnerApproval = null,
    ImmutableArray<SkillBundleFileEntry> BundleFiles = default)
{
    public ImmutableArray<string> Permissions { get; init; } = Permissions.IsDefault ? [] : Permissions;
    public ImmutableArray<SkillBundleFileEntry> BundleFiles { get; init; } = BundleFiles.IsDefault ? [] : BundleFiles;
}

/// <summary>
/// Harness-specific mount/discovery target for a synced skill inside a sandbox.
/// </summary>
public sealed record HarnessSkillTarget(
    SkillHarnessKind Harness,
    string TargetPath);

/// <summary>
/// Deterministic entry describing a single skill to synchronize into a sandbox.
/// </summary>
public sealed record SkillSyncEntry(
    SkillId SkillId,
    string Name,
    string Version,
    SkillSourceOrigin Origin,
    Sha256Digest Digest,
    string TargetPath,
    ImmutableArray<string> Permissions,
    bool IsPrivileged,
    ImmutableArray<SkillBundleFileEntry> Files,
    ImmutableArray<HarnessSkillTarget> HarnessTargets)
{
    public ImmutableArray<string> Permissions { get; init; } = Permissions.IsDefault ? [] : Permissions;
    public ImmutableArray<SkillBundleFileEntry> Files { get; init; } = Files.IsDefault ? [] : Files;
    public ImmutableArray<HarnessSkillTarget> HarnessTargets { get; init; } = HarnessTargets.IsDefault ? [] : HarnessTargets;
}

/// <summary>
/// Deterministic sandbox synchronization manifest for bootstrapping skills across harnesses.
/// </summary>
public sealed record SkillSyncManifest(
    int FormatVersion,
    string BaseDirectory,
    RunId? RunId,
    ImmutableArray<SkillSyncEntry> Entries,
    Sha256Digest ManifestDigest)
{
    public ImmutableArray<SkillSyncEntry> Entries { get; init; } = Entries.IsDefault ? [] : Entries;

    public string ToCanonicalJson() => SkillSyncManifestBuilder.SerializeCanonicalPayload(this);
}

/// <summary>
/// Incremental SHA-256 diff between a desired sync manifest and skills already materialized in a sandbox.
/// </summary>
public sealed record IncrementalSkillSyncPlan(
    ImmutableArray<SkillSyncEntry> ToInstall,
    ImmutableArray<SkillSyncEntry> ToUpdate,
    ImmutableArray<string> ToRemove,
    ImmutableArray<string> Unchanged);

/// <summary>
/// Configuration options for registering the Noe skills subsystem.
/// </summary>
public sealed class NoeSkillsOptions
{
    /// <summary>
    /// Optional path to a JSON file used by <see cref="JsonFileSkillStore"/>.
    /// When null or empty, <see cref="InMemorySkillStore"/> is registered.
    /// </summary>
    public string? StoreFilePath { get; set; }

    /// <summary>
    /// Default sandbox root path used when generating sync manifests.
    /// </summary>
    public string SandboxSkillsRoot { get; set; } = SkillSyncManifestBuilder.DefaultSandboxSkillsRoot;
}
