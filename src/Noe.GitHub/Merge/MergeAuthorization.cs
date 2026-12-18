using Noe.Abstractions.Events;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.GitHub.Verification;
using Noe.Primitives;

namespace Noe.GitHub.Merge;

internal sealed record Refusal(MergeStatus Status, string Reason);

internal static class MergeAuthorization
{
    internal static bool Matches(MergeRequest request, VerificationRound round) =>
        round.Binding == new RoundBinding(request.RoundKey, request.ExpectedHeadSha, request.ExpectedBaseSha,
            request.PolicyDigest, request.IsMergeGroup) && round.Snapshot.ProjectId == request.ProjectId &&
        round.Snapshot.RepositoryId == request.RepositoryId && round.Snapshot.PrNumber == request.PrNumber;

    internal static Refusal? Round(MergeRequest request, VerificationRound round)
    {
        var snapshot = round.Snapshot;
        if (!Matches(request, round))
            return new(MergeStatus.BlockedByChecks, "Verification round does not match the request.");
        if (snapshot.ProtectedPathTriggered && (!snapshot.ProtectedPathApproved ||
            round.Approval is not { HasOwner: true } || round.Approval.Binding != round.Binding))
            return new(MergeStatus.BlockedByProtectedPath, "Owner approval for this exact round is required.");
        if (snapshot.VerificationState != VerificationState.Verified || snapshot.OpenBlockingFindingsCount != 0 ||
            VerificationRoundReducer.Evaluate(round).Reason != VerificationReason.None)
            return new(MergeStatus.BlockedByChecks, "Round is no longer verified or has blocking findings.");
        return null;
    }

    internal static Refusal? Policy(MergeRequest request, VerificationRound round, PolicySnapshot policy, GitRevision liveBase)
    {
        var merge = policy.MergePolicy;
        if (policy.ProjectId != request.ProjectId || policy.TrustedBase != liveBase || policy.Digest != request.PolicyDigest ||
            !merge.AutoMerge || merge.RequiredChecks.Count == 0 || merge.RequiredChecks.Any(string.IsNullOrWhiteSpace) ||
            merge.Method is not ("squash" or "merge" or "rebase") ||
            !round.Snapshot.ExpectedRequiredChecks.ToHashSet(StringComparer.Ordinal).SetEquals(merge.RequiredChecks) ||
            !round.ExpectedExternalChecks.ToHashSet().SetEquals(merge.ExternalChecks.Select(c => new CheckSourceIdentity(c.Name, c.App))))
            return new(MergeStatus.BlockedByPolicy, "Trusted base policy changed or does not authorize auto-merge.");
        return null;
    }

    internal static Refusal? Protection(MergeRequest request, LivePull pull, MergeContext context,
        GitHubBranchProtection protection, bool useQueue)
    {
        if (protection.Repository != request.RepositoryId || protection.Branch != request.BaseBranch ||
            context.WorkspaceId == default || request.IsMergeGroup && !useQueue)
            return new(MergeStatus.BlockedByPolicy, "Missing project, branch protection or merge queue binding.");
        if (!useQueue && (!protection.Protected || !protection.StrictUpToDate ||
            protection.RequiredStatusChecks.Count == 0 || context.AppBypassesProtection is not false))
            return new(MergeStatus.BlockedByPolicy, "Strict status checks without App bypass are mandatory.");
        if (pull.ReviewDecision is not (null or "APPROVED") ||
            protection.RequiredApprovingReviewCount > 0 && pull.ReviewDecision != "APPROVED")
            return new(MergeStatus.BlockedByChecks, "Required GitHub reviews are not approved.");
        return null;
    }

    internal static async Task<bool> ChecksPassedAsync(IGitHubAppClient app, GitHubMergeApi api,
        MergeRequest request, VerificationRound round, CancellationToken ct)
    {
        var head = request.ExpectedHeadSha.Value;
        var runs = await app.ListCheckRunsAsync(request.RepositoryId, head, ct);
        var missing = round.ExpectedExternalChecks.ToHashSet();
        if (missing.Any(c => c.IsNoeSelfCheck)) return false;
        // Different Apps may publish the same name. The newest run for each *pair* governs.
        foreach (var run in runs.Where(c => c.HeadSha == head).OrderByDescending(c => c.Id))
        {
            if (!missing.Any(c => c.Name == run.Name)) continue;
            var (slug, passed) = await api.ReadCheckAsync(request.RepositoryId, run, ct);
            if (string.IsNullOrWhiteSpace(slug)) return false;
            if (missing.Remove(new(run.Name, slug)) && !passed) return false;
        }
        return missing.Count == 0;
    }
}
