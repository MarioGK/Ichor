using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Registry.Skills;

/// <summary>
/// Hash-locked skill manager implementing <see cref="ISkillRegistry"/>.
/// Handles <c>SKILL.md</c> parsing, canonical directory SHA-256 hashing and verification,
/// origin/permission tracking, privileged-shadowing owner approval (D13 / Astra H19),
/// immutable per-run skill pins, and deterministic sandbox sync manifests.
/// </summary>
public sealed partial class SkillRegistryService : ISkillRegistry, IDisposable
{
    private readonly ISkillStore _store;
    private readonly IPolicyEngine? _policyEngine;
    private readonly SkillFrontmatterParser _parser;
    private readonly SkillBundleHasher _hasher;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _mutationGate = new(1, 1);
    private int _disposed;

    public SkillRegistryService(
        ISkillStore store,
        IPolicyEngine? policyEngine = null,
        SkillFrontmatterParser? parser = null,
        SkillBundleHasher? hashProvider = null,
        TimeProvider? timeProvider = null)
    {
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _policyEngine = policyEngine;
        _parser = parser ?? SkillFrontmatterParser.Default;
        _hasher = hashProvider ?? SkillBundleHasher.Default;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _mutationGate.Dispose();
        }
    }

    /// <inheritdoc />
    public async ValueTask<SkillManifest?> GetAsync(SkillId skillId, CancellationToken ct = default)
    {
        var record = await _store.GetByIdAsync(skillId, ct).ConfigureAwait(false);
        return record is { ApprovalStatus: SkillApprovalStatus.Approved }
            ? record.ToManifest()
            : null;
    }

    /// <inheritdoc />
    public async ValueTask<NoeResult<SkillManifest>> PublishAsync(
        SkillManifest manifest,
        Sha256Digest? expectedDigest,
        RequestId? ownerApproval,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(manifest);

        var origin = SkillSourceOriginExtensions.FromContractOrigin(manifest.Origin);

        // A request ID is only an approval if an owner issued it for exactly this skill and digest.
        ApprovalAuthResult? preverified = null;
        if (ownerApproval is { } requestId)
        {
            if (!TryConsumeShadowApproval(requestId, manifest.Name, manifest.Digest, manifest.ProjectId, out var issued))
            {
                return NoeResult<SkillManifest>.Failure(
                    NoeErrorCode.PolicyDenied,
                    $"Owner approval '{requestId.Value}' is unknown, expired, already used, or not bound to skill '{manifest.Name}' with digest '{manifest.Digest}'.");
            }

            preverified = new ApprovalAuthResult(ApprovalAuthKind.Authorized, ApprovedBy: issued.ApprovedBy, RequestId: requestId);
        }

        var request = new SkillRegistrationRequest(
            Name: manifest.Name,
            Description: manifest.Name,
            Version: SkillFrontmatterParser.DefaultVersion,
            Origin: origin,
            Digest: manifest.Digest,
            Permissions: manifest.Permissions,
            SkillId: manifest.SkillId,
            ProjectId: manifest.ProjectId,
            Revision: manifest.Revision,
            ExpectedDigest: expectedDigest,
            OwnerApproval: null);

        var registered = await RegisterSkillCoreAsync(request, preverified, ct).ConfigureAwait(false);

        if (!registered.IsSuccess)
        {
            return NoeResult<SkillManifest>.Failure(registered.Error);
        }

        if (registered.Value.ApprovalStatus != SkillApprovalStatus.Approved)
        {
            return NoeResult<SkillManifest>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Skill '{manifest.Name}' ({manifest.Origin}) attempts to shadow a built-in or privileged skill and remains {registered.Value.ApprovalStatus} until explicit owner approval.");
        }

        return NoeResult<SkillManifest>.Success(registered.Value.ToManifest());
    }

    /// <summary>
    /// Validates a skill bundle directory (symlink-escape check + canonical SHA-256 digest),
    /// parses <c>SKILL.md</c>, and registers the skill with origin, permission, and shadowing enforcement.
    /// </summary>
    public async ValueTask<NoeResult<SkillRecord>> RegisterFromDirectoryAsync(
        string skillDirectory,
        SkillSourceOrigin? originOverride = null,
        ProjectId? projectId = null,
        GitRevision? revision = null,
        string? sourceUri = null,
        bool? isPrivilegedOverride = null,
        SkillOwnerApproval? ownerApproval = null,
        SkillId? skillId = null,
        Sha256Digest? expectedDigest = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(skillDirectory);

        // Hash the directory FIRST so any symlink escape (including SKILL.md itself) is rejected fail-closed before reading.
        var digestResult = await _hasher.ComputeDirectoryDigestAsync(skillDirectory, ct).ConfigureAwait(false);
        if (!digestResult.IsSuccess)
        {
            return NoeResult<SkillRecord>.Failure(digestResult.Error);
        }

        var skillFilePath = Path.Combine(Path.GetFullPath(skillDirectory), "SKILL.md");
        var parseResult = await _parser.ParseFileAsync(skillFilePath, ct).ConfigureAwait(false);
        if (!parseResult.IsSuccess)
        {
            return NoeResult<SkillRecord>.Failure(parseResult.Error);
        }

        var parsed = parseResult.Value;
        // The bundle's own frontmatter is untrusted: a self-declared 'origin: built-in' must never exempt it from
        // shadowing checks. Only the caller, who knows where the bundle came from, sets the origin (T15-M1).
        var origin = originOverride ?? SkillSourceOrigin.Workspace;

        var request = new SkillRegistrationRequest(
            Name: parsed.Name,
            Description: parsed.Description,
            Version: parsed.Version,
            Origin: origin,
            Digest: digestResult.Value.Digest,
            Permissions: parsed.Permissions,
            SkillId: skillId,
            ProjectId: projectId,
            Revision: revision,
            SourceUri: sourceUri,
            IsPrivilegedOverride: isPrivilegedOverride,
            ExpectedDigest: expectedDigest,
            OwnerApproval: ownerApproval,
            BundleFiles: digestResult.Value.Files);

        return await RegisterSkillAsync(request, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Registers or updates a skill record. If any non-<see cref="SkillSourceOrigin.BuiltIn"/> skill (repository,
    /// workspace, local import or URL) declares the same name as an active
    /// <see cref="SkillSourceOrigin.BuiltIn"/> or privileged skill without valid owner approval,
    /// it is stored as <see cref="SkillApprovalStatus.PendingApproval"/> and does NOT shadow the active skill.
    /// </summary>
    public ValueTask<NoeResult<SkillRecord>> RegisterSkillAsync(
        SkillRegistrationRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        return RegisterSkillCoreAsync(request, preverifiedApproval: null, ct);
    }

    public ValueTask<SkillRecord?> GetRecordAsync(SkillId skillId, CancellationToken ct = default) =>
        _store.GetByIdAsync(skillId, ct);

    /// <summary>
    /// Resolves the currently active <see cref="SkillApprovalStatus.Approved"/> skill for <paramref name="name"/>.
    /// Pending or rejected shadowing candidates are never returned.
    /// </summary>
    public async ValueTask<SkillRecord?> GetActiveByNameAsync(
        string name,
        ProjectId? projectId = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        var all = await _store.ListAllAsync(ct).ConfigureAwait(false);
        var active = SkillSyncManifestBuilder.ResolveActiveByPrecedence(all, projectId);
        return active.FirstOrDefault(s => s.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
    }

    /// <summary>
    /// Lists all active <see cref="SkillApprovalStatus.Approved"/> skills (one winner per skill name).
    /// </summary>
    public async ValueTask<IReadOnlyList<SkillRecord>> ListActiveAsync(
        ProjectId? projectId = null,
        CancellationToken ct = default)
    {
        var all = await _store.ListAllAsync(ct).ConfigureAwait(false);
        return SkillSyncManifestBuilder.ResolveActiveByPrecedence(all, projectId);
    }

    private async ValueTask<NoeResult<SkillRecord>> RegisterSkillCoreAsync(
        SkillRegistrationRequest request,
        ApprovalAuthResult? preverifiedApproval,
        CancellationToken ct)
    {
        if (!SkillFrontmatterParser.IsValidSkillName(request.Name))
        {
            return NoeResult<SkillRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Invalid skill name '{request.Name}'.");
        }

        if (string.IsNullOrWhiteSpace(request.Description) || request.Description.Length > SkillFrontmatterParser.MaxDescriptionLength)
        {
            return NoeResult<SkillRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                "Skill description must be non-empty and within allowed length.");
        }

        if (!SkillFrontmatterParser.IsValidVersion(request.Version))
        {
            return NoeResult<SkillRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Invalid skill version '{request.Version}'.");
        }

        if (string.IsNullOrEmpty(request.Digest.Value))
        {
            return NoeResult<SkillRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                "Skill SHA-256 digest is required.");
        }

        if (request.Origin == SkillSourceOrigin.Repository && request.Revision is null)
        {
            return NoeResult<SkillRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Repository skill '{request.Name}' requires a Git revision commit.");
        }

        foreach (var permission in request.Permissions)
        {
            if (!SkillFrontmatterParser.IsValidPermission(permission))
            {
                return NoeResult<SkillRecord>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Invalid skill permission '{permission}'.");
            }
        }

        var normalizedPermissions = SkillPermissionClassifier.Normalize(request.Permissions);
        var isPrivileged = request.IsPrivilegedOverride ?? SkillPermissionClassifier.IsPrivileged(normalizedPermissions);

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var targetId = request.SkillId ?? SkillId.New();
            var existingById = await _store.GetByIdAsync(targetId, ct).ConfigureAwait(false);

            if (request.ExpectedDigest is { } expected)
            {
                if (existingById is null)
                {
                    return NoeResult<SkillRecord>.Failure(
                        NoeErrorCode.Conflict,
                        $"Skill '{targetId}' does not exist; expected prior digest '{expected}'.");
                }

                if (existingById.Digest != expected)
                {
                    return NoeResult<SkillRecord>.Failure(
                        NoeErrorCode.Conflict,
                        $"Optimistic digest mismatch for skill '{targetId}': expected '{expected}', found '{existingById.Digest}'.");
                }
            }

            var allSkills = await _store.ListAllAsync(ct).ConfigureAwait(false);
            var shadowedTarget = FindProtectedShadowTarget(allSkills, targetId, request.Name, request.Origin, request.ProjectId);

            var now = _timeProvider.GetUtcNow();
            var approvalStatus = SkillApprovalStatus.Approved;
            string? approvedBy = null;
            RequestId? approvalRequestId = null;
            DateTimeOffset? approvedAt = null;
            SkillId? shadowsSkillId = shadowedTarget?.SkillId;

            if (shadowedTarget is not null)
            {
                // An owner approval carries over only to the exact shadowing it approved: same name, same shadowed
                // skill, same project scope and digest, and an approval an owner actually recorded. A skill that was
                // auto-approved while it shadowed nothing cannot keep its SkillId and digest and be renamed onto a
                // protected skill without fresh owner approval (R-RET15A H2).
                var isSameApprovedDigest = existingById is not null
                    && existingById.ApprovalStatus == SkillApprovalStatus.Approved
                    && existingById.ApprovedBy is not null
                    && existingById.Digest == request.Digest
                    && existingById.Name.Equals(request.Name, StringComparison.OrdinalIgnoreCase)
                    && existingById.ShadowsSkillId == shadowedTarget.SkillId
                    && existingById.ProjectId == request.ProjectId;

                if (isSameApprovedDigest && request.OwnerApproval is null && preverifiedApproval is null)
                {
                    approvalStatus = SkillApprovalStatus.Approved;
                    approvedBy = existingById!.ApprovedBy;
                    approvalRequestId = existingById.ApprovalRequestId;
                    approvedAt = existingById.ApprovedAt;
                }
                else
                {
                    var auth = preverifiedApproval ?? await AuthorizeOwnerApprovalAsync(
                        request.OwnerApproval,
                        candidateName: request.Name,
                        targetResourceId: shadowedTarget.SkillId.Value,
                        projectId: request.ProjectId,
                        ct).ConfigureAwait(false);

                    if (auth.Kind == ApprovalAuthKind.Denied)
                    {
                        return NoeResult<SkillRecord>.Failure(
                            NoeErrorCode.PolicyDenied,
                            auth.Reason ?? "Owner authorization denied for privileged skill shadowing.");
                    }

                    if (auth.Kind == ApprovalAuthKind.Authorized)
                    {
                        approvalStatus = SkillApprovalStatus.Approved;
                        approvedBy = auth.ApprovedBy;
                        approvalRequestId = auth.RequestId;
                        approvedAt = now;
                    }
                    else
                    {
                        approvalStatus = SkillApprovalStatus.PendingApproval;
                    }
                }
            }

            var record = new SkillRecord(
                SkillId: targetId,
                Name: request.Name,
                Description: request.Description.Trim(),
                Version: request.Version.Trim(),
                Origin: request.Origin,
                Digest: request.Digest,
                Permissions: normalizedPermissions,
                IsPrivileged: isPrivileged,
                ApprovalStatus: approvalStatus,
                ApprovedBy: approvedBy,
                ApprovalRequestId: approvalRequestId,
                ApprovedAt: approvedAt,
                RegisteredAt: existingById?.RegisteredAt ?? now,
                UpdatedAt: now,
                ProjectId: request.ProjectId,
                Revision: request.Revision,
                SourceUri: request.SourceUri,
                ShadowsSkillId: shadowsSkillId,
                BundleFiles: request.BundleFiles);

            await _store.UpsertSkillAsync(record, ct).ConfigureAwait(false);
            return NoeResult<SkillRecord>.Success(record);
        }
        finally
        {
            _mutationGate.Release();
        }
    }
}
