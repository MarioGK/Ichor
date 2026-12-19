using System.Globalization;
using Noe.Contracts.Ui;

namespace Noe.Web.Blazor.State;

/// <summary>A numbered Mission: work items sharing a <see cref="WorkItemSummary.MissionId"/>, ordered by step.</summary>
public sealed record NoeMission(
    string MissionId,
    string Title,
    IReadOnlyList<WorkItemSummary> Steps,
    int DoneCount,
    int RunningCount,
    int NeedsYouCount,
    int FailedCount)
{
    public int Total => Steps.Count;

    public int ProgressPercent => Total == 0 ? 0 : (int)Math.Round(DoneCount * 100d / Total);
}

/// <summary>
/// The Live Mission Checklist view model (numbered steps, no columns): Missions with numbered steps, a flat Up Next list and the
/// collapsed Completed list. Archived items are never shown.
/// </summary>
public sealed record NoeChecklistView(
    IReadOnlyList<NoeMission> Missions,
    IReadOnlyList<WorkItemSummary> UpNext,
    IReadOnlyList<WorkItemSummary> Completed,
    int DoneCount,
    int TotalCount,
    int ActiveWorkers,
    int NeedsYouCount)
{
    public static readonly NoeChecklistView Empty = new([], [], [], 0, 0, 0, 0);

    public int ProgressPercent => TotalCount == 0 ? 0 : (int)Math.Round(DoneCount * 100d / TotalCount);

    /// <summary><c>3/7 done · 2 workers active · 1 needs you</c></summary>
    public string Summary
    {
        get
        {
            var text = string.Create(CultureInfo.InvariantCulture,
                $"{DoneCount}/{TotalCount} done · {ActiveWorkers} {(ActiveWorkers == 1 ? "worker" : "workers")} active");
            return NeedsYouCount > 0
                ? string.Create(CultureInfo.InvariantCulture, $"{text} · {NeedsYouCount} needs you")
                : text;
        }
    }
}

public static class NoeMissionChecklist
{
    public static NoeChecklistView Build(WorkboardSnapshot? snapshot) =>
        snapshot is null ? NoeChecklistView.Empty : Build(snapshot.Items);

    public static NoeChecklistView Build(IReadOnlyList<WorkItemSummary> items)
    {
        ArgumentNullException.ThrowIfNull(items);
        var visible = items.Where(static i => i.Status != WorkItemStatus.Archived).ToArray();

        var missions = visible
            .Where(static i => !string.IsNullOrWhiteSpace(i.MissionId))
            .GroupBy(static i => i.MissionId!, StringComparer.Ordinal)
            .Select(static g =>
            {
                var steps = g.OrderBy(static s => s.StepOrder).ThenBy(static s => s.CreatedAt).ToArray();
                var title = steps.Select(static s => s.MissionTitle).FirstOrDefault(static t => !string.IsNullOrWhiteSpace(t))
                    ?? steps[0].Title;
                return new NoeMission(
                    g.Key,
                    title,
                    steps,
                    steps.Count(static s => s.Status == WorkItemStatus.Done),
                    steps.Count(static s => s.Status == WorkItemStatus.Running),
                    steps.Count(static s => s.Status == WorkItemStatus.NeedsYou),
                    steps.Count(static s => s.Status == WorkItemStatus.Failed));
            })
            // Missions needing the user first, then running ones, then the rest by most recent activity.
            .OrderByDescending(static m => m.NeedsYouCount > 0)
            .ThenByDescending(static m => m.RunningCount > 0)
            .ThenBy(static m => m.DoneCount == m.Total)
            .ThenByDescending(static m => m.Steps.Max(static s => s.UpdatedAt))
            .ToArray();

        var standalone = visible.Where(static i => string.IsNullOrWhiteSpace(i.MissionId)).ToArray();
        var upNext = standalone
            .Where(static i => i.Status != WorkItemStatus.Done)
            .OrderBy(static i => StatusRank(i.Status))
            .ThenBy(static i => i.CreatedAt)
            .ToArray();
        var completed = visible
            .Where(static i => i.Status == WorkItemStatus.Done)
            .OrderByDescending(static i => i.UpdatedAt)
            .ToArray();

        return new NoeChecklistView(
            missions,
            upNext,
            completed,
            completed.Length,
            visible.Length,
            visible.Count(static i => i.Status == WorkItemStatus.Running),
            visible.Count(static i => i.Status == WorkItemStatus.NeedsYou));
    }

    /// <summary>Plain-text checkbox marker: <c>✓</c> done, <c>▶</c> running, <c>!</c> needs you / failed, blank otherwise.</summary>
    public static string Marker(WorkItemStatus status) => status switch
    {
        WorkItemStatus.Done => "✓",
        WorkItemStatus.Running => "▶",
        WorkItemStatus.NeedsYou or WorkItemStatus.Failed => "!",
        _ => " "
    };

    public static string StateToken(WorkItemStatus status) => status switch
    {
        WorkItemStatus.Done => "done",
        WorkItemStatus.Running => "running",
        WorkItemStatus.NeedsYou => "needs-you",
        WorkItemStatus.Failed => "failed",
        WorkItemStatus.Queued => "queued",
        WorkItemStatus.Archived => "archived",
        _ => "todo"
    };

    public static string StatusLabel(WorkItemStatus status) => status switch
    {
        WorkItemStatus.Done => "Done",
        WorkItemStatus.Running => "Running",
        WorkItemStatus.NeedsYou => "Needs you",
        WorkItemStatus.Failed => "Failed",
        WorkItemStatus.Queued => "Queued",
        WorkItemStatus.Archived => "Archived",
        _ => "To do"
    };

    private static int StatusRank(WorkItemStatus status) => status switch
    {
        WorkItemStatus.NeedsYou => 0,
        WorkItemStatus.Failed => 1,
        WorkItemStatus.Running => 2,
        WorkItemStatus.Queued => 3,
        _ => 4
    };
}
