using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// Provides the current committed authority term stamped onto attributions, claims, and audit entries.
/// </summary>
public interface IAuthorityTermProvider
{
    AuthorityTerm CurrentTerm { get; }
}

public sealed class StaticAuthorityTermProvider(AuthorityTerm term) : IAuthorityTermProvider
{
    private long _term = term.Value;

    public AuthorityTerm CurrentTerm => new(Volatile.Read(ref _term));

    public void AdvanceTo(AuthorityTerm term)
    {
        long next = term.Value;
        while (true)
        {
            long current = Volatile.Read(ref _term);
            if (next <= current || Interlocked.CompareExchange(ref _term, next, current) == current)
            {
                return;
            }
        }
    }
}

/// <summary>
/// Append-only audit log store supporting filtered reads and deterministic JSONL export (plan §20.8).
/// </summary>
public interface IAuditLogStore
{
    ValueTask<AuditRecord> AppendAuditAsync(AuditRecord record, CancellationToken ct);
    ValueTask<IReadOnlyList<AuditRecord>> QueryAuditAsync(AuditQueryFilter filter, CancellationToken ct);
    ValueTask<string> ExportJsonlAsync(AuditQueryFilter filter, CancellationToken ct);
}

/// <summary>One-shot queue payload. A renewal gets a new version and its own deadline.</summary>
public sealed record NeedsYouClaimDeadline(RequestId RequestId, long ExpectedVersion, DateTimeOffset ExpectedExpiresAtUtc)
{
    public static readonly QueueName Queue = new("needs-you-claim-expiry");

    internal EnqueueRequest ToEnqueueRequest(UserId actor, AuthorityTerm term) => new()
    {
        PayloadJson = JsonSerializer.Serialize(this, NoeJsonConventions.Options),
        IdempotencyKey = $"needs-you-claim-expiry:{RequestId.Value}:{ExpectedVersion}",
        NotBefore = ExpectedExpiresAtUtc,
        AuthorityTerm = term,
        ActorUserId = actor
    };
}

internal static class NeedsYouClaimAudit
{
    // Bind the audit to the actual workspace, project and transition observed inside the write.
    public static AuditRecord Create(NeedsYouRequestRecord request, UserId actor, AuthorityTerm term,
        DateTimeOffset now, DateTimeOffset? expiresAt, bool renewed = false)
    {
        string action = expiresAt is null ? "needs_you.release" : renewed ? "needs_you.claim_renew" : "needs_you.claim";
        string summary = expiresAt is null
            ? $"Released NeedsYou request '{request.RequestId.Value}'."
            : $"Claimed NeedsYou request '{request.RequestId.Value}' until {expiresAt:O}.";
        var entry = new AuditLogEntry(
            Guid.CreateVersion7().ToString("D"), request.WorkspaceId,
            new ActorAttribution(actor, actor, RunAsPolicy.Actor, term), action,
            new ResourceRef("needs_you", request.RequestId.Value, request.ProjectId, request.WorkspaceId),
            Sha256Digest.Compute(summary), now);
        return new AuditRecord(entry, request.ProjectId, summary);
    }
}

/// <summary>
/// Storage abstraction for multiplayer state: provider grants, <c>aside</c> messages, atomic
/// <c>Needs you</c> claims, private user notes, Drive learning proposals, and append-only audit log.
/// </summary>
public interface IMultiplayerStore : IAuditLogStore
{
    ValueTask UpsertProviderGrantAsync(ProviderGrantRecord grant, CancellationToken ct);
    ValueTask<ProviderGrantRecord?> GetProviderGrantAsync(GrantId grantId, CancellationToken ct);
    ValueTask<ProviderGrantRecord?> RevokeProviderGrantAsync(GrantId grantId, DateTimeOffset revokedAt, CancellationToken ct);
    ValueTask<IReadOnlyList<ProviderGrantRecord>> ListProviderGrantsAsync(UserId ownerUserId, CancellationToken ct);

    ValueTask InsertAsideMessageAsync(AsideMessageRecord message, CancellationToken ct);
    ValueTask<AsideMessageRecord?> GetAsideMessageAsync(EventId eventId, CancellationToken ct);
    ValueTask<IReadOnlyList<AsideMessageRecord>> ListAsideMessagesAsync(ThreadId threadId, CancellationToken ct);
    ValueTask<PromotedMessageRecord?> PromoteAsideMessageAsync(
        ThreadId threadId,
        EventId asideEventId,
        EventId promotedEventId,
        UserId promotedByUserId,
        DateTimeOffset promotedAt,
        CancellationToken ct);
    ValueTask<IReadOnlyList<PromotedMessageRecord>> ListPromotedMessagesAsync(ThreadId threadId, CancellationToken ct);

    ValueTask UpsertNeedsYouRequestAsync(NeedsYouRequestRecord request, CancellationToken ct);
    ValueTask<NeedsYouRequestRecord?> GetNeedsYouRequestAsync(RequestId requestId, CancellationToken ct);

    /// <summary>Claim or renew with the corresponding audit and optional queue deadline in the same write.</summary>
    ValueTask<NeedsYouMutationResult> TryClaimNeedsYouAsync(
        RequestId requestId,
        UserId claimantUserId,
        long expectedVersion,
        AuthorityTerm authorityTerm,
        DateTimeOffset now,
        DateTimeOffset expiresAt,
        CancellationToken ct,
        INoeQueue? queue = null);

    ValueTask<bool> TryReopenExpiredClaimAsync(
        RequestId requestId,
        long expectedVersion,
        DateTimeOffset expectedExpiresAtUtc,
        DateTimeOffset now,
        AuthorityTerm authorityTerm,
        CancellationToken ct);

    /// <summary>Release and append the corresponding audit in the same write.</summary>
    ValueTask<NeedsYouMutationResult> TryReleaseNeedsYouAsync(
        RequestId requestId,
        UserId actorUserId,
        bool isOwnerOverride,
        long expectedVersion,
        AuthorityTerm authorityTerm,
        DateTimeOffset now,
        CancellationToken ct);

    ValueTask<NeedsYouMutationResult> TryAnswerNeedsYouAsync(
        RequestId requestId,
        UserId actorUserId,
        bool isOwnerOverride,
        long expectedVersion,
        string answerRef,
        AuthorityTerm authorityTerm,
        DateTimeOffset now,
        CancellationToken ct);

    ValueTask<UserNoteRecord?> GetUserNoteAsync(UserId ownerUserId, ProjectId projectId, CancellationToken ct);
    ValueTask<UserNoteSaveResult> SaveUserNoteAsync(
        UserId ownerUserId,
        ProjectId projectId,
        string content,
        Sha256Digest contentDigest,
        long? expectedVersion,
        DateTimeOffset now,
        CancellationToken ct);

    ValueTask InsertLearningProposalAsync(LearningProposalRecord record, CancellationToken ct);
    ValueTask<LearningProposalRecord?> GetLearningProposalAsync(string proposalId, CancellationToken ct);
    ValueTask<IReadOnlyList<LearningProposalRecord>> ListLearningProposalsAsync(ProjectId projectId, CancellationToken ct);
    ValueTask<LearningProposalDecisionResult> TryDecideLearningProposalAsync(
        string proposalId,
        UserId decidedByUserId,
        bool approve,
        DateTimeOffset decidedAt,
        CancellationToken ct);

    ValueTask SetWorkspaceMemberCountAsync(WorkspaceId workspaceId, int memberCount, CancellationToken ct);
    ValueTask<int?> GetWorkspaceMemberCountAsync(WorkspaceId workspaceId, CancellationToken ct);
}
