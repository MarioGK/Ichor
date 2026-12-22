using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using static Noe.Web.Projections.Live.LiveWorkboardStore;

namespace Noe.Web.Projections.Live;

/// <summary>The host owns the provider epoch and compaction policy. Call afterAdoption only once the
/// compacted context is active, then inject the returned fresh digest into the bot context.</summary>
public delegate Task WorkboardCompactionHook(ProjectId project, ThreadId bot, int messageCount,
    Func<ProjectBotDigest> afterAdoption, CancellationToken ct);

public sealed partial class WorkboardOrchestrationService(
    LiveWorkboardStore board, LiveProjectRepoStore repositories, IServiceProvider services) : INoeWorkboardService
{
    private readonly Dictionary<(ProjectId, ThreadId), (int Count, CancellationToken Token)> _compacting = new();

    public Task<WorkboardSnapshot?> GetWorkboardAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(board.Snapshot(viewer.WorkspaceId, projectId));
    }

    public Task<ProjectRepoSummary> AttachRepositoryAsync(ViewerContext viewer, ProjectId projectId,
        AttachProjectRepoRequest request, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(repositories.Attach(viewer, projectId, request));
    }

    public Task<bool> RemoveRepositoryAsync(ViewerContext viewer, ProjectId projectId, string repoId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(repositories.Remove(viewer, projectId, repoId));
    }

    [GeneratedRegex(@"^(?:[-*+•]|\d+[.)])\s+(?:\[ \]\s*)?")]
    private static partial Regex ListMarker();

    private static bool IsAliasLeadChar(char c) => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or '-';

    private static bool IsAliasTrailChar(char c) => char.IsAsciiLetterOrDigit(c) || c is '_' or '-';

    /// <summary>Non-allocating equivalent of <c>(?&lt;![a-z0-9._-])alias(?![a-z0-9_-]|\.[a-z0-9])</c>.</summary>
    private static bool MatchesRepoAlias(ReadOnlySpan<char> text, ReadOnlySpan<char> alias)
    {
        if (alias.IsEmpty || alias.Length > text.Length) return false;
        int pos = 0;
        while (pos <= text.Length - alias.Length)
        {
            int rel = text[pos..].IndexOf(alias, StringComparison.OrdinalIgnoreCase);
            if (rel < 0) return false;
            int idx = pos + rel;
            int end = idx + alias.Length;
            bool leadOk = idx == 0 || !IsAliasLeadChar(text[idx - 1]);
            bool trailOk = end == text.Length ||
                (!IsAliasTrailChar(text[end]) && !(text[end] == '.' && end + 1 < text.Length && char.IsAsciiLetterOrDigit(text[end + 1])));
            if (leadOk && trailOk) return true;
            pos = idx + 1;
        }
        return false;
    }

    // A bot plan always opens with its heading. A user's list only has one when the first line ends with a colon.
    private static IEnumerable<CreateWorkItemRequest> Parse(string prompt, List<ProjectRepoSummary> repos, bool titled = false)
    {
        prompt = prompt.Trim();
        var first = prompt.Split('\n', 2)[0].Trim();
        if (titled && first.Length < prompt.Length && !ListMarker().IsMatch(first))
            prompt = first.TrimStart('#', ' ').TrimEnd(':', ' ') + ":\n" + prompt[first.Length..];
        var steps = prompt.Split(['\r', '\n', ';'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
            .Select(line => ListMarker().Replace(line, "").Trim()).Where(line => line.Length > 0).ToList();
        if (steps.Count == 0) throw new LiveCommandException("empty_prompt");
        string? heading = null;
        if (steps.Count > 1 && steps[0].EndsWith(':') && steps[0].Length > 1)
        {
            heading = steps[0][..^1].Trim();
            steps.RemoveAt(0);
        }
        static string Short(string line) => line.Length <= 120 ? line : line[..119] + "…";
        string? mission = steps.Count > 1 ? LiveWorkspaceMutator.Id("mission") : null;
        string? name = mission is null ? null : Short(heading ?? steps[0]);
        int order = 0;
        foreach (var step in steps)
        {
            var goal = heading is null ? step : $"{heading}: {step}";
            var goalSpan = goal.AsSpan();
            List<string>? matchedAliases = null;
            for (int i = 0; i < repos.Count; i++)
            {
                if (MatchesRepoAlias(goalSpan, repos[i].Alias.AsSpan()))
                    (matchedAliases ??= []).Add(repos[i].Alias);
            }
            string[] aliases = matchedAliases is null ? [] : [.. matchedAliases];
            yield return new(Short(step), goal, aliases, MissionId: mission, MissionTitle: name,
                StepOrder: mission is null ? 0 : ++order);
        }
    }

    public async Task<IReadOnlyList<WorkItemSummary>> TriageBrainDumpAsync(ViewerContext viewer, ProjectId projectId,
        string promptText, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(promptText) || promptText.Length > 32000)
            throw new LiveCommandException("invalid_prompt");
        var changes = board.Create(viewer, projectId, repos => Parse(promptText, repos));
        await NotifyAsync(viewer.WorkspaceId, changes, ct);
        return changes.Select(c => c.Item).ToArray();
    }

    internal async Task<IReadOnlyList<WorkItemSummary>> EnsureChatMissionAsync(ViewerContext viewer, ProjectId project,
        ThreadId thread, string commandId, string prompt, CancellationToken ct, bool autoSpawn = false)
    {
        ct.ThrowIfCancellationRequested();
        var key = MissionKey(commandId);
        var changes = board.Create(viewer, project, repos => Parse(prompt, repos, titled: !autoSpawn)
            .Select((step, index) => step with
            {
                MissionId = key,
                MissionTitle = step.MissionTitle ?? step.Title,
                StepOrder = index + 1,
                AutoSpawn = autoSpawn
            }), expectedBot: thread, missionKey: key);
        await NotifyAsync(viewer.WorkspaceId, changes, ct);
        return changes.Select(change => change.Item).ToArray();
    }

    internal async Task<WorkItemSummary?> UpdateBotStepAsync(ViewerContext viewer, ProjectId project,
        string id, UpdateWorkItemRequest patch, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var changes = board.Update(viewer, id, patch, project);
        await NotifyAsync(viewer.WorkspaceId, changes, ct);
        return changes.FirstOrDefault()?.Item;
    }

    public async Task<WorkItemSummary> CreateWorkItemAsync(ViewerContext viewer, ProjectId projectId,
        CreateWorkItemRequest request, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var changes = board.Create(viewer, projectId, _ => [request]);
        await NotifyAsync(viewer.WorkspaceId, changes, ct);
        return changes.Single().Item;
    }

    public async Task<WorkItemSummary?> UpdateWorkItemAsync(ViewerContext viewer, string workItemId,
        UpdateWorkItemRequest request, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var changes = board.Update(viewer, workItemId, request);
        await NotifyAsync(viewer.WorkspaceId, changes, ct);
        return changes.FirstOrDefault()?.Item;
    }

    public async Task<WorkItemSummary?> SpawnWorkerForWorkItemAsync(ViewerContext viewer, string workItemId,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var change = board.Spawn(viewer, workItemId);
        if (change?.Block is not null) await NotifyAsync(viewer.WorkspaceId, [change], ct);
        return change?.Item;
    }

    public async Task<WorkItemSummary?> UpdateHeartbeatAsync(ViewerContext viewer, string workItemId,
        string statusLine, CancellationToken ct = default)
    {
        var item = await board.UpdateHeartbeatAsync(viewer, workItemId, statusLine, ct);
        if (item is not null) await NotifyAsync(viewer.WorkspaceId, [new(item)], ct);
        return item;
    }

    public async Task CompleteWorkerThreadAsync(WorkspaceId workspace, ProjectId project, ThreadId workerThreadId,
        bool failed, string? summary, CancellationToken ct = default)
    {
        var changes = await board.CompleteWorkerThreadAsync(workspace, project, workerThreadId, failed, summary, ct);
        await NotifyAsync(workspace, changes, ct);
    }

    internal async Task NotifyAsync(WorkspaceId workspace, List<Change> changes, CancellationToken ct)
    {
        services.GetService<LiveWorkSignal>()?.Pulse();
        // A step closed by hand can be the last one a batch of worker reports waits for.
        services.GetService<LiveWorkerResumeService>()?.Signal();
        var broker = services.GetService<INoeRealtimeBroker>();
        foreach (var (item, _) in changes)
        {
            // Publish Running before submission, which can synchronously record and publish a failure.
            try
            {
                if (broker is not null) await broker.PublishLocalAsync(new(0, "work_item.updated", workspace, item.ProjectId,
                    item.WorkerThreadId, JsonSerializer.Serialize(item, NoeJsonConventions.Options), item.UpdatedAt), ct);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested)
            {
                services.GetService<ILogger<WorkboardOrchestrationService>>()?.LogWarning(ex,
                    "Failed to publish work item {Id} revision {Revision}", item.WorkItemId, item.Revision);
            }
        }

        if (services.GetService<LiveDispatch>() is { } dispatch)
            await Parallel.ForEachAsync(changes.Where(change => change.Block is not null),
                new ParallelOptions { CancellationToken = ct },
                (change, token) => new ValueTask(dispatch.SubmitAsync(change.Item.WorkerThreadId!.Value.Value, change.Block!, token)));
    }

    public async Task<ProjectBotDigest?> BuildBotDigestAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default) =>
        await GetWorkboardAsync(viewer, projectId, ct) is { } snapshot ? Digest(snapshot) : null;

    internal Dictionary<string, ProjectBotDigest> SidebarDigests(ViewerContext viewer,
        IEnumerable<ProjectId> projects, CancellationToken ct) =>
        board.SidebarBoards(viewer.WorkspaceId, projects, ct).ToDictionary(
            b => b.ProjectId.Value, Digest, StringComparer.Ordinal);

    private static ProjectBotDigest Digest(WorkboardSnapshot snapshot)
    {
        var text = new StringBuilder("# Live Mission Checklist & Repo Map Digest\n");
        text.AppendLine("## Repositories");
        foreach (var repo in snapshot.Repositories)
            text.AppendLine($"- {repo.Alias}{(repo.IsPrimary ? " (primary)" : "")}: {LiveProjectRepoStore.FolderOf(repo)} [{repo.DefaultBranch}]");

        int active = 0, running = 0, needsYou = 0;
        foreach (var group in snapshot.Items.Where(i => i.Status != WorkItemStatus.Archived).GroupBy(i => i.MissionId))
        {
            var uncheckedSteps = group.Where(i => i.Status != WorkItemStatus.Done).OrderBy(i => i.StepOrder).ToArray();
            if (uncheckedSteps.Length == 0) continue;
            int total = group.Count();
            text.AppendLine(group.Key is null ? "## Up Next" :
                $"## {group.First().MissionTitle} ({total - uncheckedSteps.Length}/{total})");
            foreach (var item in uncheckedSteps)
            {
                active++;
                text.Append("- [ ] ");
                if (group.Key is not null) text.Append($"{item.StepOrder}. ");
                if (!item.Goal.Contains(item.Title, StringComparison.Ordinal)) text.Append(item.Title).Append(" — ");
                text.Append(item.Goal).Append($" ({item.WorkItemId})");
                if (item.TargetRepoAliases.Count > 0) text.Append($" [{string.Join(", ", item.TargetRepoAliases)}]");
                if (item.DependsOnWorkItemIds.Count > 0) text.Append($" after {string.Join(", ", item.DependsOnWorkItemIds)}");
                if (item.Status == WorkItemStatus.NeedsYou)
                {
                    needsYou++;
                    text.Append($" — Needs You: {item.ApprovalReason}");
                }
                else if (item.Status == WorkItemStatus.Running && item.WorkerThreadId is { } worker)
                {
                    running++;
                    text.Append($" — Worker {worker.Value}: {item.LiveStatusLine}");
                }
                else text.Append($" — {item.Status}");
                text.AppendLine();
            }
        }
        // Give the bot recent context without adding completed work back to the active checklist.
        foreach (var item in snapshot.Items.Where(i => i.Status == WorkItemStatus.Done && i.WorkerThreadId != null)
                     .OrderByDescending(i => i.UpdatedAt).Take(3))
            text.AppendLine($"- [x] {item.Title}");
        return new(snapshot.ProjectId, text.ToString(), snapshot.Repositories.Count, active, running, needsYou, snapshot.Revision);
    }

    public Task TriggerBackgroundCompactionIfNeededAsync(ProjectId projectId, ThreadId threadId, int messageCount,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (messageCount <= 0 || services.GetService<WorkboardCompactionHook>() is not { } hook)
            return Task.CompletedTask;

        // If a second turn crosses the threshold during a check, keep the highest pending
        // count. Only one check runs per bot, and no caller waits for the provider.
        var key = (projectId, threadId);
        lock (_compacting)
        {
            if (_compacting.TryGetValue(key, out var active))
            {
                if (messageCount > active.Count) _compacting[key] = (messageCount, ct);
                return Task.CompletedTask;
            }
            _compacting.Add(key, (messageCount, ct));
        }

        _ = Task.Run(async () =>
        {
            while (true)
            {
                try
                {
                    if (board.BotWorkspace(projectId, threadId) is { } ws)
                        await hook(projectId, threadId, messageCount, () => Digest(board.AfterCompaction(ws, projectId, threadId)), ct);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
                catch (Exception ex) when (ex is not OutOfMemoryException)
                {
                    services.GetService<ILogger<WorkboardOrchestrationService>>()?.LogWarning(ex,
                        "Background compaction failed for {Thread}", threadId);
                }

                lock (_compacting)
                {
                    var next = _compacting[key];
                    if (next.Count <= messageCount)
                    {
                        _compacting.Remove(key);
                        return;
                    }
                    (messageCount, ct) = next;
                }
            }
        }, CancellationToken.None);
        return Task.CompletedTask;
    }
}
