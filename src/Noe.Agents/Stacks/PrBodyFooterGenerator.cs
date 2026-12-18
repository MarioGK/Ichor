using System.Globalization;
using System.Text;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Generates and idempotently replaces deterministic cross-link Markdown footers for stacked PR chains
/// (<c>&lt;!-- noe:stack:{stackId} --&gt;</c>) and multi-repo task folders (<c>&lt;!-- noe:task:{taskId} --&gt;</c>).
/// </summary>
public static class PrBodyFooterGenerator
{
    public const string CurrentPrMarker = "← this PR";

    public static string GetStackStartMarker(string stackId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(stackId);
        return $"<!-- noe:stack:{stackId} -->";
    }

    public static string GetStackEndMarker(string stackId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(stackId);
        return $"<!-- /noe:stack:{stackId} -->";
    }

    public static string GetTaskStartMarker(string taskId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(taskId);
        return $"<!-- noe:task:{taskId} -->";
    }

    public static string GetTaskEndMarker(string taskId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(taskId);
        return $"<!-- /noe:task:{taskId} -->";
    }

    /// <summary>
    /// Generates a deterministic Markdown table footer for a stacked PR chain with status and <c>← this PR</c> marker.
    /// </summary>
    public static string GenerateStackFooter(
        PrStackDescriptor stack,
        int currentPrNumber,
        IReadOnlyDictionary<int, MergeStatus>? mergeStatusesByPr = null,
        string? stackIdOverride = null)
    {
        ArgumentNullException.ThrowIfNull(stack);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(currentPrNumber);

        var stackId = string.IsNullOrWhiteSpace(stackIdOverride) ? stack.WorkItemId.Value : stackIdOverride.Trim();
        var ordered = stack.Nodes.OrderBy(n => n.Position).ToArray();
        var total = ordered.Length;

        var sb = new StringBuilder();
        sb.Append(GetStackStartMarker(stackId)).Append('\n');
        sb.Append("### PR Stack (`").Append(stackId).Append("`)\n\n");
        sb.Append("| Stack | PR | Branch | Base | Status |\n");
        sb.Append("| --- | --- | --- | --- | --- |\n");

        foreach (var node in ordered)
        {
            var chip = string.Create(CultureInfo.InvariantCulture, $"{node.Position}/{total}");
            var prCell = node.PrNumber == currentPrNumber
                ? string.Create(CultureInfo.InvariantCulture, $"#{node.PrNumber} {CurrentPrMarker}")
                : string.Create(CultureInfo.InvariantCulture, $"#{node.PrNumber}");
            var status = FormatStackNodeStatus(node, mergeStatusesByPr);

            sb.Append("| `").Append(chip).Append("` | ")
                .Append(prCell).Append(" | `")
                .Append(EscapeCode(node.BranchName)).Append("` | `")
                .Append(EscapeCode(node.BaseBranchName)).Append("` | ")
                .Append(status).Append(" |\n");
        }

        sb.Append(GetStackEndMarker(stackId));
        return sb.ToString();
    }

    /// <summary>
    /// Idempotently inserts or replaces the <c>&lt;!-- noe:stack:{stackId} --&gt;</c> footer block in a PR body.
    /// </summary>
    public static string UpsertStackFooter(
        string? existingBody,
        PrStackDescriptor stack,
        int currentPrNumber,
        IReadOnlyDictionary<int, MergeStatus>? mergeStatusesByPr = null,
        string? stackIdOverride = null)
    {
        ArgumentNullException.ThrowIfNull(stack);
        var stackId = string.IsNullOrWhiteSpace(stackIdOverride) ? stack.WorkItemId.Value : stackIdOverride.Trim();
        var footer = GenerateStackFooter(stack, currentPrNumber, mergeStatusesByPr, stackId);
        return UpsertDelimitedBlock(existingBody, GetStackStartMarker(stackId), GetStackEndMarker(stackId), footer);
    }

    /// <summary>
    /// Generates a deterministic Markdown table footer cross-linking all repositories in a multi-repo task folder.
    /// </summary>
    public static string GenerateTaskFolderFooter(
        TaskFolderDescriptor folder,
        ProjectId? currentProjectId = null,
        string? taskIdOverride = null)
    {
        ArgumentNullException.ThrowIfNull(folder);
        var taskId = string.IsNullOrWhiteSpace(taskIdOverride) ? folder.WorkItemId.Value : taskIdOverride.Trim();
        var policyLabel = folder.MergePolicy == StackMergePolicy.AllOrNone ? "all-or-none" : "independent";
        var ordered = folder.Repositories
            .OrderBy(r => r.MergeOrder)
            .ThenBy(r => r.RelativePath, StringComparer.Ordinal)
            .ToArray();

        var sb = new StringBuilder();
        sb.Append(GetTaskStartMarker(taskId)).Append('\n');
        sb.Append("### Linked Multi-Repo Task (`").Append(taskId)
            .Append("` · Policy: `").Append(policyLabel).Append("`)\n\n");
        sb.Append("| Order | Repository | PR | Status |\n");
        sb.Append("| --- | --- | --- | --- |\n");

        foreach (var repo in ordered)
        {
            var isCurrent = currentProjectId is { } pid && pid == repo.ProjectId;
            var prText = repo.PrNumber is { } num
                ? string.Create(CultureInfo.InvariantCulture, $"#{num}")
                : "—";
            if (isCurrent)
                prText = $"{prText} {CurrentPrMarker}";

            var status = repo.IsMerged ? "Merged" : repo.VerificationState.ToString();
            sb.Append("| ").Append(repo.MergeOrder.ToString(CultureInfo.InvariantCulture))
                .Append(" | `").Append(EscapeCode(repo.RepositoryId))
                .Append("` | ").Append(prText)
                .Append(" | ").Append(status).Append(" |\n");
        }

        sb.Append(GetTaskEndMarker(taskId));
        return sb.ToString();
    }

    /// <summary>
    /// Idempotently inserts or replaces the <c>&lt;!-- noe:task:{taskId} --&gt;</c> footer block in a PR body.
    /// </summary>
    public static string UpsertTaskFolderFooter(
        string? existingBody,
        TaskFolderDescriptor folder,
        ProjectId? currentProjectId = null,
        string? taskIdOverride = null)
    {
        ArgumentNullException.ThrowIfNull(folder);
        var taskId = string.IsNullOrWhiteSpace(taskIdOverride) ? folder.WorkItemId.Value : taskIdOverride.Trim();
        var footer = GenerateTaskFolderFooter(folder, currentProjectId, taskId);
        return UpsertDelimitedBlock(existingBody, GetTaskStartMarker(taskId), GetTaskEndMarker(taskId), footer);
    }

    private static string UpsertDelimitedBlock(string? existingBody, string startMarker, string endMarker, string block)
    {
        if (string.IsNullOrWhiteSpace(existingBody))
            return block;

        var normalized = existingBody.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');
        var startIndex = normalized.IndexOf(startMarker, StringComparison.Ordinal);
        if (startIndex >= 0)
        {
            var endIndex = normalized.IndexOf(endMarker, startIndex + startMarker.Length, StringComparison.Ordinal);
            var afterBlockIndex = endIndex >= 0 ? endIndex + endMarker.Length : normalized.Length;

            var prefix = normalized[..startIndex];
            var suffix = normalized[afterBlockIndex..];
            return string.Concat(prefix, block, suffix);
        }

        var trimmedPrefix = normalized.TrimEnd('\n');
        return string.Concat(trimmedPrefix, "\n\n", block);
    }

    private static string FormatStackNodeStatus(
        PrStackNode node,
        IReadOnlyDictionary<int, MergeStatus>? mergeStatusesByPr)
    {
        if (node.IsMerged)
            return "Merged";

        if (mergeStatusesByPr is not null && mergeStatusesByPr.TryGetValue(node.PrNumber, out var mergeStatus))
        {
            return mergeStatus switch
            {
                MergeStatus.EnqueuedInMergeQueue => "EnqueuedInMergeQueue",
                MergeStatus.BaseMoved => $"{node.VerificationState} (BaseMoved)",
                MergeStatus.BlockedByProtectedPath => $"{node.VerificationState} (BlockedByProtectedPath)",
                MergeStatus.BlockedByChecks => $"{node.VerificationState} (BlockedByChecks)",
                MergeStatus.BlockedByPolicy => $"{node.VerificationState} (BlockedByPolicy)",
                MergeStatus.Conflict => $"{node.VerificationState} (Conflict)",
                MergeStatus.NeedsYou => $"{node.VerificationState} (NeedsYou)",
                _ => node.VerificationState.ToString()
            };
        }

        return node.VerificationState.ToString();
    }

    private static string EscapeCode(string value) =>
        value.Replace("`", "\\`", StringComparison.Ordinal).Replace("|", "\\|", StringComparison.Ordinal);
}
