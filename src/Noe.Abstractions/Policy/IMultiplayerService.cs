using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Abstractions.Policy;

public interface IMultiplayerService
{
    /// <summary>Resolve the actor and current term. Personal accounts require ownership or a valid provider grant.</summary>
    ValueTask<NoeResult<ActorAttribution>> ResolveRunAsAsync(
        Principal actor, WorkspaceId workspace, ProviderInstanceId provider, RunAsPolicy policy, GrantId? grant, CancellationToken ct);

    /// <summary>Store for members only. Turn input, compaction and handoff must exclude asides.</summary>
    ValueTask<NoeResult<EventId>> PostAsideAsync(Principal actor, ThreadId thread, string text, CancellationToken ct);

    /// <summary>Create a separate bot-visible message from a member's explicit promotion.</summary>
    ValueTask<NoeResult<EventId>> PromoteAsideAsync(Principal actor, ThreadId thread, EventId aside, CancellationToken ct);

    /// <summary>Claim open requests by version CAS. Reopen after ten minutes of inactivity.</summary>
    ValueTask<NoeResult<NeedsYouClaimResult>> ClaimAsync(Principal actor, RequestId request, long expectedVersion, CancellationToken ct);

    /// <summary>Only the claimant may release the matching version.</summary>
    ValueTask<NoeResult<NeedsYouClaimResult>> ReleaseAsync(Principal actor, RequestId request, long expectedVersion, CancellationToken ct);

    /// <summary>
    /// Atomically answer the claimant's matching version. Reject secret requests before recording any response.
    /// Secret answers go exclusively through IVaultService.BindSecretRequestAsync.
    /// </summary>
    ValueTask<NoeResult<NeedsYouClaimResult>> AnswerAsync(
        Principal actor, RequestId request, long expectedVersion, string responseJson, CancellationToken ct);

    ValueTask<NoeResult<DriveLearningProposal>> ProposeLearningAsync(
        Principal actor, ProjectId project, string path, long baseVersion, string patch, ThreadId? sourceThread, CancellationToken ct);

    /// <summary>Enforce the workspace owner gate and apply approved patches against the stored base version.</summary>
    ValueTask<NoeResult<DriveLearningProposal>> DecideLearningAsync(Principal actor, string proposalId, bool approve, CancellationToken ct);

    ValueTask<NoeResult<AuditLogEntry>> AppendAuditAsync(AuditLogEntry entry, CancellationToken ct);
    IAsyncEnumerable<AuditLogEntry> ReadAuditAsync(Principal actor, WorkspaceId workspace, string? afterAuditId, CancellationToken ct);
}
