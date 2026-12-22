using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Validates PR stack invariants (DAG acyclicity, contiguous positions, parent-child base linkage)
/// and provides zero-allocation ordering helpers when nodes are already position-sorted.
/// </summary>
internal static class PrStackValidator
{
    public static NoeResult<PrStackDescriptor> ValidateAndNormalizeStack(PrStackDescriptor stack)
    {
        if (stack is null)
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "Stack descriptor is required.");
        if (string.IsNullOrEmpty(stack.WorkItemId.Value))
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (string.IsNullOrEmpty(stack.ProjectId.Value))
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "ProjectId is required.");
        if (string.IsNullOrWhiteSpace(stack.RepositoryId))
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "RepositoryId is required.");
        if (string.IsNullOrWhiteSpace(stack.RootBaseBranch))
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "RootBaseBranch is required.");
        if (stack.Nodes is null || stack.Nodes.Count == 0)
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "A PR stack must contain at least one node.");

        var rootBase = stack.RootBaseBranch.Trim();
        var seenPrNumbers = new HashSet<int>();
        var seenBranches = new HashSet<string>(StringComparer.Ordinal);
        var seenPositions = new HashSet<int>();
        var baseByBranch = new Dictionary<string, string>(StringComparer.Ordinal);
        var normalizedNodes = new List<PrStackNode>(stack.Nodes.Count);

        foreach (var rawNode in stack.Nodes)
        {
            if (rawNode is null)
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "Stack contains a null node.");
            if (rawNode.Position <= 0 || rawNode.Position > stack.Nodes.Count)
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Stack node position {rawNode.Position} is out of range 1..{stack.Nodes.Count}.");
            if (!seenPositions.Add(rawNode.Position))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate stack position {rawNode.Position}.");
            if (rawNode.PrNumber <= 0)
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR number {rawNode.PrNumber} must be positive.");
            if (!seenPrNumbers.Add(rawNode.PrNumber))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate PR number #{rawNode.PrNumber} in stack.");

            var branch = rawNode.BranchName?.Trim() ?? string.Empty;
            var baseBranch = rawNode.BaseBranchName?.Trim() ?? string.Empty;
            if (string.IsNullOrWhiteSpace(branch))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} has an empty BranchName.");
            if (string.IsNullOrWhiteSpace(baseBranch))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} has an empty BaseBranchName.");
            if (string.Equals(branch, rootBase, StringComparison.Ordinal))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} branch '{branch}' cannot equal RootBaseBranch '{rootBase}' (cycle).");
            if (string.Equals(branch, baseBranch, StringComparison.Ordinal))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} branch '{branch}' cannot target itself (cycle).");
            if (!seenBranches.Add(branch))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate branch name '{branch}' in stack.");
            if (string.IsNullOrEmpty(rawNode.HeadSha.Value))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} has an empty HeadSha.");
            if (string.IsNullOrEmpty(rawNode.BaseSha.Value))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} has an empty BaseSha.");

            baseByBranch[branch] = baseBranch;
            normalizedNodes.Add(rawNode with { BranchName = branch, BaseBranchName = baseBranch });
        }

        // Explicit DAG cycle detection on branch -> baseBranch edges before checking linear chain linkage.
        var color = new Dictionary<string, int>(StringComparer.Ordinal); // 0 = unvisited, 1 = visiting, 2 = visited
        foreach (var branch in baseByBranch.Keys)
        {
            if (HasCycle(branch, baseByBranch, color))
            {
                return NoeResult<PrStackDescriptor>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Cycle detected in PR stack branch graph involving branch '{branch}'.");
            }
        }

        var ordered = new PrStackNode[normalizedNodes.Count];
        for (var i = 0; i < normalizedNodes.Count; i++)
        {
            var node = normalizedNodes[i];
            ordered[node.Position - 1] = node;
        }

        var seenUnmerged = false;

        for (var i = 0; i < ordered.Length; i++)
        {
            var node = ordered[i];
            if (node.Position != i + 1)
            {
                return NoeResult<PrStackDescriptor>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Stack positions must be contiguous 1..{ordered.Length}; found {node.Position} at index {i}.");
            }

            if (node.IsMerged)
            {
                if (!MergeConfirmation.IsCommit(node.MergeCommitSha))
                    return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Merged PR #{node.PrNumber} requires a nonzero merge commit SHA.");
                if (seenUnmerged)
                {
                    return NoeResult<PrStackDescriptor>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Invalid merge state: node {node.Position}/{ordered.Length} (PR #{node.PrNumber}) is marked merged while an earlier parent is still unmerged.");
                }
            }
            else
            {
                seenUnmerged = true;
            }

            if (i == 0)
            {
                if (!string.Equals(node.BaseBranchName, rootBase, StringComparison.Ordinal))
                {
                    return NoeResult<PrStackDescriptor>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Root stack node 1/{ordered.Length} (PR #{node.PrNumber}) must target RootBaseBranch '{rootBase}', not '{node.BaseBranchName}'.");
                }
            }
            else
            {
                var parent = ordered[i - 1];
                var matchesParent = string.Equals(node.BaseBranchName, parent.BranchName, StringComparison.Ordinal);
                var matchesRootAfterParentMerged = parent.IsMerged &&
                    string.Equals(node.BaseBranchName, rootBase, StringComparison.Ordinal);

                if (!matchesParent && !matchesRootAfterParentMerged)
                {
                    return NoeResult<PrStackDescriptor>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Broken parent-child linkage: node {node.Position}/{ordered.Length} (PR #{node.PrNumber}) has baseBranch '{node.BaseBranchName}', expected '{parent.BranchName}'{(parent.IsMerged ? $" or '{rootBase}'" : string.Empty)}.");
                }
            }
        }

        return NoeResult<PrStackDescriptor>.Success(stack with
        {
            RepositoryId = stack.RepositoryId.Trim(),
            RootBaseBranch = rootBase,
            Nodes = Array.AsReadOnly(ordered)
        });
    }

    public static IReadOnlyList<PrStackNode> OrderNodes(IReadOnlyList<PrStackNode> nodes)
    {
        if (nodes.Count <= 1)
            return nodes;

        var sorted = true;
        for (var i = 1; i < nodes.Count; i++)
        {
            if (nodes[i].Position < nodes[i - 1].Position)
            {
                sorted = false;
                break;
            }
        }

        if (sorted)
            return nodes;

        var copy = new PrStackNode[nodes.Count];
        for (var i = 0; i < nodes.Count; i++)
            copy[i] = nodes[i];
        Array.Sort(copy, static (a, b) => a.Position.CompareTo(b.Position));
        return copy;
    }

    public static int FindIndexByPrNumber(IReadOnlyList<PrStackNode> ordered, int prNumber)
    {
        for (var i = 0; i < ordered.Count; i++)
        {
            if (ordered[i].PrNumber == prNumber)
                return i;
        }

        return -1;
    }

    public static string? AncestorBlockReason(IReadOnlyList<PrStackNode> ordered, int index)
    {
        for (var i = 0; i < index; i++)
        {
            if (NodeBlocksDescendantsReason(ordered[i], ordered.Count) is { } reason)
                return reason;
        }

        return null;
    }

    public static string? NodeBlocksDescendantsReason(PrStackNode parent, int totalNodes)
    {
        if (!parent.IsMerged)
            return $"Parent stack node {parent.Position}/{totalNodes} (PR #{parent.PrNumber}) must merge first.";
        if (!MergeConfirmation.IsCommit(parent.MergeCommitSha))
            return $"Parent stack node {parent.Position}/{totalNodes} (PR #{parent.PrNumber}) has no confirmed merge commit.";
        return null;
    }

    private static bool HasCycle(
        string startBranch,
        Dictionary<string, string> baseByBranch,
        Dictionary<string, int> color)
    {
        if (color.TryGetValue(startBranch, out var state))
        {
            if (state == 1)
                return true;
            if (state == 2)
                return false;
        }

        var path = new List<string>();
        var current = startBranch;
        while (baseByBranch.TryGetValue(current, out var parent))
        {
            if (color.TryGetValue(current, out var curState))
            {
                if (curState == 1)
                    return true;
                if (curState == 2)
                    break;
            }

            color[current] = 1;
            path.Add(current);
            current = parent;
        }

        foreach (var visited in path)
            color[visited] = 2;

        return false;
    }
}
