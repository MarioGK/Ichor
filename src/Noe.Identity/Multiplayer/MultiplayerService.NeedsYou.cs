using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class MultiplayerService
{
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
}
