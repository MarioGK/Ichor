using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// Implements multiplayer semantics for Noe (plan §8, §20.8, §24.1):
/// actor attribution and <c>runAs</c> escalation refusal, <c>aside</c> chat isolation,
/// atomic first-responder <c>Needs you</c> claim/release/answer with push-escalation cancellation,
/// private per-user notes, Drive learning approval gating, provider grants, and append-only audit log.
/// </summary>
/// <remarks>
/// HTTP callers should use the verified Noe principal. NoeHostGuards currently stores it in
/// <c>HttpContext.Items</c>. Downstream consumers of <c>HttpContext.User</c> need a host bridge
/// that maps the authenticated session's user ID to <c>ClaimTypes.NameIdentifier</c> before dispatch
/// and leaves anonymous demo requests unauthenticated.
/// </remarks>
public sealed class MultiplayerService : IMultiplayerService
{
    private static readonly WorkspaceId UnscopedWorkspace = new("workspace:default");

    private readonly MultiplayerOptions _options;
    private readonly IMultiplayerStore _store;
    private readonly IAuthorityTermProvider _authorityTermProvider;
    private readonly INoeQueue? _queue;
    private readonly TimeProvider _timeProvider;

    public MultiplayerService(
        MultiplayerOptions options,
        IMultiplayerStore store,
        IAuthorityTermProvider? authorityTermProvider = null,
        INoeQueue? queue = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        options.Validate();

        _options = options;
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _authorityTermProvider = authorityTermProvider ?? new StaticAuthorityTermProvider(options.DefaultAuthorityTerm);
        _queue = queue;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public AuthorityTerm CurrentTerm => _authorityTermProvider.CurrentTerm;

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

    // -------------------------------------------------------------------------
    // aside chat isolation & promotion
    // -------------------------------------------------------------------------

    public async ValueTask<NoeResult<EventId>> PostAsideAsync(
        Principal actor,
        ThreadId thread,
        string text,
        CancellationToken ct)
    {
        NoeResult<AsideMessageRecord> result = await PostAsideMessageAsync(actor, ActorWorkspace(actor), thread, text, ct)
            .ConfigureAwait(false);
        return result.IsSuccess
            ? NoeResult<EventId>.Success(result.Value.EventId)
            : NoeResult<EventId>.Failure(result.Error);
    }

    /// <summary>
    /// Stores an <c>aside</c> message strictly isolated from bot execution:
    /// <c>IsAside = true</c>, <c>WakesBot = false</c>, <c>ExcludeFromModelContext = true</c>,
    /// <c>ExcludeFromSharedSnapshots = true</c>. Never enqueues onto <see cref="INoeQueue"/>.
    /// </summary>
    public async ValueTask<NoeResult<AsideMessageRecord>> PostAsideMessageAsync(
        Principal actor,
        WorkspaceId workspace,
        ThreadId thread,
        string text,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!TryGetAsidePoster(actor, out UserId authorUserId))
        {
            return NoeResult<AsideMessageRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Viewers are read-only and cannot post aside messages.");
        }

        if (!actor.IsInWorkspace(workspace))
        {
            return NoeResult<AsideMessageRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Principal is not scoped to workspace '{workspace.Value}'.");
        }

        if (string.IsNullOrWhiteSpace(text))
        {
            return NoeResult<AsideMessageRecord>.Failure(NoeErrorCode.ValidationFailed, "Aside message text cannot be empty.");
        }

        // A thread lives in one workspace: never mix asides from another workspace into it.
        IReadOnlyList<AsideMessageRecord> existingAsides = await _store.ListAsideMessagesAsync(thread, ct).ConfigureAwait(false);
        if (existingAsides.Any(m => m.WorkspaceId != workspace))
        {
            return NoeResult<AsideMessageRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Thread '{thread.Value}' belongs to another workspace.");
        }

        // Deliberately NEVER touches _queue: aside messages must never wake the bot or enter turn context.
        var record = new AsideMessageRecord(
            EventId: EventId.New(),
            ThreadId: thread,
            WorkspaceId: workspace,
            AuthorUserId: authorUserId,
            Text: text,
            CreatedAt: _timeProvider.GetUtcNow(),
            IsAside: true,
            WakesBot: false,
            ExcludeFromModelContext: true,
            ExcludeFromSharedSnapshots: true);

        await _store.InsertAsideMessageAsync(record, ct).ConfigureAwait(false);
        return NoeResult<AsideMessageRecord>.Success(record);
    }

    public async ValueTask<NoeResult<IReadOnlyList<AsideMessageRecord>>> ListAsideMessagesAsync(
        Principal actor,
        ThreadId thread,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanRead(actor))
        {
            return NoeResult<IReadOnlyList<AsideMessageRecord>>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace members may read aside messages.");
        }

        // Only asides of the caller's own workspace, so a foreign thread ID reveals nothing (T15-H1).
        IReadOnlyList<AsideMessageRecord> messages = await _store.ListAsideMessagesAsync(thread, ct).ConfigureAwait(false);
        IReadOnlyList<AsideMessageRecord> visible = [.. messages.Where(m => actor.IsInWorkspace(m.WorkspaceId))];
        return NoeResult<IReadOnlyList<AsideMessageRecord>>.Success(visible);
    }

    public async ValueTask<NoeResult<EventId>> PromoteAsideAsync(
        Principal actor,
        ThreadId thread,
        EventId aside,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanMutate(actor, out UserId promoterUserId))
        {
            return NoeResult<EventId>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace owners or collaborators may promote an aside message to the bot.");
        }

        AsideMessageRecord? candidate = await _store.GetAsideMessageAsync(aside, ct).ConfigureAwait(false);
        if (candidate is not null && !actor.IsInWorkspace(candidate.WorkspaceId))
        {
            return NoeResult<EventId>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Principal is not scoped to the workspace of aside '{aside.Value}'.");
        }

        var promotedId = EventId.New();
        DateTimeOffset now = _timeProvider.GetUtcNow();
        PromotedMessageRecord? promoted = await _store.PromoteAsideMessageAsync(
            thread,
            aside,
            promotedId,
            promoterUserId,
            now,
            ct).ConfigureAwait(false);

        if (promoted is null)
        {
            return NoeResult<EventId>.Failure(
                NoeErrorCode.NotFound,
                $"Aside message '{aside.Value}' was not found on thread '{thread.Value}'.");
        }

        AsideMessageRecord? sourceAside = await _store.GetAsideMessageAsync(aside, ct).ConfigureAwait(false);
        WorkspaceId workspaceId = sourceAside?.WorkspaceId ?? UnscopedWorkspace;
        await RecordAuditInternalAsync(
            workspaceId,
            new ActorAttribution(promoterUserId, promoterUserId, RunAsPolicy.Actor, _authorityTermProvider.CurrentTerm),
            action: "aside.promote",
            target: new ResourceRef("aside_message", aside.Value, WorkspaceId: workspaceId),
            projectId: null,
            summary: $"Promoted aside '{aside.Value}' to bot-visible message '{promoted.EventId.Value}'.",
            ct).ConfigureAwait(false);

        return NoeResult<EventId>.Success(promoted.EventId);
    }

    public ValueTask<IReadOnlyList<PromotedMessageRecord>> ListPromotedMessagesAsync(
        ThreadId thread,
        CancellationToken ct = default) =>
        _store.ListPromotedMessagesAsync(thread, ct);

    // -------------------------------------------------------------------------
    // Atomic first-responder Needs you claim / release / answer
    // -------------------------------------------------------------------------

    public ValueTask RegisterNeedsYouRequestAsync(NeedsYouRequestRecord request, CancellationToken ct = default) =>
        _store.UpsertNeedsYouRequestAsync(request, ct);

    public async ValueTask<NeedsYouRequestRecord?> GetNeedsYouRequestAsync(RequestId requestId, CancellationToken ct = default)
    {
        var request = await _store.GetNeedsYouRequestAsync(requestId, ct).ConfigureAwait(false);
        if (request is { State: NeedsYouState.Claimed, ClaimExpiresAt: { } expiry } && expiry <= _timeProvider.GetUtcNow())
        {
            // Also repair on read when the deadline worker is delayed or no queue is configured.
            // A concurrent renewal or answer may have won the race, so return the committed state.
            await TryReopenExpiredClaimAsync(requestId, request.Version, expiry, ct).ConfigureAwait(false);
            return await _store.GetNeedsYouRequestAsync(requestId, ct).ConfigureAwait(false);
        }

        return request;
    }

    /// <summary>Apply a due <see cref="NeedsYouClaimDeadline"/>. Early, stale and duplicate deliveries are no-ops.</summary>
    public ValueTask<bool> TryReopenExpiredClaimAsync(
        RequestId requestId,
        long expectedVersion,
        DateTimeOffset expectedExpiresAtUtc,
        CancellationToken ct = default) =>
        _store.TryReopenExpiredClaimAsync(requestId, expectedVersion, expectedExpiresAtUtc,
            _timeProvider.GetUtcNow(), CurrentTerm, ct);

    public ValueTask<NoeResult<NeedsYouClaimResult>> ClaimAsync(
        Principal actor,
        RequestId request,
        long expectedVersion,
        CancellationToken ct) =>
        ClaimNeedsYouAsync(request, actor, ttl: null, expectedVersion, ct);

    public async ValueTask<NoeResult<NeedsYouClaimResult>> ClaimNeedsYouAsync(
        RequestId requestId,
        Principal actor,
        TimeSpan? ttl = null,
        long expectedVersion = 0,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanMutate(actor, out UserId actorUserId))
        {
            return NoeResult<NeedsYouClaimResult>.Failure(
                NoeErrorCode.PolicyDenied,
                "Viewer or unprivileged principal cannot claim NeedsYou requests.");
        }

        if (await RequestOutsideActorWorkspaceAsync(actor, requestId, ct).ConfigureAwait(false) is { } foreignClaim)
        {
            return foreignClaim;
        }

        TimeSpan effectiveTtl = ttl ?? _options.DefaultClaimTtl;
        DateTimeOffset now = _timeProvider.GetUtcNow();
        if (effectiveTtl <= TimeSpan.Zero || effectiveTtl > DateTimeOffset.MaxValue - now)
        {
            return NoeResult<NeedsYouClaimResult>.Failure(
                NoeErrorCode.ValidationFailed, "Claim TTL must be positive and within the supported date range.");
        }

        DateTimeOffset expiresAt = now.Add(effectiveTtl);
        AuthorityTerm term = _authorityTermProvider.CurrentTerm;

        NeedsYouMutationResult result = await _store.TryClaimNeedsYouAsync(
            requestId,
            actorUserId,
            expectedVersion,
            term,
            now,
            expiresAt,
            ct,
            _queue).ConfigureAwait(false);

        if (result.Status is NeedsYouMutationStatus.Succeeded or NeedsYouMutationStatus.Renewed && result.Claim is not null)
        {
            return NoeResult<NeedsYouClaimResult>.Success(result.Claim);
        }

        return MapMutationFailure(result);
    }

    public ValueTask<NoeResult<NeedsYouClaimResult>> ReleaseAsync(
        Principal actor,
        RequestId request,
        long expectedVersion,
        CancellationToken ct) =>
        ReleaseNeedsYouAsync(request, actor, expectedVersion, ct);

    public async ValueTask<NoeResult<NeedsYouClaimResult>> ReleaseNeedsYouAsync(
        RequestId requestId,
        Principal actor,
        long expectedVersion = 0,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanMutate(actor, out UserId actorUserId))
        {
            return NoeResult<NeedsYouClaimResult>.Failure(
                NoeErrorCode.PolicyDenied,
                "Viewer or unprivileged principal cannot release NeedsYou requests.");
        }

        if (await RequestOutsideActorWorkspaceAsync(actor, requestId, ct).ConfigureAwait(false) is { } foreignRelease)
        {
            return foreignRelease;
        }

        bool isOwner = actor.WorkspaceRole == WorkspaceRole.Owner;
        AuthorityTerm term = _authorityTermProvider.CurrentTerm;
        DateTimeOffset now = _timeProvider.GetUtcNow();

        NeedsYouMutationResult result = await _store.TryReleaseNeedsYouAsync(
            requestId,
            actorUserId,
            isOwner,
            expectedVersion,
            term,
            now,
            ct).ConfigureAwait(false);

        if (result.Status == NeedsYouMutationStatus.Succeeded && result.Claim is not null)
        {
            return NoeResult<NeedsYouClaimResult>.Success(result.Claim);
        }

        return MapMutationFailure(result);
    }

    public ValueTask<NoeResult<NeedsYouClaimResult>> AnswerAsync(
        Principal actor,
        RequestId request,
        long expectedVersion,
        string responseJson,
        CancellationToken ct) =>
        AnswerNeedsYouAsync(request, actor, responseJson, expectedVersion, ct);

    public async ValueTask<NoeResult<NeedsYouClaimResult>> AnswerNeedsYouAsync(
        RequestId requestId,
        Principal actor,
        string responseJson,
        long expectedVersion = 0,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanMutate(actor, out UserId actorUserId))
        {
            return NoeResult<NeedsYouClaimResult>.Failure(
                NoeErrorCode.PolicyDenied,
                "Viewer or unprivileged principal cannot answer NeedsYou requests.");
        }

        NeedsYouRequestRecord? request = await _store.GetNeedsYouRequestAsync(requestId, ct).ConfigureAwait(false);
        if (request is null)
        {
            return NoeResult<NeedsYouClaimResult>.Failure(
                NoeErrorCode.NotFound,
                $"NeedsYou request '{requestId.Value}' was not found.");
        }

        if (!actor.IsInWorkspace(request.WorkspaceId))
        {
            return ForeignRequest(requestId);
        }

        string answerRef;
        if (request.Kind == NeedsYouKind.Secret)
        {
            if (!SecretResponseGuard.TryExtractSecretReference(responseJson, _options.SecretReferencePrefix, out string? secretRef)
                || secretRef is null)
            {
                return NoeResult<NeedsYouClaimResult>.Failure(
                    NoeErrorCode.PolicyDenied,
                    $"Secret NeedsYou request '{requestId.Value}' rejects plaintext values; provide an opaque '{_options.SecretReferencePrefix}' binding ID.");
            }

            // Persist only the opaque reference handle, never the raw JSON envelope.
            answerRef = secretRef;
        }
        else
        {
            if (string.IsNullOrWhiteSpace(responseJson))
            {
                return NoeResult<NeedsYouClaimResult>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "Response payload cannot be empty.");
            }

            answerRef = responseJson;
        }

        bool isOwner = actor.WorkspaceRole == WorkspaceRole.Owner;
        AuthorityTerm term = _authorityTermProvider.CurrentTerm;
        DateTimeOffset now = _timeProvider.GetUtcNow();

        NeedsYouMutationResult result = await _store.TryAnswerNeedsYouAsync(
            requestId,
            actorUserId,
            isOwner,
            expectedVersion,
            answerRef,
            term,
            now,
            ct).ConfigureAwait(false);

        if (result.Status != NeedsYouMutationStatus.Succeeded || result.Claim is null)
        {
            return MapMutationFailure(result);
        }

        if (_queue is not null)
        {
            string escalationKey = MultiplayerConstants.PushEscalationIdempotencyKey(requestId);
            await _queue.CancelByKeyAsync(_options.PushEscalationQueueName, escalationKey, ct).ConfigureAwait(false);
        }

        string summary = request.Kind == NeedsYouKind.Secret
            ? $"Answered secret NeedsYou request '{requestId.Value}' via opaque binding reference."
            : $"Answered NeedsYou request '{requestId.Value}'.";

        await RecordAuditInternalAsync(
            result.WorkspaceId ?? request.WorkspaceId,
            new ActorAttribution(actorUserId, actorUserId, RunAsPolicy.Actor, term),
            action: "needs_you.answer",
            target: new ResourceRef("needs_you", requestId.Value, result.ProjectId ?? request.ProjectId, result.WorkspaceId ?? request.WorkspaceId),
            projectId: result.ProjectId ?? request.ProjectId,
            summary: summary,
            digestSource: request.Kind == NeedsYouKind.Secret ? answerRef : $"answered:{requestId.Value}:{result.Claim.Version}",
            ct).ConfigureAwait(false);

        return NoeResult<NeedsYouClaimResult>.Success(result.Claim);
    }

    // -------------------------------------------------------------------------
    // Private per-user notes (strictly isolated to OwnerUserId)
    // -------------------------------------------------------------------------

    public ValueTask<NoeResult<UserNoteRecord?>> GetPrivateNoteAsync(
        Principal actor,
        ProjectId project,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.UserId is not { } userId)
        {
            return ValueTask.FromResult(NoeResult<UserNoteRecord?>.Failure(
                NoeErrorCode.PolicyDenied,
                "An authenticated user is required to read private notes."));
        }

        return GetPrivateNoteAsync(actor, project, userId, ct);
    }

    public async ValueTask<NoeResult<UserNoteRecord?>> GetPrivateNoteAsync(
        Principal actor,
        ProjectId project,
        UserId ownerUserId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.Kind != PrincipalKind.User || actor.UserId is not { } actorUserId || actorUserId != ownerUserId)
        {
            // Even another workspace Owner cannot read a user's private note.
            return NoeResult<UserNoteRecord?>.Failure(
                NoeErrorCode.PolicyDenied,
                "Private notes are strictly isolated to their owning user.");
        }

        UserNoteRecord? note = await _store.GetUserNoteAsync(ownerUserId, project, ct).ConfigureAwait(false);
        return NoeResult<UserNoteRecord?>.Success(note);
    }

    public ValueTask<NoeResult<UserNoteRecord>> SavePrivateNoteAsync(
        Principal actor,
        ProjectId project,
        string content,
        long? expectedVersion = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.UserId is not { } userId)
        {
            return ValueTask.FromResult(NoeResult<UserNoteRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "An authenticated user is required to save private notes."));
        }

        return SavePrivateNoteAsync(actor, project, userId, content, expectedVersion, ct);
    }

    public async ValueTask<NoeResult<UserNoteRecord>> SavePrivateNoteAsync(
        Principal actor,
        ProjectId project,
        UserId ownerUserId,
        string content,
        long? expectedVersion = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(content);

        if (!CanMutate(actor, out UserId actorUserId) || actorUserId != ownerUserId)
        {
            return NoeResult<UserNoteRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only the owning non-viewer user may modify their private note.");
        }

        Sha256Digest digest = Sha256Digest.Compute(content);
        DateTimeOffset now = _timeProvider.GetUtcNow();
        UserNoteSaveResult saveResult = await _store.SaveUserNoteAsync(
            ownerUserId,
            project,
            content,
            digest,
            expectedVersion,
            now,
            ct).ConfigureAwait(false);

        if (!saveResult.Succeeded || saveResult.Note is null)
        {
            return NoeResult<UserNoteRecord>.Failure(
                NoeErrorCode.Conflict,
                saveResult.Message ?? "Private note version conflict.");
        }

        return NoeResult<UserNoteRecord>.Success(saveResult.Note);
    }

    // -------------------------------------------------------------------------
    // Drive learning approval gate
    // -------------------------------------------------------------------------

    /// <summary>
    /// Returns <c>true</c> when Drive learning changes require owner approval (default <c>true</c> for
    /// workspaces with more than one member per plan §24.1).
    /// </summary>
    public bool ShouldRequireLearningApproval(int workspaceMemberCount, bool? settingOverride = null)
    {
        if (settingOverride.HasValue)
        {
            return settingOverride.Value;
        }

        return workspaceMemberCount > 1 && _options.DriveLearningRequiresOwnerApproval;
    }

    public ValueTask SetWorkspaceMemberCountAsync(WorkspaceId workspaceId, int memberCount, CancellationToken ct = default) =>
        _store.SetWorkspaceMemberCountAsync(workspaceId, memberCount, ct);

    public ValueTask<NoeResult<DriveLearningProposal>> ProposeLearningAsync(
        Principal actor,
        ProjectId project,
        string path,
        long baseVersion,
        string patch,
        ThreadId? sourceThread,
        CancellationToken ct) =>
        SubmitLearningProposalAsync(
            actor,
            ActorWorkspace(actor),
            project,
            path,
            baseVersion,
            patch,
            sourceThread,
            workspaceMemberCountOverride: null,
            settingOverride: null,
            ct);

    public async ValueTask<NoeResult<DriveLearningProposal>> SubmitLearningProposalAsync(
        Principal actor,
        WorkspaceId workspace,
        ProjectId project,
        string path,
        long baseVersion,
        string patch,
        ThreadId? sourceThread = null,
        int? workspaceMemberCountOverride = null,
        bool? settingOverride = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanMutate(actor, out UserId actorUserId))
        {
            return NoeResult<DriveLearningProposal>.Failure(
                NoeErrorCode.PolicyDenied,
                "Viewers cannot submit Drive learning proposals.");
        }

        if (!actor.IsInWorkspace(workspace))
        {
            return NoeResult<DriveLearningProposal>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Principal is not scoped to workspace '{workspace.Value}'.");
        }

        if (string.IsNullOrWhiteSpace(path) || path.Contains("..", StringComparison.Ordinal) || Path.IsPathRooted(path))
        {
            return NoeResult<DriveLearningProposal>.Failure(
                NoeErrorCode.ValidationFailed,
                "Drive learning proposal path must be a safe relative document path.");
        }

        if (string.IsNullOrWhiteSpace(patch))
        {
            return NoeResult<DriveLearningProposal>.Failure(
                NoeErrorCode.ValidationFailed,
                "Drive learning proposal patch cannot be empty.");
        }

        int memberCount;
        if (workspaceMemberCountOverride.HasValue)
        {
            memberCount = workspaceMemberCountOverride.Value;
        }
        else
        {
            int? storedCount = await _store.GetWorkspaceMemberCountAsync(workspace, ct).ConfigureAwait(false);
            // Fail closed to multi-member semantics when no workspace count is registered.
            memberCount = storedCount ?? 2;
        }

        bool requiresApproval = ShouldRequireLearningApproval(memberCount, settingOverride);
        bool autoApprove = !requiresApproval || (actor.WorkspaceRole == WorkspaceRole.Owner && settingOverride != true);

        DateTimeOffset now = _timeProvider.GetUtcNow();
        var proposal = new DriveLearningProposal(
            ProposalId: Guid.CreateVersion7().ToString("D"),
            ProjectId: project,
            Path: path.Trim(),
            BaseVersion: baseVersion,
            Patch: patch,
            ProposedByUserId: actorUserId,
            SourceThreadId: sourceThread,
            State: autoApprove ? LearningProposalState.Approved : LearningProposalState.Open,
            DecidedBy: autoApprove ? actorUserId : null,
            DecidedAt: autoApprove ? now : null);

        // Bind the proposal to the workspace it was submitted in so only that workspace's owner can decide it (R-RET15A H1).
        await _store.InsertLearningProposalAsync(new LearningProposalRecord(proposal, now, workspace), ct).ConfigureAwait(false);
        await RecordAuditInternalAsync(
            workspace,
            new ActorAttribution(actorUserId, actorUserId, RunAsPolicy.Actor, _authorityTermProvider.CurrentTerm),
            action: autoApprove ? "drive_learning.apply_direct" : "drive_learning.propose",
            target: new ResourceRef("drive_learning_proposal", proposal.ProposalId, project, workspace),
            projectId: project,
            summary: autoApprove
                ? $"Applied Drive learning update to '{proposal.Path}' (base v{baseVersion})."
                : $"Submitted pending Drive learning proposal for '{proposal.Path}' (base v{baseVersion}).",
            ct).ConfigureAwait(false);

        return NoeResult<DriveLearningProposal>.Success(proposal);
    }

    public ValueTask<NoeResult<DriveLearningProposal>> DecideLearningAsync(
        Principal actor,
        string proposalId,
        bool approve,
        CancellationToken ct) =>
        DecideLearningProposalAsync(actor, proposalId, approve, ActorWorkspace(actor), ct);

    public async ValueTask<NoeResult<DriveLearningProposal>> DecideLearningProposalAsync(
        Principal actor,
        string proposalId,
        bool approve,
        WorkspaceId workspace,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (string.IsNullOrWhiteSpace(proposalId))
        {
            return NoeResult<DriveLearningProposal>.Failure(NoeErrorCode.ValidationFailed, "ProposalId is required.");
        }

        if (actor.Kind != PrincipalKind.User || actor.UserId is not { } deciderUserId || actor.WorkspaceRole != WorkspaceRole.Owner)
        {
            return NoeResult<DriveLearningProposal>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only a workspace owner may approve or reject Drive learning proposals.");
        }

        if (!actor.IsInWorkspace(workspace))
        {
            return NoeResult<DriveLearningProposal>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Principal is not scoped to workspace '{workspace.Value}'.");
        }

        // The decision must target the workspace the proposal was submitted in (R-RET15A H1). A proposal's workspace
        // never changes after insert, so this read cannot race the decision below.
        LearningProposalRecord? existing = await _store.GetLearningProposalAsync(proposalId, ct).ConfigureAwait(false);
        if (existing is null)
        {
            return NoeResult<DriveLearningProposal>.Failure(
                NoeErrorCode.NotFound,
                $"Proposal '{proposalId}' was not found.");
        }

        if (LearningProposalDecisionDenial(actor, existing, workspace) is { } denial)
        {
            return NoeResult<DriveLearningProposal>.Failure(NoeErrorCode.PolicyDenied, denial);
        }

        DateTimeOffset now = _timeProvider.GetUtcNow();
        LearningProposalDecisionResult result = await _store.TryDecideLearningProposalAsync(
            proposalId,
            deciderUserId,
            approve,
            now,
            ct).ConfigureAwait(false);

        if (result.Status == NeedsYouMutationStatus.NotFound)
        {
            return NoeResult<DriveLearningProposal>.Failure(
                NoeErrorCode.NotFound,
                result.Message ?? $"Proposal '{proposalId}' was not found.");
        }

        if (result.Status != NeedsYouMutationStatus.Succeeded || result.Proposal is null)
        {
            return NoeResult<DriveLearningProposal>.Failure(
                NoeErrorCode.Conflict,
                result.Message ?? $"Proposal '{proposalId}' cannot be decided.");
        }

        await RecordAuditInternalAsync(
            workspace,
            new ActorAttribution(deciderUserId, deciderUserId, RunAsPolicy.Actor, _authorityTermProvider.CurrentTerm),
            action: approve ? "drive_learning.approve" : "drive_learning.reject",
            target: new ResourceRef("drive_learning_proposal", proposalId, result.Proposal.ProjectId, workspace),
            projectId: result.Proposal.ProjectId,
            summary: $"{(approve ? "Approved" : "Rejected")} Drive learning proposal '{proposalId}' for '{result.Proposal.Path}'.",
            ct).ConfigureAwait(false);

        return NoeResult<DriveLearningProposal>.Success(result.Proposal);
    }

    // -------------------------------------------------------------------------
    // Audit log (append-only, filterable, JSONL export)
    // -------------------------------------------------------------------------

    public async ValueTask<NoeResult<AuditLogEntry>> AppendAuditAsync(AuditLogEntry entry, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(entry);
        AuditRecord saved = await _store.AppendAuditAsync(
            new AuditRecord(entry, entry.Target.ProjectId, Summary: null),
            ct).ConfigureAwait(false);
        return NoeResult<AuditLogEntry>.Success(saved.Entry);
    }

    public async ValueTask<NoeResult<AuditLogEntry>> AppendAuditAsync(
        AuditLogEntry entry,
        ProjectId? projectId,
        string? summary,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(entry);
        AuditRecord saved = await _store.AppendAuditAsync(
            new AuditRecord(entry, projectId ?? entry.Target.ProjectId, summary),
            ct).ConfigureAwait(false);
        return NoeResult<AuditLogEntry>.Success(saved.Entry);
    }

    public async IAsyncEnumerable<AuditLogEntry> ReadAuditAsync(
        Principal actor,
        WorkspaceId workspace,
        string? afterAuditId,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanRead(actor) || !actor.IsInWorkspace(workspace))
        {
            yield break;
        }

        IReadOnlyList<AuditRecord> records = await _store.QueryAuditAsync(
            new AuditQueryFilter(WorkspaceId: workspace, AfterAuditId: afterAuditId),
            ct).ConfigureAwait(false);

        foreach (AuditRecord record in records)
        {
            ct.ThrowIfCancellationRequested();
            yield return record.Entry;
        }
    }

    public async ValueTask<NoeResult<IReadOnlyList<AuditRecord>>> QueryAuditAsync(
        Principal actor,
        AuditQueryFilter filter,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(filter);
        if (!CanRead(actor))
        {
            return NoeResult<IReadOnlyList<AuditRecord>>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace members may query the audit log.");
        }

        if (ScopeAuditFilter(actor, filter) is not { } scoped)
        {
            return NoeResult<IReadOnlyList<AuditRecord>>.Failure(
                NoeErrorCode.PolicyDenied,
                "Principal may only query its own workspace's audit log.");
        }

        IReadOnlyList<AuditRecord> records = await _store.QueryAuditAsync(scoped, ct).ConfigureAwait(false);
        return NoeResult<IReadOnlyList<AuditRecord>>.Success(records);
    }

    public async ValueTask<NoeResult<string>> ExportJsonlAsync(
        Principal actor,
        AuditQueryFilter filter,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(filter);
        if (!CanRead(actor))
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace members may export the audit log.");
        }

        if (ScopeAuditFilter(actor, filter) is not { } scoped)
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.PolicyDenied,
                "Principal may only export its own workspace's audit log.");
        }

        string jsonl = await _store.ExportJsonlAsync(scoped, ct).ConfigureAwait(false);
        return NoeResult<string>.Success(jsonl);
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    /// <summary>The workspace an interface call without an explicit workspace acts in; unscoped principals get none of theirs.</summary>
    private static WorkspaceId ActorWorkspace(Principal actor) =>
        actor.WorkspaceId is { } workspace && workspace != default ? workspace : UnscopedWorkspace;

    /// <summary>
    /// Restricts an audit query to the caller's workspace. System and instance administrators may query any workspace;
    /// anyone else gets their own workspace filled in, or null when they ask for another one.
    /// </summary>
    private static AuditQueryFilter? ScopeAuditFilter(Principal actor, AuditQueryFilter filter)
    {
        if (actor.Kind == PrincipalKind.System || actor.IsInstanceAdmin)
        {
            return filter;
        }

        if (filter.WorkspaceId is { } requested)
        {
            return actor.IsInWorkspace(requested) ? filter : null;
        }

        return actor.WorkspaceId is { } own && own != default ? filter with { WorkspaceId = own } : null;
    }

    /// <summary>
    /// Why <paramref name="actor"/> may not decide <paramref name="existing"/> in <paramref name="workspace"/>, or null
    /// when the decision may proceed. A proposal bound to a workspace may be decided only in that workspace by a
    /// principal scoped to it. A legacy proposal with no workspace binding, or one bound to the unscoped fallback,
    /// fails closed to instance administrators so no workspace owner can decide another workspace's learning.
    /// </summary>
    private static string? LearningProposalDecisionDenial(Principal actor, LearningProposalRecord existing, WorkspaceId workspace)
    {
        WorkspaceId bound = existing.WorkspaceId;
        if (bound == default || bound == UnscopedWorkspace)
        {
            return actor.Kind == PrincipalKind.User && actor.IsInstanceAdmin
                ? null
                : $"Drive learning proposal '{existing.Proposal.ProposalId}' has no workspace binding; only an instance administrator may decide it.";
        }

        return bound == workspace && actor.IsInWorkspace(bound)
            ? null
            : $"Principal is not scoped to the workspace of Drive learning proposal '{existing.Proposal.ProposalId}'.";
    }

    /// <summary>A refusal when the request exists in a workspace the actor is not scoped to; null otherwise.</summary>
    private async ValueTask<NoeResult<NeedsYouClaimResult>?> RequestOutsideActorWorkspaceAsync(
        Principal actor,
        RequestId requestId,
        CancellationToken ct)
    {
        NeedsYouRequestRecord? request = await _store.GetNeedsYouRequestAsync(requestId, ct).ConfigureAwait(false);
        return request is not null && !actor.IsInWorkspace(request.WorkspaceId) ? ForeignRequest(requestId) : null;
    }

    private static NoeResult<NeedsYouClaimResult> ForeignRequest(RequestId requestId) =>
        NoeResult<NeedsYouClaimResult>.Failure(
            NoeErrorCode.PolicyDenied,
            $"Principal is not scoped to the workspace of NeedsYou request '{requestId.Value}'.");

    private bool TryGetAsidePoster(Principal actor, out UserId userId)
    {
        userId = default;
        if (actor.Kind != PrincipalKind.User || actor.UserId is not { } id)
        {
            return false;
        }

        if (actor.WorkspaceRole is WorkspaceRole.Owner or WorkspaceRole.Collaborator)
        {
            userId = id;
            return true;
        }

        if (actor.WorkspaceRole == WorkspaceRole.Viewer && _options.AllowViewerAsidePosts)
        {
            userId = id;
            return true;
        }

        return false;
    }

    private static bool CanMutate(Principal actor, out UserId userId)
    {
        if (actor.Kind == PrincipalKind.User
            && actor.UserId is { } id
            && actor.WorkspaceRole is WorkspaceRole.Owner or WorkspaceRole.Collaborator)
        {
            userId = id;
            return true;
        }

        userId = default;
        return false;
    }

    private static bool CanRead(Principal actor) =>
        actor.Kind == PrincipalKind.System
        || (actor.Kind == PrincipalKind.User
            && actor.UserId is not null
            && actor.WorkspaceRole is WorkspaceRole.Owner or WorkspaceRole.Collaborator or WorkspaceRole.Viewer);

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

    private static NoeResult<NeedsYouClaimResult> MapMutationFailure(NeedsYouMutationResult result)
    {
        NoeErrorCode code = result.Status switch
        {
            NeedsYouMutationStatus.NotFound => NoeErrorCode.NotFound,
            NeedsYouMutationStatus.Forbidden => NoeErrorCode.PolicyDenied,
            NeedsYouMutationStatus.AlreadyClaimed or NeedsYouMutationStatus.VersionConflict or NeedsYouMutationStatus.InvalidState => NoeErrorCode.Conflict,
            _ => NoeErrorCode.Conflict
        };

        return NoeResult<NeedsYouClaimResult>.Failure(code, result.Message ?? result.Status.ToString());
    }

    private async ValueTask RecordAuditInternalAsync(
        WorkspaceId workspace,
        ActorAttribution attribution,
        string action,
        ResourceRef target,
        ProjectId? projectId,
        string summary,
        CancellationToken ct)
    {
        await RecordAuditInternalAsync(workspace, attribution, action, target, projectId, summary, summary, ct)
            .ConfigureAwait(false);
    }

    private async ValueTask RecordAuditInternalAsync(
        WorkspaceId workspace,
        ActorAttribution attribution,
        string action,
        ResourceRef target,
        ProjectId? projectId,
        string summary,
        string digestSource,
        CancellationToken ct)
    {
        var entry = new AuditLogEntry(
            AuditId: Guid.CreateVersion7().ToString("D"),
            WorkspaceId: workspace,
            Attribution: attribution,
            Action: action,
            Target: target,
            DetailsDigest: ComputeDigest(digestSource),
            At: _timeProvider.GetUtcNow());

        await _store.AppendAuditAsync(new AuditRecord(entry, projectId, summary), ct).ConfigureAwait(false);
    }

    private static Sha256Digest ComputeDigest(string text) =>
        Sha256Digest.Compute(Encoding.UTF8.GetBytes(text));
}
