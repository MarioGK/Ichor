using System.Globalization;
using Noe.Contracts.Ui;
using Noe.Host.Cli.Core;
using Noe.Web.Projections.Live;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli;

public static partial class TeamsAndWorkboardCommands
{
    // -----------------------------------------------------------------------
    // 2. mission: list <project-slug> | add <project-slug> "<goal>"
    // -----------------------------------------------------------------------

    public static Command BuildMissionCommand(NoeCliContext? context = null, CancellationToken ct = default)
    {
        var group = Group("mission", "Inspect and manage the Live Mission Checklist for a project.");
        group.Add(BuildMissionListSubcommand(context, ct));
        group.Add(BuildMissionAddSubcommand(context, ct));
        return group;
    }

    private static Command BuildMissionListSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? teamFilter = null;
        string? statusFilter = null;
        var includeArchived = false;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("list", "List live missions, checklist items, and attached repositories for a project.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("team|workspace=", "Team id or name (disambiguates duplicate project slugs).", v => teamFilter = v);
        cmd.Add("status=", "Filter items by status (Inbox|Queued|Running|NeedsYou|Done|Failed|Archived).", v => statusFilter = v);
        cmd.Add("include-archived", "Include archived work items.", v => includeArchived = v is not null);
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                if (string.IsNullOrWhiteSpace(projectSlug))
                    return WriteError(stderr, "mission.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);

                WorkItemStatus? parsedStatus = null;
                if (!string.IsNullOrWhiteSpace(statusFilter))
                {
                    if (!Enum.TryParse<WorkItemStatus>(statusFilter.Trim(), ignoreCase: true, out var parsed) || !Enum.IsDefined(parsed))
                    {
                        return WriteError(
                            stderr,
                            "mission.invalid_status",
                            $"Invalid --status '{statusFilter}'. Expected Inbox, Queued, Running, NeedsYou, Done, Failed, or Archived.",
                            NoeCliExitCodes.UsageOrValidation,
                            json);
                    }

                    parsedStatus = parsed;
                }

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, EmptyServices);
                var snapshot = await workboard.GetWorkboardAsync(project.Viewer, project.ProjectId, ct).ConfigureAwait(false);
                if (snapshot is null)
                    return WriteError(stderr, "project.not_found", $"Project '{projectSlug.Trim()}' not found.", NoeCliExitCodes.Error, json);

                var filteredItems = snapshot.Items
                    .Where(item => parsedStatus.HasValue
                        ? item.Status == parsedStatus.Value
                        : includeArchived || item.Status != WorkItemStatus.Archived)
                    .Select(ToWorkItemCliOutput)
                    .ToArray();

                var dto = new MissionWorkboardCliOutput(
                    snapshot.ProjectId.Value,
                    snapshot.ProjectSlug,
                    snapshot.BotThreadId.Value,
                    snapshot.Revision,
                    snapshot.Repositories.Select(ToProjectRepoCliOutput).ToArray(),
                    filteredItems);

                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.MissionWorkboardCliOutput);

                stdout.WriteLine($"Project: {dto.ProjectSlug} ({dto.ProjectId}) · bot={dto.BotThreadId} · rev={dto.Revision}");
                if (dto.Repositories.Count > 0)
                {
                    stdout.WriteLine($"Repositories ({dto.Repositories.Count}):");
                    foreach (var repo in dto.Repositories)
                    {
                        var primaryTag = repo.IsPrimary ? " (primary)" : string.Empty;
                        stdout.WriteLine($"  {repo.Alias}{primaryTag}\t{repo.RemoteUrl ?? repo.LocalPath}\tbranch={repo.DefaultBranch}\tid={repo.RepoId}");
                    }
                }

                if (dto.Items.Count == 0)
                {
                    stdout.WriteLine($"No mission items for project '{dto.ProjectSlug}'.");
                    return NoeCliExitCodes.Success;
                }

                foreach (var group in dto.Items.GroupBy(i => i.MissionId))
                {
                    var groupItems = group.OrderBy(i => i.StepOrder).ThenBy(i => i.CreatedAtUtc).ToArray();
                    if (group.Key is null)
                    {
                        stdout.WriteLine("Up Next:");
                    }
                    else
                    {
                        var doneCount = groupItems.Count(i => i.Status == nameof(WorkItemStatus.Done));
                        stdout.WriteLine($"Mission: {groupItems[0].MissionTitle ?? group.Key} ({doneCount}/{groupItems.Length}) [{group.Key}]");
                    }

                    foreach (var item in groupItems)
                    {
                        var box = item.Status == nameof(WorkItemStatus.Done) ? "[x]" : "[ ]";
                        var stepPrefix = item.MissionId is not null ? $"{item.StepOrder}. " : string.Empty;
                        var reposText = item.TargetRepoAliases.Count > 0 ? $" repos=[{string.Join(",", item.TargetRepoAliases)}]" : string.Empty;
                        var detail = !string.IsNullOrWhiteSpace(item.ApprovalReason) && item.Status == nameof(WorkItemStatus.NeedsYou)
                            ? $" — Needs You: {item.ApprovalReason}"
                            : !string.IsNullOrWhiteSpace(item.LiveStatusLine)
                                ? $" — {item.LiveStatusLine}"
                                : string.Empty;
                        stdout.WriteLine($"  {box} {stepPrefix}{item.Title} ({item.WorkItemId}) status={item.Status}{reposText}{detail}");
                    }
                }

                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                projectSlug = null;
                teamFilter = null;
                statusFilter = null;
                includeArchived = false;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildMissionAddSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? goal = null;
        string? title = null;
        string? missionTitle = null;
        string? missionId = null;
        string? stepRaw = null;
        var repoAliases = new List<string>();
        var dependsOn = new List<string>();
        var noAutoSpawn = false;
        var requiresApproval = false;
        string? approvalReason = null;
        var triage = false;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;

        var cmd = Leaf("add", "Add a mission goal or checklist item to a project's Live Mission Checklist.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("<goal>", "Mission or work-item goal.", v => goal = v);
        cmd.Add("title=", "Optional short title (defaults to summary of <goal>).", v => title = v);
        cmd.Add("mission=", "Optional mission title to group numbered steps.", v => missionTitle = v);
        cmd.Add("mission-id=", "Optional existing mission id to append a step to.", v => missionId = v);
        cmd.Add("step=", "Optional mission step order (>= 0).", v => stepRaw = v);
        cmd.Add("repo=", "Target repository alias on this project (repeatable or comma-separated).", v => AddCsvValues(repoAliases, v));
        cmd.Add("depends-on=", "Prerequisite work item id (repeatable or comma-separated).", v => AddCsvValues(dependsOn, v));
        cmd.Add("no-auto-spawn", "Keep item in Inbox instead of auto-spawning a worker.", v => noAutoSpawn = v is not null);
        cmd.Add("requires-approval", "Require explicit Needs You approval before spawning.", v => requiresApproval = v is not null);
        cmd.Add("approval-reason=", "Reason shown in the Needs You approval gate.", v => approvalReason = v);
        cmd.Add("triage", "Parse multi-line or semicolon-separated goals into a multi-step Mission.", v => triage = v is not null);
        cmd.Add("team|workspace=", "Team id or name (disambiguates duplicate project slugs).", v => teamFilter = v);
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                if (string.IsNullOrWhiteSpace(projectSlug))
                    return WriteError(stderr, "mission.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);
                if (string.IsNullOrWhiteSpace(goal))
                    return WriteError(stderr, "mission.goal_required", "Argument <goal> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var stepOrder = 0;
                if (stepRaw is not null)
                {
                    if (!int.TryParse(stepRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out stepOrder) || stepOrder < 0)
                    {
                        return WriteError(stderr, "mission.invalid_step", $"Invalid --step value '{stepRaw}'. Must be a non-negative integer.", NoeCliExitCodes.UsageOrValidation, json);
                    }
                }

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, EmptyServices);

                if (triage)
                {
                    var triaged = await workboard.TriageBrainDumpAsync(project.Viewer, project.ProjectId, goal, ct).ConfigureAwait(false);
                    var items = triaged.Select(ToWorkItemCliOutput).ToArray();
                    if (json)
                        return WriteJson(stdout, items, TeamsAndWorkboardCliJsonContext.Default.IReadOnlyListWorkItemCliOutput);

                    stdout.WriteLine($"Added {items.Length} mission item(s) to project '{project.Slug}':");
                    foreach (var item in items)
                        stdout.WriteLine($"  {item.WorkItemId}\t{item.Title}\tstatus={item.Status}");
                    return NoeCliExitCodes.Success;
                }

                var trimmedGoal = goal.Trim();
                var effectiveTitle = string.IsNullOrWhiteSpace(title)
                    ? DeriveShortTitle(trimmedGoal)
                    : title.Trim();

                string? effectiveMissionId = string.IsNullOrWhiteSpace(missionId) ? null : missionId.Trim();
                string? effectiveMissionTitle = string.IsNullOrWhiteSpace(missionTitle) ? null : missionTitle.Trim();
                if (effectiveMissionId is null && effectiveMissionTitle is not null)
                    effectiveMissionId = "mission-" + Guid.CreateVersion7().ToString("N");
                if (effectiveMissionId is not null && stepRaw is null)
                    stepOrder = 1;

                var request = new CreateWorkItemRequest(
                    Title: effectiveTitle,
                    Goal: trimmedGoal,
                    TargetRepoAliases: repoAliases.Count > 0 ? repoAliases.ToArray() : null,
                    DependsOnWorkItemIds: dependsOn.Count > 0 ? dependsOn.ToArray() : null,
                    AutoSpawn: !noAutoSpawn,
                    RequiresApproval: requiresApproval,
                    ApprovalReason: approvalReason?.Trim(),
                    MissionId: effectiveMissionId,
                    MissionTitle: effectiveMissionTitle,
                    StepOrder: stepOrder);

                var created = await workboard.CreateWorkItemAsync(project.Viewer, project.ProjectId, request, ct).ConfigureAwait(false);
                var dto = ToWorkItemCliOutput(created);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.WorkItemCliOutput);

                stdout.WriteLine($"Added mission item '{dto.WorkItemId}' to project '{project.Slug}' (status={dto.Status}): {dto.Title}");
                if (!string.IsNullOrWhiteSpace(dto.ApprovalReason))
                    stdout.WriteLine($"  Needs You: {dto.ApprovalReason}");
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                projectSlug = null;
                goal = null;
                title = null;
                missionTitle = null;
                missionId = null;
                stepRaw = null;
                repoAliases.Clear();
                dependsOn.Clear();
                noAutoSpawn = false;
                requiresApproval = false;
                approvalReason = null;
                triage = false;
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static void AddCsvValues(List<string> target, string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return;

        foreach (var part in raw.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
        {
            if (!target.Contains(part, StringComparer.Ordinal))
                target.Add(part);
        }
    }

    private static string DeriveShortTitle(string goal)
    {
        var firstLine = goal.Split(['\r', '\n'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
            .FirstOrDefault() ?? goal;
        return firstLine.Length <= 120 ? firstLine : firstLine[..119] + "…";
    }

    private static WorkItemCliOutput ToWorkItemCliOutput(WorkItemSummary item) =>
        new(
            item.WorkItemId,
            item.ProjectId.Value,
            item.Title,
            item.Goal,
            item.Status.ToString(),
            item.TargetRepoAliases,
            item.DependsOnWorkItemIds,
            item.WorkerThreadId?.Value,
            item.TaskFolderId,
            item.RequiresApproval,
            item.ApprovalReason,
            item.ProofSummary,
            item.MissionId,
            item.MissionTitle,
            item.StepOrder,
            item.LiveStatusLine,
            item.LastHeartbeatAt,
            item.Revision,
            item.CreatedAt,
            item.UpdatedAt);
}
