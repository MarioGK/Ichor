using System.Text.RegularExpressions;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.State;

/// <summary>What an agent needs from the reader, in the order the lists show it.</summary>
public enum NoeAgentState
{
    NeedsYou,
    Failed,
    Working,
    Ready,
    Finished
}

/// <summary>One agent (a worker, specialist, side thread or fork) with its project and latest activity.</summary>
public sealed partial record NoeAgent(
    ThreadId ThreadId,
    ProjectId ProjectId,
    string ProjectSlug,
    string ProjectName,
    ThreadId? ParentThreadId,
    string? ParentTitle,
    string Title,
    ThreadKind Kind,
    NoeAgentState State,
    string? Activity,
    string? Goal,
    IReadOnlyList<string> Repos,
    DateTimeOffset StartedAt,
    DateTimeOffset UpdatedAt)
{
    public bool IsActive => State is NoeAgentState.Working or NoeAgentState.NeedsYou;

    public bool Matches(string? filter) => string.IsNullOrWhiteSpace(filter)
        || filter.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).All(term =>
            Title.Contains(term, StringComparison.OrdinalIgnoreCase)
            || ProjectName.Contains(term, StringComparison.OrdinalIgnoreCase)
            || (Activity?.Contains(term, StringComparison.OrdinalIgnoreCase) ?? false)
            || Repos.Any(r => r.Contains(term, StringComparison.OrdinalIgnoreCase)));

    /// <summary>A resumed thread is working again even while its task still carries the old result.</summary>
    internal static NoeAgentState StateOf(ThreadStatus thread, string? work, bool hasText) => thread switch
    {
        ThreadStatus.Working => NoeAgentState.Working,
        ThreadStatus.Waiting => NoeAgentState.NeedsYou,
        ThreadStatus.Failed => NoeAgentState.Failed,
        _ => work switch
        {
            nameof(WorkItemStatus.NeedsYou) => NoeAgentState.NeedsYou,
            nameof(WorkItemStatus.Failed) => NoeAgentState.Failed,
            nameof(WorkItemStatus.Running) => NoeAgentState.Working,
            nameof(WorkItemStatus.Queued) => NoeAgentState.Ready,
            _ => hasText || work is not null ? NoeAgentState.Finished : NoeAgentState.Ready
        }
    };

    internal static NoeAgent From(LiveProjectThreadTreeService.AgentRow row, ProjectBotSummary project, string? parentTitle)
    {
        var state = StateOf(row.Status, row.WorkStatus, row.LastText is not null);
        // The status line describes the running step; once the agent stops, its last words say more.
        var activity = state is NoeAgentState.Working or NoeAgentState.NeedsYou ? row.LiveStatusLine ?? row.LastText : row.LastText ?? row.LiveStatusLine;
        return new(row.ThreadId, row.ProjectId, project.Slug, project.Name, row.ParentThreadId, parentTitle, row.Title, row.Kind,
            state, Line(activity), row.Goal, row.Repos, row.CreatedAt, row.UpdatedAt);
    }

    internal static NoeAgent From(ProjectThreadTreeNode node, ProjectBotSummary project, string? parentTitle) =>
        new(node.ThreadId, project.ProjectId, project.Slug, project.Name, node.ParentThreadId, parentTitle, node.Title, node.Kind,
            StateOf(node.Status, null, node.MessageCount > 0 || node.LiveStatusLine is not null), Line(node.LiveStatusLine), null,
            node.TargetRepoAliases, node.UpdatedAt, node.UpdatedAt);

    /// <summary>First line of a Markdown reply as plain text.</summary>
    internal static string? Line(string? markdown)
    {
        if (string.IsNullOrWhiteSpace(markdown))
            return null;
        foreach (var raw in markdown.AsSpan().EnumerateLines())
        {
            var line = raw.Trim();
            if (line.IsEmpty || line.StartsWith("```"))
                continue;
            var text = MarkupRegex().Replace(line.TrimStart("#>-*+ ").ToString(), "$1").Trim();
            if (text.Length > 0)
                return text.Length <= 180 ? text : string.Concat(text.AsSpan(0, 179), "…");
        }

        return null;
    }

    [GeneratedRegex(@"!?\[([^\]]*)\]\([^)]*\)|[*_`~]{1,3}", RegexOptions.CultureInvariant, matchTimeoutMilliseconds: 250)]
    private static partial Regex MarkupRegex();
}

/// <summary>Icon, label and <c>data-state</c> token for each agent state, shared by every place that lists agents.</summary>
public static class NoeAgentLook
{
    public readonly record struct Look(string Token, string Icon, string Label);

    public static Look Of(NoeAgentState state) => state switch
    {
        NoeAgentState.NeedsYou => new("needs-you", "circle-alert", "Needs you"),
        NoeAgentState.Failed => new("failed", "circle-x", "Failed"),
        NoeAgentState.Working => new("running", "loader-circle", "Working"),
        NoeAgentState.Finished => new("done", "circle-check", "Finished"),
        _ => new("queued", "circle-dashed", "Ready")
    };

    public static string KindLabel(ThreadKind kind) => kind switch
    {
        ThreadKind.Side => "Side thread",
        ThreadKind.Fork => "Fork",
        ThreadKind.Specialist => "Specialist",
        _ => "Agent"
    };
}
