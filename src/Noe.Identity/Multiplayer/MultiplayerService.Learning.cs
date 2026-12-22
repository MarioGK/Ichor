using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class MultiplayerService
{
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
}
