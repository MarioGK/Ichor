using System.Collections.Concurrent;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Registry.Skills;

public sealed partial class SkillRegistryService
{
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
