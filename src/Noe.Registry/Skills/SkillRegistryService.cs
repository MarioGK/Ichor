using System.Collections.Concurrent;
using System.Collections.Immutable;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Registry.Skills;

/// <summary>
/// Hash-locked skill manager implementing <see cref="ISkillRegistry"/>.
/// Handles <c>SKILL.md</c> parsing, canonical directory SHA-256 hashing and verification,
/// origin/permission tracking, privileged-shadowing owner approval (D13 / Astra H19),
/// immutable per-run skill pins, and deterministic sandbox sync manifests.
/// </summary>
public sealed class SkillRegistryService : ISkillRegistry
{
    private readonly ISkillStore _store;
    private readonly IPolicyEngine? _policyEngine;
    private readonly SkillFrontmatterParser _parser;
    private readonly SkillBundleHasher _hasher;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _mutationGate = new(1, 1);

    /// <summary>Default lifetime of an owner-issued shadow approval.</summary>
    public static readonly TimeSpan DefaultShadowApprovalTtl = TimeSpan.FromHours(1);

    /// <summary>Owner-issued approvals, each bound to one exact skill name, digest and project (T15-M1).</summary>
    private readonly ConcurrentDictionary<RequestId, IssuedShadowApproval> _shadowApprovals = new();

    private sealed record IssuedShadowApproval(
        string SkillName,
        Sha256Digest Digest,
        ProjectId? ProjectId,
        string ApprovedBy,
        DateTimeOffset ExpiresAt);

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
    /// Records an owner's approval to publish exactly <paramref name="skillName"/> at <paramref name="digest"/> over a
    /// built-in or privileged skill, and returns the request ID to pass to <see cref="PublishAsync"/>. The approval is
    /// single-use, expires, and is checked like <see cref="ApprovePendingSkillAsync"/> (Owner principal, then policy).
    /// </summary>
    public async ValueTask<NoeResult<RequestId>> IssueShadowApprovalAsync(
        Principal owner,
        string skillName,
        Sha256Digest digest,
        ProjectId? projectId = null,
        TimeSpan? ttl = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(owner);
        if (!SkillFrontmatterParser.IsValidSkillName(skillName) || string.IsNullOrEmpty(digest.Value))
        {
            return NoeResult<RequestId>.Failure(NoeErrorCode.ValidationFailed, "A valid skill name and SHA-256 digest are required.");
        }

        var lifetime = ttl ?? DefaultShadowApprovalTtl;
        if (lifetime <= TimeSpan.Zero || lifetime > TimeSpan.FromDays(1))
        {
            return NoeResult<RequestId>.Failure(NoeErrorCode.ValidationFailed, "Shadow approval lifetime must be positive and at most one day.");
        }

        var requestId = RequestId.New();
        var auth = await AuthorizeOwnerApprovalAsync(
            SkillOwnerApproval.ForOwner(owner, requestId),
            candidateName: skillName,
            targetResourceId: skillName,
            projectId: projectId,
            ct).ConfigureAwait(false);
        if (auth.Kind != ApprovalAuthKind.Authorized)
        {
            return NoeResult<RequestId>.Failure(
                NoeErrorCode.PolicyDenied,
                auth.Reason ?? "Only an authorized Owner may approve shadowing a built-in or privileged skill.");
        }

        var now = _timeProvider.GetUtcNow();
        foreach (var (id, stale) in _shadowApprovals)
        {
            if (stale.ExpiresAt <= now)
            {
                _shadowApprovals.TryRemove(id, out _);
            }
        }

        _shadowApprovals[requestId] = new IssuedShadowApproval(
            skillName, digest, projectId, auth.ApprovedBy ?? "owner", now + lifetime);
        return NoeResult<RequestId>.Success(requestId);
    }

    /// <summary>Spends a matching, unexpired approval exactly once. A mismatch leaves it for its intended publish.</summary>
    private bool TryConsumeShadowApproval(
        RequestId requestId,
        string skillName,
        Sha256Digest digest,
        ProjectId? projectId,
        out IssuedShadowApproval issued)
    {
        issued = null!;
        if (!_shadowApprovals.TryGetValue(requestId, out var found))
        {
            return false;
        }

        if (found.ExpiresAt <= _timeProvider.GetUtcNow())
        {
            _shadowApprovals.TryRemove(new KeyValuePair<RequestId, IssuedShadowApproval>(requestId, found));
            return false;
        }

        if (!found.SkillName.Equals(skillName, StringComparison.OrdinalIgnoreCase) || found.Digest != digest || found.ProjectId != projectId)
        {
            return false;
        }

        if (!_shadowApprovals.TryRemove(new KeyValuePair<RequestId, IssuedShadowApproval>(requestId, found)))
        {
            return false;
        }

        issued = found;
        return true;
    }

    /// <inheritdoc />
    public async ValueTask<NoeResult<SkillPin>> PinAsync(SkillPin pin, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(pin);

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var record = await _store.GetRevisionAsync(pin.SkillId, pin.Digest, ct).ConfigureAwait(false)
                ?? await _store.GetByIdAsync(pin.SkillId, ct).ConfigureAwait(false);

            if (record is null)
            {
                return NoeResult<SkillPin>.Failure(
                    NoeErrorCode.NotFound,
                    $"Skill '{pin.SkillId}' is not registered.");
            }

            if (record.Digest != pin.Digest)
            {
                return NoeResult<SkillPin>.Failure(
                    NoeErrorCode.Conflict,
                    $"Skill '{pin.SkillId}' does not have a verified revision matching digest '{pin.Digest}'.");
            }

            if (record.ApprovalStatus != SkillApprovalStatus.Approved)
            {
                return NoeResult<SkillPin>.Failure(
                    NoeErrorCode.PolicyDenied,
                    $"Skill '{record.Name}' ({record.SkillId}) has status '{record.ApprovalStatus}' and cannot be pinned.");
            }

            var existing = await _store.GetRunPinAsync(pin.RunId, pin.SkillId, ct).ConfigureAwait(false);
            if (existing is not null)
            {
                if (existing.Digest != pin.Digest)
                {
                    return NoeResult<SkillPin>.Failure(
                        NoeErrorCode.Conflict,
                        $"Run '{pin.RunId}' already pins skill '{pin.SkillId}' to digest '{existing.Digest}' and cannot be mutated to '{pin.Digest}'.");
                }

                return NoeResult<SkillPin>.Success(existing.ToContractPin());
            }

            var resolved = new ResolvedSkillPin(
                RunId: pin.RunId,
                SkillId: record.SkillId,
                Name: record.Name,
                Version: record.Version,
                Digest: record.Digest,
                Origin: record.Origin,
                Permissions: record.Permissions,
                IsPrivileged: record.IsPrivileged,
                PinnedAt: _timeProvider.GetUtcNow(),
                BundleFiles: record.BundleFiles);

            await _store.UpsertRunPinsAsync([resolved], ct).ConfigureAwait(false);
            return NoeResult<SkillPin>.Success(resolved.ToContractPin());
        }
        finally
        {
            _mutationGate.Release();
        }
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

    /// <summary>
    /// Approves a <see cref="SkillApprovalStatus.PendingApproval"/> shadowing skill after verifying owner authorization.
    /// </summary>
    public async ValueTask<NoeResult<SkillRecord>> ApprovePendingSkillAsync(
        SkillId pendingSkillId,
        SkillOwnerApproval approval,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(approval);

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var existing = await _store.GetByIdAsync(pendingSkillId, ct).ConfigureAwait(false);
            if (existing is null)
            {
                return NoeResult<SkillRecord>.Failure(
                    NoeErrorCode.NotFound,
                    $"Skill '{pendingSkillId}' was not found.");
            }

            if (existing.ApprovalStatus == SkillApprovalStatus.Approved)
            {
                return NoeResult<SkillRecord>.Success(existing);
            }

            if (existing.ApprovalStatus == SkillApprovalStatus.Rejected)
            {
                return NoeResult<SkillRecord>.Failure(
                    NoeErrorCode.Conflict,
                    $"Skill '{existing.Name}' ({pendingSkillId}) has already been rejected.");
            }

            var targetId = existing.ShadowsSkillId ?? existing.SkillId;
            var auth = await AuthorizeOwnerApprovalAsync(
                approval,
                candidateName: existing.Name,
                targetResourceId: targetId.Value,
                projectId: existing.ProjectId,
                ct).ConfigureAwait(false);

            if (auth.Kind != ApprovalAuthKind.Authorized)
            {
                return NoeResult<SkillRecord>.Failure(
                    NoeErrorCode.PolicyDenied,
                    auth.Reason ?? "Owner approval denied for privileged skill shadowing.");
            }

            var now = _timeProvider.GetUtcNow();
            var approved = existing with
            {
                ApprovalStatus = SkillApprovalStatus.Approved,
                ApprovedBy = auth.ApprovedBy,
                ApprovalRequestId = auth.RequestId,
                ApprovedAt = now,
                UpdatedAt = now
            };

            await _store.UpsertSkillAsync(approved, ct).ConfigureAwait(false);
            return NoeResult<SkillRecord>.Success(approved);
        }
        finally
        {
            _mutationGate.Release();
        }
    }

    /// <summary>
    /// Rejects a <see cref="SkillApprovalStatus.PendingApproval"/> shadowing skill.
    /// </summary>
    public async ValueTask<NoeResult<SkillRecord>> RejectPendingSkillAsync(
        SkillId pendingSkillId,
        SkillOwnerApproval reviewer,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(reviewer);

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var existing = await _store.GetByIdAsync(pendingSkillId, ct).ConfigureAwait(false);
            if (existing is null)
            {
                return NoeResult<SkillRecord>.Failure(
                    NoeErrorCode.NotFound,
                    $"Skill '{pendingSkillId}' was not found.");
            }

            if (existing.ApprovalStatus != SkillApprovalStatus.PendingApproval)
            {
                return NoeResult<SkillRecord>.Failure(
                    NoeErrorCode.Conflict,
                    $"Skill '{existing.Name}' ({pendingSkillId}) is not pending approval.");
            }

            var auth = await AuthorizeOwnerApprovalAsync(
                reviewer,
                candidateName: existing.Name,
                targetResourceId: (existing.ShadowsSkillId ?? existing.SkillId).Value,
                projectId: existing.ProjectId,
                ct).ConfigureAwait(false);

            if (auth.Kind != ApprovalAuthKind.Authorized)
            {
                return NoeResult<SkillRecord>.Failure(
                    NoeErrorCode.PolicyDenied,
                    auth.Reason ?? "Only an authorized Owner may reject a pending skill.");
            }

            var now = _timeProvider.GetUtcNow();
            var rejected = existing with
            {
                ApprovalStatus = SkillApprovalStatus.Rejected,
                UpdatedAt = now
            };

            await _store.UpsertSkillAsync(rejected, ct).ConfigureAwait(false);
            return NoeResult<SkillRecord>.Success(rejected);
        }
        finally
        {
            _mutationGate.Release();
        }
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

    /// <summary>
    /// Lists all skills currently awaiting owner approval due to privileged shadowing.
    /// </summary>
    public async ValueTask<IReadOnlyList<SkillRecord>> ListPendingApprovalsAsync(CancellationToken ct = default)
    {
        var all = await _store.ListAllAsync(ct).ConfigureAwait(false);
        return all
            .Where(static s => s.ApprovalStatus == SkillApprovalStatus.PendingApproval)
            .OrderBy(static s => s.Name, StringComparer.Ordinal)
            .ThenBy(static s => s.SkillId.Value, StringComparer.Ordinal)
            .ToArray();
    }

    /// <summary>
    /// Captures immutable <see cref="ResolvedSkillPin"/> entries locking <c>(SkillId, Version, Sha256Digest)</c>
    /// for <paramref name="runId"/>. Subsequent updates to a skill never mutate existing run pins.
    /// </summary>
    public async ValueTask<NoeResult<IReadOnlyList<ResolvedSkillPin>>> PinSkillsForRunAsync(
        RunId runId,
        IReadOnlyCollection<SkillId> skillIds,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(skillIds);

        if (skillIds.Count == 0)
        {
            return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Success([]);
        }

        var distinctIds = skillIds
            .Distinct()
            .OrderBy(static id => id.Value, StringComparer.Ordinal)
            .ToArray();

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var now = _timeProvider.GetUtcNow();
            var toPersist = new List<ResolvedSkillPin>(distinctIds.Length);
            var resolved = new List<ResolvedSkillPin>(distinctIds.Length);

            foreach (var skillId in distinctIds)
            {
                var record = await _store.GetByIdAsync(skillId, ct).ConfigureAwait(false);
                if (record is null)
                {
                    return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Failure(
                        NoeErrorCode.NotFound,
                        $"Skill '{skillId}' is not registered and cannot be pinned for run '{runId}'.");
                }

                if (record.ApprovalStatus != SkillApprovalStatus.Approved)
                {
                    return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Failure(
                        NoeErrorCode.PolicyDenied,
                        $"Skill '{record.Name}' ({skillId}) is '{record.ApprovalStatus}' and cannot be pinned for run '{runId}'.");
                }

                var existingPin = await _store.GetRunPinAsync(runId, skillId, ct).ConfigureAwait(false);
                if (existingPin is not null)
                {
                    if (existingPin.Digest != record.Digest)
                    {
                        return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Failure(
                            NoeErrorCode.Conflict,
                            $"Run '{runId}' already pins skill '{skillId}' to digest '{existingPin.Digest}'; refusing to overwrite with '{record.Digest}'.");
                    }

                    resolved.Add(existingPin);
                    continue;
                }

                var pin = new ResolvedSkillPin(
                    RunId: runId,
                    SkillId: record.SkillId,
                    Name: record.Name,
                    Version: record.Version,
                    Digest: record.Digest,
                    Origin: record.Origin,
                    Permissions: record.Permissions,
                    IsPrivileged: record.IsPrivileged,
                    PinnedAt: now,
                    BundleFiles: record.BundleFiles);

                toPersist.Add(pin);
                resolved.Add(pin);
            }

            if (toPersist.Count > 0)
            {
                await _store.UpsertRunPinsAsync(toPersist, ct).ConfigureAwait(false);
            }

            var ordered = resolved
                .OrderBy(static p => p.Name, StringComparer.Ordinal)
                .ThenBy(static p => p.SkillId.Value, StringComparer.Ordinal)
                .ToArray();

            return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Success(ordered);
        }
        finally
        {
            _mutationGate.Release();
        }
    }

    /// <summary>
    /// Returns all immutable pins locked for <paramref name="runId"/>.
    /// </summary>
    public ValueTask<IReadOnlyList<ResolvedSkillPin>> GetRunPinsAsync(RunId runId, CancellationToken ct = default) =>
        _store.GetRunPinsAsync(runId, ct);

    /// <summary>
    /// Verifies that a materialized skill directory matches <paramref name="expectedDigest"/> fail-closed.
    /// Rejects missing files, symlink escapes, added/removed files, and 1-byte drift/tampering.
    /// </summary>
    public ValueTask<NoeResult<SkillBundleDigest>> VerifyMaterializedSkillAsync(
        string skillDirectory,
        Sha256Digest expectedDigest,
        CancellationToken ct = default) =>
        _hasher.VerifyDirectoryDigestAsync(skillDirectory, expectedDigest, ct);

    /// <summary>
    /// Verifies a materialized skill directory against the immutable pin locked for <paramref name="runId"/> and <paramref name="skillId"/>.
    /// </summary>
    public async ValueTask<NoeResult<SkillBundleDigest>> VerifyMaterializedSkillForRunAsync(
        RunId runId,
        SkillId skillId,
        string skillDirectory,
        CancellationToken ct = default)
    {
        var pin = await _store.GetRunPinAsync(runId, skillId, ct).ConfigureAwait(false);
        if (pin is null)
        {
            return NoeResult<SkillBundleDigest>.Failure(
                NoeErrorCode.NotFound,
                $"No skill pin found for run '{runId}' and skill '{skillId}'.");
        }

        return await _hasher.VerifyDirectoryDigestAsync(skillDirectory, pin.Digest, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Produces a deterministic sandbox sync manifest from a provided set of skills.
    /// </summary>
    public SkillSyncManifest BuildSyncManifest(
        IEnumerable<SkillRecord> skills,
        string baseDirectory = SkillSyncManifestBuilder.DefaultSandboxSkillsRoot,
        RunId? runId = null) =>
        SkillSyncManifestBuilder.Build(skills, baseDirectory, runId);

    /// <summary>
    /// Produces a deterministic sandbox sync manifest from either a pinned run (<paramref name="runId"/> != null)
    /// or all currently active approved skills in the registry.
    /// </summary>
    public async ValueTask<SkillSyncManifest> BuildSyncManifestAsync(
        RunId? runId = null,
        ProjectId? projectId = null,
        string baseDirectory = SkillSyncManifestBuilder.DefaultSandboxSkillsRoot,
        CancellationToken ct = default)
    {
        if (runId is { } pinnedRunId)
        {
            var pins = await _store.GetRunPinsAsync(pinnedRunId, ct).ConfigureAwait(false);
            return SkillSyncManifestBuilder.BuildFromPins(pinnedRunId, pins, baseDirectory);
        }

        var active = await ListActiveAsync(projectId, ct).ConfigureAwait(false);
        return SkillSyncManifestBuilder.Build(active, baseDirectory, runId: null);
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

    private static SkillRecord? FindProtectedShadowTarget(
        IReadOnlyList<SkillRecord> allSkills,
        SkillId candidateId,
        string candidateName,
        SkillSourceOrigin candidateOrigin,
        ProjectId? candidateProjectId)
    {
        // Every non-built-in origin (repository, workspace, local import, URL) is subject to shadowing protection.
        if (candidateOrigin == SkillSourceOrigin.BuiltIn)
        {
            return null;
        }

        // Check if any currently active approved BuiltIn or privileged skill shares the same name in an overlapping scope.
        SkillRecord? bestMatch = null;
        foreach (var existing in allSkills)
        {
            if (existing.SkillId == candidateId)
            {
                continue;
            }

            if (existing.ApprovalStatus != SkillApprovalStatus.Approved)
            {
                continue;
            }

            if (!existing.Name.Equals(candidateName, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            bool scopeOverlaps = existing.ProjectId is null
                || candidateProjectId is null
                || existing.ProjectId == candidateProjectId;
            if (!scopeOverlaps)
            {
                continue;
            }

            if (existing.Origin == SkillSourceOrigin.BuiltIn || existing.IsPrivileged)
            {
                if (bestMatch is null || existing.Origin == SkillSourceOrigin.BuiltIn)
                {
                    bestMatch = existing;
                }
            }
        }

        return bestMatch;
    }

    private enum ApprovalAuthKind
    {
        NotProvided,
        Authorized,
        Denied
    }

    private readonly record struct ApprovalAuthResult(
        ApprovalAuthKind Kind,
        string? ApprovedBy = null,
        RequestId? RequestId = null,
        string? Reason = null);

    private async ValueTask<ApprovalAuthResult> AuthorizeOwnerApprovalAsync(
        SkillOwnerApproval? approval,
        string candidateName,
        string targetResourceId,
        ProjectId? projectId,
        CancellationToken ct)
    {
        if (approval is null)
        {
            return new ApprovalAuthResult(ApprovalAuthKind.NotProvided);
        }

        if (approval.Approver is { } principal)
        {
            if (principal.Kind != PrincipalKind.User || principal.WorkspaceRole != WorkspaceRole.Owner)
            {
                return new ApprovalAuthResult(
                    ApprovalAuthKind.Denied,
                    Reason: "Only a workspace Owner principal may approve shadowing a built-in or privileged skill.");
            }

            if (_policyEngine is not null)
            {
                var decision = await _policyEngine.AuthorizeAsync(
                    principal,
                    new Capability(SkillCapabilities.ApproveShadow.Name, candidateName),
                    new ResourceRef("skill", targetResourceId, projectId),
                    ct).ConfigureAwait(false);

                if (!decision.Allowed)
                {
                    return new ApprovalAuthResult(
                        ApprovalAuthKind.Denied,
                        Reason: $"Policy engine denied privileged skill shadowing approval: {decision.Reason}");
                }
            }

            var actor = approval.ApprovedBy ?? principal.UserId?.Value ?? "owner";
            return new ApprovalAuthResult(
                ApprovalAuthKind.Authorized,
                ApprovedBy: actor,
                RequestId: approval.ApprovalRequestId ?? RequestId.New());
        }

        if (!approval.ExplicitApproved)
        {
            return new ApprovalAuthResult(ApprovalAuthKind.NotProvided);
        }

        if (_policyEngine is not null)
        {
            return new ApprovalAuthResult(
                ApprovalAuthKind.Denied,
                Reason: "An authenticated Owner principal is required when IPolicyEngine is enabled.");
        }

        return new ApprovalAuthResult(
            ApprovalAuthKind.Authorized,
            ApprovedBy: string.IsNullOrWhiteSpace(approval.ApprovedBy) ? "owner" : approval.ApprovedBy.Trim(),
            RequestId: approval.ApprovalRequestId ?? RequestId.New());
    }
}
