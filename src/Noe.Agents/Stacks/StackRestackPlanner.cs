using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Computes ordered cascade retarget/restack plans when an upstream stack PR merges or updates its head SHA.
/// </summary>
internal static class StackRestackPlanner
{
    public static StackRestackPlan ComputeRestackPlan(
        PrStackDescriptor stack,
        IReadOnlyList<PrStackNode> ordered,
        int triggerIndex,
        RestackTriggerKind trigger,
        GitRevision triggerNewSha,
        RestackStrategy strategy,
        DateTimeOffset now)
    {
        var triggerNode = ordered[triggerIndex];
        var downstream = new List<PrStackNode>(Math.Max(0, ordered.Count - triggerIndex - 1));
        for (var i = triggerIndex + 1; i < ordered.Count; i++)
        {
            if (!ordered[i].IsMerged)
                downstream.Add(ordered[i]);
        }

        var steps = new RestackStep[downstream.Count];
        var invalidatedKeys = new List<RoundKey>();

        for (var i = 0; i < downstream.Count; i++)
        {
            var child = downstream[i];
            string targetBase;
            bool retargetBase;
            GitRevision? newBaseSha;

            if (i == 0)
            {
                if (trigger == RestackTriggerKind.ParentMerged)
                {
                    targetBase = stack.RootBaseBranch;
                    retargetBase = true;
                    newBaseSha = triggerNewSha;
                }
                else
                {
                    targetBase = triggerNode.BranchName;
                    retargetBase = !string.Equals(child.BaseBranchName, targetBase, StringComparison.Ordinal);
                    newBaseSha = triggerNewSha;
                }
            }
            else
            {
                var immediateParent = downstream[i - 1];
                targetBase = immediateParent.BranchName;
                retargetBase = !string.Equals(child.BaseBranchName, targetBase, StringComparison.Ordinal);
                newBaseSha = null; // Known after immediateParent completes its rebase/update-branch.
            }

            if (child.ActiveRoundKey is { } staleRoundKey)
                invalidatedKeys.Add(staleRoundKey);

            steps[i] = new RestackStep(
                StepOrder: i + 1,
                Position: child.Position,
                PrNumber: child.PrNumber,
                BranchName: child.BranchName,
                PreviousBaseBranch: child.BaseBranchName,
                TargetBaseBranch: targetBase,
                RetargetBaseBranch: retargetBase,
                ExpectedHeadSha: child.HeadSha,
                PreviousBaseSha: child.BaseSha,
                NewBaseSha: newBaseSha,
                Strategy: strategy,
                InvalidateVerificationRound: true,
                InvalidatedRoundKey: child.ActiveRoundKey,
                PreviousVerificationState: child.VerificationState,
                StartNewVerificationRound: true);
        }

        return new StackRestackPlan(
            stack.WorkItemId,
            stack.ProjectId,
            stack.RepositoryId,
            stack.RootBaseBranch,
            trigger,
            triggerNode.PrNumber,
            triggerNewSha,
            Array.AsReadOnly(steps),
            Array.AsReadOnly(invalidatedKeys.ToArray()),
            now);
    }
}
