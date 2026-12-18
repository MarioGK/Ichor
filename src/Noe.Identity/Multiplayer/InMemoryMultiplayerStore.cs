using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// Thread-safe in-memory implementation of <see cref="IMultiplayerStore"/> and <see cref="IAuditLogStore"/>.
/// Uses an exclusive lock for claim/release/answer transitions so concurrent races produce exactly one winner.
/// </summary>
public sealed class InMemoryMultiplayerStore : IMultiplayerStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<GrantId, ProviderGrantRecord> _grants = [];
    private readonly Dictionary<EventId, AsideMessageRecord> _asideMessages = [];
    private readonly List<EventId> _asideOrder = [];
    private readonly Dictionary<EventId, PromotedMessageRecord> _promotedMessages = [];
    private readonly List<EventId> _promotedOrder = [];
    // Keep request mutations serialized while asynchronously scheduling a deadline. Audit readers
    // use _gate, so publish the mutation and its audit together under that lock as well.
    private readonly SemaphoreSlim _needsYouGate = new(1, 1);
    private readonly Dictionary<RequestId, NeedsYouRequestRecord> _requests = [];
    private readonly Dictionary<RequestId, ActiveClaim> _claims = [];
    private readonly Dictionary<(UserId UserId, ProjectId ProjectId), UserNoteRecord> _notes = [];
    private readonly Dictionary<string, LearningProposalRecord> _proposals = new(StringComparer.Ordinal);
    private readonly Dictionary<WorkspaceId, int> _workspaceMemberCounts = [];
    private readonly List<AuditRecord> _auditLog = [];

    private sealed record ActiveClaim(UserId ClaimedByUserId, AuthorityTerm Term, DateTimeOffset ClaimedAt, DateTimeOffset ExpiresAt);

    public ValueTask UpsertProviderGrantAsync(ProviderGrantRecord grant, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(grant);
        lock (_gate)
        {
            _grants[grant.GrantId] = grant;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<ProviderGrantRecord?> GetProviderGrantAsync(GrantId grantId, CancellationToken ct)
    {
        lock (_gate)
        {
            _grants.TryGetValue(grantId, out ProviderGrantRecord? grant);
            return ValueTask.FromResult(grant);
        }
    }

    public ValueTask<ProviderGrantRecord?> RevokeProviderGrantAsync(GrantId grantId, DateTimeOffset revokedAt, CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_grants.TryGetValue(grantId, out ProviderGrantRecord? existing))
            {
                return ValueTask.FromResult<ProviderGrantRecord?>(null);
            }

            ProviderGrantRecord updated = existing.RevokedAt is null ? existing with { RevokedAt = revokedAt } : existing;
            _grants[grantId] = updated;
            return ValueTask.FromResult<ProviderGrantRecord?>(updated);
        }
    }

    public ValueTask<IReadOnlyList<ProviderGrantRecord>> ListProviderGrantsAsync(UserId ownerUserId, CancellationToken ct)
    {
        lock (_gate)
        {
            List<ProviderGrantRecord> result = [];
            foreach (ProviderGrantRecord grant in _grants.Values)
            {
                if (grant.OwnerUserId == ownerUserId)
                {
                    result.Add(grant);
                }
            }

            return ValueTask.FromResult<IReadOnlyList<ProviderGrantRecord>>(result);
        }
    }

    public ValueTask InsertAsideMessageAsync(AsideMessageRecord message, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(message);
        lock (_gate)
        {
            _asideMessages.Add(message.EventId, message);
            _asideOrder.Add(message.EventId);
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<AsideMessageRecord?> GetAsideMessageAsync(EventId eventId, CancellationToken ct)
    {
        lock (_gate)
        {
            _asideMessages.TryGetValue(eventId, out AsideMessageRecord? message);
            return ValueTask.FromResult(message);
        }
    }

    public ValueTask<IReadOnlyList<AsideMessageRecord>> ListAsideMessagesAsync(ThreadId threadId, CancellationToken ct)
    {
        lock (_gate)
        {
            List<AsideMessageRecord> result = [];
            foreach (EventId id in _asideOrder)
            {
                if (_asideMessages.TryGetValue(id, out AsideMessageRecord? message) && message.ThreadId == threadId)
                {
                    result.Add(message);
                }
            }

            return ValueTask.FromResult<IReadOnlyList<AsideMessageRecord>>(result);
        }
    }

    public ValueTask<PromotedMessageRecord?> PromoteAsideMessageAsync(
        ThreadId threadId,
        EventId asideEventId,
        EventId promotedEventId,
        UserId promotedByUserId,
        DateTimeOffset promotedAt,
        CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_asideMessages.TryGetValue(asideEventId, out AsideMessageRecord? aside) || aside.ThreadId != threadId)
            {
                return ValueTask.FromResult<PromotedMessageRecord?>(null);
            }

            if (aside.PromotedEventId is { } existingPromotedId
                && _promotedMessages.TryGetValue(existingPromotedId, out PromotedMessageRecord? existingPromoted))
            {
                return ValueTask.FromResult<PromotedMessageRecord?>(existingPromoted);
            }

            var promoted = new PromotedMessageRecord(
                EventId: promotedEventId,
                ThreadId: threadId,
                SourceAsideEventId: asideEventId,
                PromotedByUserId: promotedByUserId,
                Text: aside.Text,
                CreatedAt: promotedAt);

            _promotedMessages[promotedEventId] = promoted;
            _promotedOrder.Add(promotedEventId);
            _asideMessages[asideEventId] = aside with
            {
                PromotedEventId = promotedEventId,
                PromotedByUserId = promotedByUserId,
                PromotedAt = promotedAt
            };

            return ValueTask.FromResult<PromotedMessageRecord?>(promoted);
        }
    }

    public ValueTask<IReadOnlyList<PromotedMessageRecord>> ListPromotedMessagesAsync(ThreadId threadId, CancellationToken ct)
    {
        lock (_gate)
        {
            List<PromotedMessageRecord> result = [];
            foreach (EventId id in _promotedOrder)
            {
                if (_promotedMessages.TryGetValue(id, out PromotedMessageRecord? message) && message.ThreadId == threadId)
                {
                    result.Add(message);
                }
            }

            return ValueTask.FromResult<IReadOnlyList<PromotedMessageRecord>>(result);
        }
    }

    public async ValueTask UpsertNeedsYouRequestAsync(NeedsYouRequestRecord request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        await _needsYouGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            _requests[request.RequestId] = request;
            if (request.State == NeedsYouState.Claimed
                && request.ClaimedByUserId is { } claimant
                && request.ClaimedAt is { } claimedAt
                && request.ClaimExpiresAt is { } claimExpiresAt)
            {
                _claims[request.RequestId] = new ActiveClaim(claimant, request.AuthorityTerm, claimedAt, claimExpiresAt);
            }
            else if (request.State != NeedsYouState.Claimed)
            {
                _claims.Remove(request.RequestId);
            }
        }
        finally
        {
            _needsYouGate.Release();
        }
    }

    public async ValueTask<NeedsYouRequestRecord?> GetNeedsYouRequestAsync(RequestId requestId, CancellationToken ct)
    {
        await _needsYouGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            _requests.TryGetValue(requestId, out NeedsYouRequestRecord? request);
            return request;
        }
        finally
        {
            _needsYouGate.Release();
        }
    }

    public async ValueTask<NeedsYouMutationResult> TryClaimNeedsYouAsync(
        RequestId requestId,
        UserId claimantUserId,
        long expectedVersion,
        AuthorityTerm authorityTerm,
        DateTimeOffset now,
        DateTimeOffset expiresAt,
        CancellationToken ct,
        INoeQueue? queue = null)
    {
        await _needsYouGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!_requests.TryGetValue(requestId, out NeedsYouRequestRecord? request))
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.NotFound,
                    Message: $"NeedsYou request '{requestId.Value}' was not found.");
            }

            if (request.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.InvalidState,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"NeedsYou request '{requestId.Value}' cannot be claimed in state '{request.State}'.");
            }

            bool renewed = _claims.TryGetValue(requestId, out ActiveClaim? existing)
                && request.State == NeedsYouState.Claimed && existing.ExpiresAt > now;
            if (renewed && existing!.ClaimedByUserId != claimantUserId)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.AlreadyClaimed,
                    Claim: ToClaimResult(request),
                    ExistingClaimant: existing.ClaimedByUserId,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"{MultiplayerConstants.AlreadyClaimedPrefix}: request '{requestId.Value}' is claimed by '{existing.ClaimedByUserId.Value}'.");
            }

            if (expectedVersion > 0 && request.Version != expectedVersion)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.VersionConflict,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"Version mismatch for request '{requestId.Value}': expected {expectedVersion}, actual {request.Version}.");
            }

            DateTimeOffset claimedAt = renewed ? existing!.ClaimedAt : now;
            NeedsYouRequestRecord updated = request with
            {
                State = NeedsYouState.Claimed,
                Version = request.Version + 1,
                ClaimedByUserId = claimantUserId,
                ClaimedAt = claimedAt,
                ClaimExpiresAt = expiresAt,
                AuthorityTerm = authorityTerm,
                UpdatedAt = now
            };
            var audit = NeedsYouClaimAudit.Create(request, claimantUserId, authorityTerm, now, expiresAt, renewed);
            if (queue is not null)
            {
                var deadline = new NeedsYouClaimDeadline(requestId, updated.Version, expiresAt);
                var queued = await queue.EnqueueAsync(NeedsYouClaimDeadline.Queue,
                    deadline.ToEnqueueRequest(claimantUserId, authorityTerm), ct).ConfigureAwait(false);
                if (queued is { Status: EnqueueStatus.IdempotencyConflict })
                {
                    throw new InvalidOperationException(queued.ErrorMessage ?? "Conflicting claim deadline.");
                }
            }

            lock (_gate)
            {
                _auditLog.Add(audit);
                _claims[requestId] = new ActiveClaim(claimantUserId, authorityTerm, claimedAt, expiresAt);
                _requests[requestId] = updated;
            }

            return new NeedsYouMutationResult(
                renewed ? NeedsYouMutationStatus.Renewed : NeedsYouMutationStatus.Succeeded,
                Claim: ToClaimResult(updated),
                ExistingClaimant: renewed ? claimantUserId : null,
                Kind: updated.Kind,
                WorkspaceId: updated.WorkspaceId,
                ProjectId: updated.ProjectId);
        }
        finally
        {
            _needsYouGate.Release();
        }
    }

    public async ValueTask<NeedsYouMutationResult> TryReleaseNeedsYouAsync(
        RequestId requestId,
        UserId actorUserId,
        bool isOwnerOverride,
        long expectedVersion,
        AuthorityTerm authorityTerm,
        DateTimeOffset now,
        CancellationToken ct)
    {
        await _needsYouGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!_requests.TryGetValue(requestId, out NeedsYouRequestRecord? request))
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.NotFound,
                    Message: $"NeedsYou request '{requestId.Value}' was not found.");
            }

            if (request.State != NeedsYouState.Claimed || !_claims.TryGetValue(requestId, out ActiveClaim? claim) || claim.ExpiresAt <= now)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.InvalidState,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"NeedsYou request '{requestId.Value}' is not currently claimed.");
            }

            if (claim.ClaimedByUserId != actorUserId && !isOwnerOverride)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.Forbidden,
                    ExistingClaimant: claim.ClaimedByUserId,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"Only claimant '{claim.ClaimedByUserId.Value}' or a workspace owner may release request '{requestId.Value}'.");
            }

            if (expectedVersion > 0 && request.Version != expectedVersion)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.VersionConflict,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"Version mismatch for request '{requestId.Value}': expected {expectedVersion}, actual {request.Version}.");
            }

            var audit = NeedsYouClaimAudit.Create(request, actorUserId, authorityTerm, now, expiresAt: null);
            NeedsYouRequestRecord updated;
            lock (_gate)
            {
                _auditLog.Add(audit);
                updated = Reopen(request, authorityTerm, now);
            }

            return new NeedsYouMutationResult(
                NeedsYouMutationStatus.Succeeded,
                Claim: ToClaimResult(updated),
                Kind: updated.Kind,
                WorkspaceId: updated.WorkspaceId,
                ProjectId: updated.ProjectId);
        }
        finally
        {
            _needsYouGate.Release();
        }
    }

    public async ValueTask<bool> TryReopenExpiredClaimAsync(
        RequestId requestId,
        long expectedVersion,
        DateTimeOffset expectedExpiresAtUtc,
        DateTimeOffset now,
        AuthorityTerm authorityTerm,
        CancellationToken ct)
    {
        await _needsYouGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!_requests.TryGetValue(requestId, out var request) || request.State != NeedsYouState.Claimed
                || request.Version != expectedVersion || request.ClaimExpiresAt != expectedExpiresAtUtc
                || now < expectedExpiresAtUtc)
            {
                return false;
            }

            Reopen(request, authorityTerm, now);
            return true;
        }
        finally
        {
            _needsYouGate.Release();
        }
    }

    public async ValueTask<NeedsYouMutationResult> TryAnswerNeedsYouAsync(
        RequestId requestId,
        UserId actorUserId,
        bool isOwnerOverride,
        long expectedVersion,
        string answerRef,
        AuthorityTerm authorityTerm,
        DateTimeOffset now,
        CancellationToken ct)
    {
        await _needsYouGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!_requests.TryGetValue(requestId, out NeedsYouRequestRecord? request))
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.NotFound,
                    Message: $"NeedsYou request '{requestId.Value}' was not found.");
            }

            if (request.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.InvalidState,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"NeedsYou request '{requestId.Value}' is already in terminal state '{request.State}'.");
            }

            bool hasActiveClaim = _claims.TryGetValue(requestId, out ActiveClaim? claim) && claim.ExpiresAt > now;
            if (!hasActiveClaim && !isOwnerOverride)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.Forbidden,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"NeedsYou request '{requestId.Value}' must be actively claimed before answering.");
            }

            if (hasActiveClaim && claim!.ClaimedByUserId != actorUserId && !isOwnerOverride)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.Forbidden,
                    ExistingClaimant: claim.ClaimedByUserId,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"Only active claimant '{claim.ClaimedByUserId.Value}' or a workspace owner may answer request '{requestId.Value}'.");
            }

            if (expectedVersion > 0 && request.Version != expectedVersion)
            {
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.VersionConflict,
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId,
                    Message: $"Version mismatch for request '{requestId.Value}': expected {expectedVersion}, actual {request.Version}.");
            }

            _claims.Remove(requestId);
            NeedsYouRequestRecord updated = request with
            {
                State = NeedsYouState.Answered,
                Version = request.Version + 1,
                AnsweredByUserId = actorUserId,
                AnswerRef = answerRef,
                ClaimExpiresAt = null,
                AuthorityTerm = authorityTerm,
                UpdatedAt = now,
                ResolvedAt = now
            };
            _requests[requestId] = updated;

            return new NeedsYouMutationResult(
                NeedsYouMutationStatus.Succeeded,
                Claim: ToClaimResult(updated),
                Kind: updated.Kind,
                WorkspaceId: updated.WorkspaceId,
                ProjectId: updated.ProjectId);
        }
        finally
        {
            _needsYouGate.Release();
        }
    }

    private NeedsYouRequestRecord Reopen(NeedsYouRequestRecord request, AuthorityTerm authorityTerm, DateTimeOffset now)
    {
        _claims.Remove(request.RequestId);
        NeedsYouRequestRecord updated = request with
        {
            State = NeedsYouState.Open,
            Version = request.Version + 1,
            ClaimedByUserId = null,
            ClaimedAt = null,
            ClaimExpiresAt = null,
            AuthorityTerm = authorityTerm,
            UpdatedAt = now
        };
        _requests[request.RequestId] = updated;

        return updated;
    }

    public ValueTask<UserNoteRecord?> GetUserNoteAsync(UserId ownerUserId, ProjectId projectId, CancellationToken ct)
    {
        lock (_gate)
        {
            _notes.TryGetValue((ownerUserId, projectId), out UserNoteRecord? note);
            return ValueTask.FromResult(note);
        }
    }

    public ValueTask<UserNoteSaveResult> SaveUserNoteAsync(
        UserId ownerUserId,
        ProjectId projectId,
        string content,
        Sha256Digest contentDigest,
        long? expectedVersion,
        DateTimeOffset now,
        CancellationToken ct)
    {
        lock (_gate)
        {
            var key = (ownerUserId, projectId);
            long currentVersion = _notes.TryGetValue(key, out UserNoteRecord? existing) ? existing.Version : 0;
            if (expectedVersion.HasValue && expectedVersion.Value != currentVersion)
            {
                return ValueTask.FromResult(new UserNoteSaveResult(
                    false,
                    existing,
                    $"Private note version conflict: expected {expectedVersion.Value}, actual {currentVersion}."));
            }

            var updated = new UserNoteRecord(ownerUserId, projectId, content, contentDigest, currentVersion + 1, now);
            _notes[key] = updated;
            return ValueTask.FromResult(new UserNoteSaveResult(true, updated));
        }
    }

    public ValueTask InsertLearningProposalAsync(LearningProposalRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        lock (_gate)
        {
            _proposals[record.Proposal.ProposalId] = record;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<LearningProposalRecord?> GetLearningProposalAsync(string proposalId, CancellationToken ct)
    {
        lock (_gate)
        {
            _proposals.TryGetValue(proposalId, out LearningProposalRecord? record);
            return ValueTask.FromResult(record);
        }
    }

    public ValueTask<IReadOnlyList<LearningProposalRecord>> ListLearningProposalsAsync(ProjectId projectId, CancellationToken ct)
    {
        lock (_gate)
        {
            List<LearningProposalRecord> result = [];
            foreach (LearningProposalRecord record in _proposals.Values)
            {
                if (record.Proposal.ProjectId == projectId)
                {
                    result.Add(record);
                }
            }

            return ValueTask.FromResult<IReadOnlyList<LearningProposalRecord>>(result);
        }
    }

    public ValueTask<LearningProposalDecisionResult> TryDecideLearningProposalAsync(
        string proposalId,
        UserId decidedByUserId,
        bool approve,
        DateTimeOffset decidedAt,
        CancellationToken ct)
    {
        lock (_gate)
        {
            if (!_proposals.TryGetValue(proposalId, out LearningProposalRecord? existing))
            {
                return ValueTask.FromResult(new LearningProposalDecisionResult(
                    NeedsYouMutationStatus.NotFound,
                    Message: $"Drive learning proposal '{proposalId}' was not found."));
            }

            if (existing.Proposal.State != LearningProposalState.Open)
            {
                return ValueTask.FromResult(new LearningProposalDecisionResult(
                    NeedsYouMutationStatus.InvalidState,
                    existing.Proposal,
                    $"Drive learning proposal '{proposalId}' is already in state '{existing.Proposal.State}'."));
            }

            DriveLearningProposal decided = existing.Proposal with
            {
                State = approve ? LearningProposalState.Approved : LearningProposalState.Rejected,
                DecidedBy = decidedByUserId,
                DecidedAt = decidedAt
            };
            _proposals[proposalId] = existing with { Proposal = decided };

            return ValueTask.FromResult(new LearningProposalDecisionResult(
                NeedsYouMutationStatus.Succeeded,
                decided));
        }
    }

    public ValueTask SetWorkspaceMemberCountAsync(WorkspaceId workspaceId, int memberCount, CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(memberCount);
        lock (_gate)
        {
            _workspaceMemberCounts[workspaceId] = memberCount;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<int?> GetWorkspaceMemberCountAsync(WorkspaceId workspaceId, CancellationToken ct)
    {
        lock (_gate)
        {
            if (_workspaceMemberCounts.TryGetValue(workspaceId, out int count))
            {
                return ValueTask.FromResult<int?>(count);
            }

            return ValueTask.FromResult<int?>(null);
        }
    }

    public ValueTask<AuditRecord> AppendAuditAsync(AuditRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        lock (_gate)
        {
            _auditLog.Add(record);
        }

        return ValueTask.FromResult(record);
    }

    public ValueTask<IReadOnlyList<AuditRecord>> QueryAuditAsync(AuditQueryFilter filter, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(filter);
        int limit = filter.Limit <= 0 ? 500 : filter.Limit;

        lock (_gate)
        {
            bool passedCursor = string.IsNullOrEmpty(filter.AfterAuditId);
            List<AuditRecord> result = [];
            foreach (AuditRecord record in _auditLog)
            {
                if (!passedCursor)
                {
                    if (string.Equals(record.Entry.AuditId, filter.AfterAuditId, StringComparison.Ordinal))
                    {
                        passedCursor = true;
                    }

                    continue;
                }

                if (!AuditJsonlFormatter.MatchesFilter(record, filter))
                {
                    continue;
                }

                result.Add(record);
                if (result.Count >= limit)
                {
                    break;
                }
            }

            return ValueTask.FromResult<IReadOnlyList<AuditRecord>>(result);
        }
    }

    public async ValueTask<string> ExportJsonlAsync(AuditQueryFilter filter, CancellationToken ct)
    {
        IReadOnlyList<AuditRecord> records = await QueryAuditAsync(filter, ct).ConfigureAwait(false);
        return AuditJsonlFormatter.FormatJsonl(records);
    }

    private static NeedsYouClaimResult ToClaimResult(NeedsYouRequestRecord request) =>
        new(
            request.RequestId,
            request.State,
            request.Version,
            request.ClaimedByUserId,
            request.ClaimedAt,
            request.ClaimExpiresAt);
}
