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

    /// <summary>What is left, by state: <c>3 running · 2 waiting · 1 to do</c>.</summary>
    public string Remaining
    {
        get
        {
            if (DoneCount == Total) return "All steps done";
            var waiting = Steps.Count(step => NoeMissionChecklist.WaitingFor(step, Steps) is not null);
            var parts = new (int Count, string Label)[]
            {
                (NeedsYouCount, "needs you"), (FailedCount, "failed"), (RunningCount, "running"), (waiting, "waiting"),
                (Total - DoneCount - NeedsYouCount - FailedCount - RunningCount - waiting, "to do")
            };
            return string.Join(" · ", parts.Where(static p => p.Count > 0)
                .Select(static p => string.Create(CultureInfo.InvariantCulture, $"{p.Count} {p.Label}")));
        }
    }
}

/// <summary>
/// The Live Mission Checklist view model (numbered steps, no columns): Missions with numbered steps, standalone work that is
/// running now, a flat Up Next list and the collapsed Completed list. Archived items are never shown.
/// </summary>
public sealed record NoeChecklistView(
    IReadOnlyList<NoeMission> Missions,
    IReadOnlyList<WorkItemSummary> WorkingNow,
    IReadOnlyList<WorkItemSummary> UpNext,
    IReadOnlyList<WorkItemSummary> Completed,
    int DoneCount,
    int TotalCount,
    int ActiveWorkers,
    int NeedsYouCount)
{
    public static readonly NoeChecklistView Empty = new([], [], [], [], 0, 0, 0, 0);

    /// <summary>
    /// Mission steps nobody works on: not done, not waiting for the user, while no step of any mission runs.
    /// With an idle bot this means the work stopped.
    /// </summary>
    public int StoppedSteps => WorkingNow.Count > 0 || Missions.Any(static m => m.Steps.Any(static s =>
            s.Status == WorkItemStatus.Running || s is { Status: WorkItemStatus.Queued, WorkerThreadId: not null })) ? 0
        : Missions.Where(static m => m.NeedsYouCount == 0).Sum(static m => m.Total - m.DoneCount);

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
            .Where(static i => i.Status is not (WorkItemStatus.Done or WorkItemStatus.Running))
            .OrderBy(static i => StatusRank(i.Status))
            .ThenBy(static i => i.CreatedAt)
            .ToArray();
        var completed = visible
            .Where(static i => i.Status == WorkItemStatus.Done)
            .OrderByDescending(static i => i.UpdatedAt)
            .ToArray();

        return new NoeChecklistView(
            missions,
            standalone.Where(static i => i.Status == WorkItemStatus.Running).OrderBy(static i => i.CreatedAt).ToArray(),
            upNext,
            completed,
            completed.Length,
            visible.Length,
            // A step the bot runs itself is in progress, but it is not a worker.
            visible.Count(static i => i is { Status: WorkItemStatus.Running, WorkerThreadId: not null }),
            visible.Count(static i => i.Status == WorkItemStatus.NeedsYou));
    }

    /// <summary>
    /// Why a step cannot start yet, or null when nothing holds it back: <c>Starts after steps 1 and 3</c>, or the failed step in its way.
    /// </summary>
    public static string? WaitingFor(WorkItemSummary item, IReadOnlyList<WorkItemSummary> steps)
    {
        if (item.Status is not (WorkItemStatus.Queued or WorkItemStatus.Inbox) || item.DependsOnWorkItemIds.Count == 0)
            return null;
        List<int> open = [];
        int? failed = null;
        var known = 0;
        for (var i = 0; i < steps.Count; i++)
        {
            if (!item.DependsOnWorkItemIds.Contains(steps[i].WorkItemId)) continue;
            known++;
            if (steps[i].Status == WorkItemStatus.Done) continue;
            open.Add(i + 1);
            if (steps[i].Status == WorkItemStatus.Failed) failed ??= i + 1;
        }
        if (failed is { } blocker)
            return string.Create(CultureInfo.InvariantCulture, $"Blocked by step {blocker}, which failed");
        // The prerequisite is on another mission or in the flat list, so it has no step number here.
        if (open.Count == 0) return known < item.DependsOnWorkItemIds.Count && item.Status == WorkItemStatus.Queued ? "Starts after other work" : null;
        return open.Count == 1
            ? string.Create(CultureInfo.InvariantCulture, $"Starts after step {open[0]}")
            : $"Starts after steps {string.Join(", ", open.SkipLast(1))} and {open[^1]}";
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
        WorkItemStatus.Queued => 2,
        _ => 3
    };
}
