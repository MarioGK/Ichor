using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class MultiplayerService
{
    // -------------------------------------------------------------------------
    // Actor attribution & runAs escalation refusal
    // -------------------------------------------------------------------------

    public ValueTask<NoeResult<ActorAttribution>> ResolveRunAsAsync(
        Principal actor,
        WorkspaceId workspace,
        ProviderInstanceId provider,
        RunAsPolicy policy,
        GrantId? grant,
        CancellationToken ct) =>
        ResolveRunAsCoreAsync(actor, workspace, requestedRunAsUserId: null, provider, policy, grant, projectId: null, ct);

    public ValueTask<NoeResult<ActorAttribution>> ResolveRunAsForUserAsync(
        Principal actor,
        WorkspaceId workspace,
        UserId requestedRunAsUserId,
        ProviderInstanceId provider,
        RunAsPolicy policy,
        GrantId? grant,
        ProjectId? projectId = null,
        CancellationToken ct = default) =>
        ResolveRunAsCoreAsync(actor, workspace, requestedRunAsUserId, provider, policy, grant, projectId, ct);

    private async ValueTask<NoeResult<ActorAttribution>> ResolveRunAsCoreAsync(
        Principal actor,
        WorkspaceId workspace,
        UserId? requestedRunAsUserId,
        ProviderInstanceId provider,
        RunAsPolicy policy,
        GrantId? grant,
        ProjectId? projectId,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        AuthorityTerm term = _authorityTermProvider.CurrentTerm;
        DateTimeOffset now = _timeProvider.GetUtcNow();

        if (actor.Kind == PrincipalKind.System)
        {
            if (policy == RunAsPolicy.BotDefault && requestedRunAsUserId is null)
            {
                return NoeResult<ActorAttribution>.Success(
                    new ActorAttribution(null, null, RunAsPolicy.BotDefault, term));
            }

            return await DenyRunAsAsync(
                actor,
                workspace,
                projectId,
                provider,
                policy,
                grant,
                term,
                "System principal may only execute under BotDefault without impersonating a user.",
                ct).ConfigureAwait(false);
        }

        if (!CanMutate(actor, out UserId actorUserId))
        {
            return await DenyRunAsAsync(
                actor,
                workspace,
                projectId,
                provider,
                policy,
                grant,
                term,
                "Viewer or unprivileged principal cannot invoke state-changing actions or run turns.",
                ct).ConfigureAwait(false);
        }

        // A caller cannot name a foreign workspace to borrow its 'workspace:{id}' provider grants (T15-H1).
        if (!actor.IsInWorkspace(workspace))
        {
            return await DenyRunAsAsync(
                actor,
                workspace,
                projectId,
                provider,
                policy,
                grant,
                term,
                $"{MultiplayerConstants.RunAsEscalationDeniedPrefix}: principal is not scoped to workspace '{workspace.Value}'.",
                ct).ConfigureAwait(false);
        }

        switch (policy)
        {
            case RunAsPolicy.Actor:
                if (requestedRunAsUserId is { } requestedActor && requestedActor != actorUserId)
                {
                    return await DenyRunAsAsync(
                        actor,
                        workspace,
                        projectId,
                        provider,
                        policy,
                        grant,
                        term,
                        $"{MultiplayerConstants.RunAsEscalationDeniedPrefix}: RunAsPolicy.Actor requires RunAsUserId '{requestedActor.Value}' to equal ActorUserId '{actorUserId.Value}'.",
                        ct).ConfigureAwait(false);
                }

                return NoeResult<ActorAttribution>.Success(
                    new ActorAttribution(actorUserId, actorUserId, RunAsPolicy.Actor, term));

            case RunAsPolicy.BotDefault:
                if (requestedRunAsUserId is not null)
                {
                    return await DenyRunAsAsync(
                        actor,
                        workspace,
                        projectId,
                        provider,
                        policy,
                        grant,
                        term,
                        $"{MultiplayerConstants.RunAsEscalationDeniedPrefix}: RunAsPolicy.BotDefault cannot run as personal user '{requestedRunAsUserId.Value.Value}'.",
                        ct).ConfigureAwait(false);
                }

                // Uses the bot's workspace principal (RunAsUserId = null); never escalates to another user.
                return NoeResult<ActorAttribution>.Success(
                    new ActorAttribution(actorUserId, null, RunAsPolicy.BotDefault, term));

            case RunAsPolicy.ExplicitGrant:
                if (grant is not { } grantId)
                {
                    return await DenyRunAsAsync(
                        actor,
                        workspace,
                        projectId,
                        provider,
                        policy,
                        grant: null,
                        term,
                        $"{MultiplayerConstants.RunAsEscalationDeniedPrefix}: RunAsPolicy.ExplicitGrant requires a valid GrantId.",
                        ct).ConfigureAwait(false);
                }

                ProviderGrantRecord? record = await _store.GetProviderGrantAsync(grantId, ct).ConfigureAwait(false);
                if (record is null)
                {
                    return await DenyRunAsAsync(
                        actor,
                        workspace,
                        projectId,
                        provider,
                        policy,
                        grantId,
                        term,
                        $"{MultiplayerConstants.RunAsEscalationDeniedPrefix}: provider grant '{grantId.Value}' was not found.",
                        ct).ConfigureAwait(false);
                }

                if (requestedRunAsUserId is { } expectedOwner && record.OwnerUserId != expectedOwner)
                {
                    return await DenyRunAsAsync(
                        actor,
                        workspace,
                        projectId,
                        provider,
                        policy,
                        grantId,
                        term,
                        $"{MultiplayerConstants.RunAsEscalationDeniedPrefix}: grant '{grantId.Value}' is owned by '{record.OwnerUserId.Value}', not '{expectedOwner.Value}'.",
                        ct).ConfigureAwait(false);
                }

                if (!record.IsActiveFor(actorUserId, workspace, provider, now, projectId))
                {
                    string reason = record.RevokedAt is not null
                        ? "revoked"
                        : record.ExpiresAt is { } exp && exp <= now
                            ? "expired"
                            : "not scoped to this actor, workspace, provider, or project";
                    return await DenyRunAsAsync(
                        actor,
                        workspace,
                        projectId,
                        provider,
                        policy,
                        grantId,
                        term,
                        $"{MultiplayerConstants.RunAsEscalationDeniedPrefix}: provider grant '{grantId.Value}' is {reason}.",
                        ct).ConfigureAwait(false);
                }

                return NoeResult<ActorAttribution>.Success(
                    new ActorAttribution(actorUserId, record.OwnerUserId, RunAsPolicy.ExplicitGrant, term, record.GrantId));

            default:
                return NoeResult<ActorAttribution>.Failure(NoeErrorCode.ValidationFailed, $"Unsupported RunAsPolicy '{policy}'.");
        }
    }

    public async ValueTask<NoeResult<ProviderGrantRecord>> CreateProviderGrantAsync(
        Principal actor,
        WorkspaceId workspace,
        ProviderInstanceId provider,
        string grantee,
        string scope,
        ProjectId? projectId = null,
        TimeSpan? ttl = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanMutate(actor, out UserId ownerUserId))
        {
            return NoeResult<ProviderGrantRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace owners or collaborators may grant access to their own provider accounts.");
        }

        if (!actor.IsInWorkspace(workspace))
        {
            return NoeResult<ProviderGrantRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Principal is not scoped to workspace '{workspace.Value}'.");
        }

        if (string.IsNullOrWhiteSpace(grantee))
        {
            return NoeResult<ProviderGrantRecord>.Failure(NoeErrorCode.ValidationFailed, "Grantee is required.");
        }

        if (!grantee.StartsWith("user:", StringComparison.Ordinal) && !grantee.StartsWith("workspace:", StringComparison.Ordinal))
        {
            return NoeResult<ProviderGrantRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                "Grantee must be formatted as 'user:{id}' or 'workspace:{id}'.");
        }

        if (grantee.StartsWith("workspace:", StringComparison.Ordinal)
            && !string.Equals(grantee.Trim(), MultiplayerConstants.WorkspaceGrantee(workspace), StringComparison.Ordinal))
        {
            return NoeResult<ProviderGrantRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "A workspace grant may only name the workspace it is created in.");
        }

        if (string.IsNullOrWhiteSpace(scope))
        {
            return NoeResult<ProviderGrantRecord>.Failure(NoeErrorCode.ValidationFailed, "Grant scope is required.");
        }

        if (ttl is { } duration && duration <= TimeSpan.Zero)
        {
            return NoeResult<ProviderGrantRecord>.Failure(NoeErrorCode.ValidationFailed, "Grant TTL must be positive.");
        }

        DateTimeOffset now = _timeProvider.GetUtcNow();
        var grant = new ProviderGrantRecord(
            GrantId: GrantId.New(),
            ProviderAccountId: provider,
            OwnerUserId: ownerUserId,
            Grantee: grantee.Trim(),
            Scope: scope.Trim(),
            CreatedAt: now,
            ProjectId: projectId,
            ExpiresAt: ttl.HasValue ? now.Add(ttl.Value) : null);

        await _store.UpsertProviderGrantAsync(grant, ct).ConfigureAwait(false);
        await RecordAuditInternalAsync(
            workspace,
            new ActorAttribution(ownerUserId, ownerUserId, RunAsPolicy.Actor, _authorityTermProvider.CurrentTerm, grant.GrantId),
            action: "provider_grant.create",
            target: new ResourceRef("provider_grant", grant.GrantId.Value, projectId, workspace),
            projectId: projectId,
            summary: $"Granted provider '{provider.Value}' to '{grant.Grantee}' with scope '{grant.Scope}'.",
            ct).ConfigureAwait(false);

        return NoeResult<ProviderGrantRecord>.Success(grant);
    }

    public async ValueTask<NoeResult<ProviderGrantRecord>> RevokeProviderGrantAsync(
        Principal actor,
        WorkspaceId workspace,
        GrantId grantId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanMutate(actor, out UserId actorUserId))
        {
            return NoeResult<ProviderGrantRecord>.Failure(NoeErrorCode.PolicyDenied, "Viewer cannot revoke provider grants.");
        }

        if (!actor.IsInWorkspace(workspace))
        {
            return NoeResult<ProviderGrantRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Principal is not scoped to workspace '{workspace.Value}'.");
        }

        ProviderGrantRecord? existing = await _store.GetProviderGrantAsync(grantId, ct).ConfigureAwait(false);
        if (existing is null)
        {
            return NoeResult<ProviderGrantRecord>.Failure(NoeErrorCode.NotFound, $"Provider grant '{grantId.Value}' was not found.");
        }

        // The workspace-owner override reaches only grants made to this workspace, never another workspace's grants.
        bool ownerOfGrantWorkspace = actor.WorkspaceRole == WorkspaceRole.Owner
            && string.Equals(existing.Grantee, MultiplayerConstants.WorkspaceGrantee(workspace), StringComparison.Ordinal);
        if (existing.OwnerUserId != actorUserId && !ownerOfGrantWorkspace)
        {
            return NoeResult<ProviderGrantRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only the grant owner or a workspace owner may revoke this provider grant.");
        }

        DateTimeOffset now = _timeProvider.GetUtcNow();
        ProviderGrantRecord revoked = await _store.RevokeProviderGrantAsync(grantId, now, ct).ConfigureAwait(false)
            ?? existing with { RevokedAt = now };

        await RecordAuditInternalAsync(
            workspace,
            new ActorAttribution(actorUserId, actorUserId, RunAsPolicy.Actor, _authorityTermProvider.CurrentTerm, grantId),
            action: "provider_grant.revoke",
            target: new ResourceRef("provider_grant", grantId.Value, existing.ProjectId, workspace),
            projectId: existing.ProjectId,
            summary: $"Revoked provider grant '{grantId.Value}'.",
            ct).ConfigureAwait(false);

        return NoeResult<ProviderGrantRecord>.Success(revoked);
    }

    private async ValueTask<NoeResult<ActorAttribution>> DenyRunAsAsync(
        Principal actor,
        WorkspaceId workspace,
        ProjectId? projectId,
        ProviderInstanceId provider,
        RunAsPolicy policy,
        GrantId? grant,
        AuthorityTerm term,
        string reason,
        CancellationToken ct)
    {
        await RecordAuditInternalAsync(
            workspace,
            new ActorAttribution(actor.UserId, null, policy, term, grant),
            action: "run_as.denied",
            target: new ResourceRef("provider", provider.Value, projectId, workspace),
            projectId: projectId,
            summary: reason,
            ct).ConfigureAwait(false);

        return NoeResult<ActorAttribution>.Failure(NoeErrorCode.PolicyDenied, reason);
    }
}
