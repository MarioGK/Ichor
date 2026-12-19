using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Contracts.Ui;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using Noe.Web.Voice;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli;

/// <summary>
/// Registers the Noe CLI command groups for Teams &amp; Models (<c>team</c>), Multi-Repo Projects (<c>repo</c>),
/// Live Mission Checklist (<c>mission</c>), Bot Soul (<c>soul</c>), Bot Routines (<c>routine</c>), and HomeLab
/// STT Proxy health checks (<c>voice</c>).
/// </summary>
public static class TeamsAndWorkboardCommands
{
    /// <summary>
    /// Attaches all teams, workboard, multi-repo, soul, routine, and voice commands to <paramref name="app"/>.
    /// </summary>
    public static CommandApp AddTo(
        CommandApp app,
        NoeCliContext? context = null,
        Func<HttpClient>? httpClientFactory = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(app);
        RegisterAll(app, context, httpClientFactory, cancellationToken);
        return app;
    }

    /// <summary>
    /// Registers all command groups onto any <see cref="Command"/> root (matching <c>DomainCliCommandGroup.RegisterAll</c>).
    /// </summary>
    public static void RegisterAll(
        Command root,
        NoeCliContext? context = null,
        Func<HttpClient>? httpClientFactory = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(root);

        root.Add(BuildTeamCommand(context, cancellationToken));
        root.Add(BuildMissionCommand(context, cancellationToken));
        root.Add(BuildRepoCommand(context, cancellationToken));
        root.Add(BuildSoulCommand(context, cancellationToken));
        root.Add(BuildRoutineCommand(context, cancellationToken));
        root.Add(BuildVoiceCommand(context, httpClientFactory, cancellationToken));
    }

    // -----------------------------------------------------------------------
    // 1. team: list | create <name> | models
    // -----------------------------------------------------------------------

    public static Command BuildTeamCommand(NoeCliContext? context = null, CancellationToken ct = default)
    {
        var group = Group("team", "Manage Noe teams, workspaces, and per-team model catalogs.");
        group.Add(BuildTeamListSubcommand(context, ct));
        group.Add(BuildTeamCreateSubcommand(context, ct));
        group.Add(BuildTeamModelsSubcommand(context, ct));
        return group;
    }

    private static Command BuildTeamListSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("list", "List accessible teams.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                var paths = ResolvePaths(effectiveContext, dataDir);
                var identityPath = Path.Combine(paths.Root, "identity.json");
                if (!File.Exists(identityPath))
                {
                    IReadOnlyList<TeamCliSummary> empty = [];
                    if (json)
                        return WriteJson(stdout, empty, TeamsAndWorkboardCliJsonContext.Default.IReadOnlyListTeamCliSummary);

                    stdout.WriteLine("No teams found. Run 'noe auth create-owner' first.");
                    return NoeCliExitCodes.Success;
                }

                var identity = new SharedJsonIdentityStore(identityPath);
                var viewerResult = await ResolveDefaultViewerAsync(identity, teamFilter: null, ct).ConfigureAwait(false);
                if (!viewerResult.IsSuccess)
                    return WriteError(stderr, viewerResult.ErrorCode!, viewerResult.ErrorMessage!, viewerResult.ExitCode, json);

                IReadOnlyList<TeamCliSummary> items;
                if (File.Exists(paths.MainDatabase))
                {
                    var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                    var service = CreateTeamService(store, identity, effectiveContext.TimeProvider);
                    var teams = await service.ListMyTeamsAsync(viewerResult.Value!, ct).ConfigureAwait(false);
                    items = teams.Select(ToTeamCliSummary).ToArray();
                }
                else
                {
                    items = await ReadTeamsFromIdentityOnlyAsync(identity, viewerResult.Value!, ct).ConfigureAwait(false);
                }

                if (json)
                    return WriteJson(stdout, items, TeamsAndWorkboardCliJsonContext.Default.IReadOnlyListTeamCliSummary);

                if (items.Count == 0)
                {
                    stdout.WriteLine("No teams found.");
                    return NoeCliExitCodes.Success;
                }

                foreach (var team in items)
                {
                    var defaultModel = FormatDefaultModel(team.DefaultProviderKey, team.DefaultModelId);
                    stdout.WriteLine(
                        $"{team.TeamId}\t{team.Name}\trole={team.Role}\tmembers={team.MemberCount}\tprojects={team.ProjectCount}\tsubs={team.SubscriptionCount}\tdefault={defaultModel}");
                }

                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildTeamCreateSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? name = null;
        string? defaultProvider = null;
        string? defaultModel = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("create", "Create a new team.");
        cmd.Add("<name>", "Team display name.", v => name = v);
        cmd.Add("default-provider=", "Optional default provider key.", v => defaultProvider = v);
        cmd.Add("default-model=", "Optional default model id.", v => defaultModel = v);
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                if (string.IsNullOrWhiteSpace(name))
                    return WriteError(stderr, "team.name_required", "Argument <name> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var identityPath = Path.Combine(paths.Root, "identity.json");
                if (!File.Exists(identityPath))
                    return WriteError(stderr, "team.no_owner", "Run 'noe auth create-owner' first.", NoeCliExitCodes.UsageOrValidation, json);

                var identity = new SharedJsonIdentityStore(identityPath);
                var viewerResult = await ResolveDefaultViewerAsync(identity, teamFilter: null, ct).ConfigureAwait(false);
                if (!viewerResult.IsSuccess)
                    return WriteError(stderr, viewerResult.ErrorCode!, viewerResult.ErrorMessage!, viewerResult.ExitCode, json);

                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var service = CreateTeamService(store, identity, effectiveContext.TimeProvider);
                var created = await service.CreateTeamAsync(
                    viewerResult.Value!,
                    new CreateTeamRequest(name.Trim(), defaultProvider?.Trim(), defaultModel?.Trim()),
                    ct).ConfigureAwait(false);

                var dto = ToTeamCliSummary(created);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.TeamCliSummary);

                stdout.WriteLine($"Created team '{dto.Name}' ({dto.TeamId}).");
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                name = null;
                defaultProvider = null;
                defaultModel = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildTeamModelsSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("models", "Show configured providers, subscriptions, and enabled models for a team.");
        cmd.Add("team|workspace=", "Team id or name (defaults to the first team).", v => teamFilter = v);
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                var paths = ResolvePaths(effectiveContext, dataDir);
                var identityPath = Path.Combine(paths.Root, "identity.json");
                if (!File.Exists(identityPath))
                    return WriteError(stderr, "team.no_owner", "Run 'noe auth create-owner' first.", NoeCliExitCodes.UsageOrValidation, json);

                var identity = new SharedJsonIdentityStore(identityPath);
                var viewerResult = await ResolveDefaultViewerAsync(identity, teamFilter, ct).ConfigureAwait(false);
                if (!viewerResult.IsSuccess)
                    return WriteError(stderr, viewerResult.ErrorCode!, viewerResult.ErrorMessage!, viewerResult.ExitCode, json);

                TeamModelCatalogCliOutput dto;
                if (File.Exists(paths.MainDatabase))
                {
                    var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                    var service = CreateTeamService(store, identity, effectiveContext.TimeProvider);
                    var catalog = await service.GetTeamCatalogAsync(viewerResult.Value!, ct).ConfigureAwait(false);
                    dto = ToTeamCatalogCliOutput(catalog);
                }
                else
                {
                    var ws = await identity.ExecuteAsync(tx => tx.FindWorkspace(viewerResult.Value!.WorkspaceId), ct).ConfigureAwait(false);
                    dto = new TeamModelCatalogCliOutput(
                        viewerResult.Value!.WorkspaceId.Value,
                        ws?.Name ?? viewerResult.Value!.WorkspaceId.Value,
                        DefaultProviderKey: null,
                        DefaultModelId: null,
                        DefaultCodingModelId: null,
                        DefaultCompactionModelId: null,
                        Revision: 0,
                        Subscriptions: [],
                        EnabledModels: []);
                }

                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.TeamModelCatalogCliOutput);

                stdout.WriteLine($"Team: {dto.TeamName} ({dto.TeamId}) · revision={dto.Revision}");
                stdout.WriteLine($"Default model:    {FormatDefaultModel(dto.DefaultProviderKey, dto.DefaultModelId)}");
                if (!string.IsNullOrWhiteSpace(dto.DefaultCodingModelId))
                    stdout.WriteLine($"Coding default:   {dto.DefaultCodingModelId}");
                if (!string.IsNullOrWhiteSpace(dto.DefaultCompactionModelId))
                    stdout.WriteLine($"Compaction model: {dto.DefaultCompactionModelId}");

                if (dto.Subscriptions.Count == 0)
                {
                    stdout.WriteLine("No team model subscriptions configured.");
                    return NoeCliExitCodes.Success;
                }

                stdout.WriteLine($"Subscriptions ({dto.Subscriptions.Count}):");
                foreach (var sub in dto.Subscriptions)
                {
                    var state = sub.Enabled ? "enabled" : "disabled";
                    var cred = sub.HasCredential ? $"credential={sub.MaskedHint ?? "configured"}" : "credential=none";
                    stdout.WriteLine(
                        $"  {sub.ProviderKey}\t{sub.DisplayName}\ttype={sub.ProviderType}\tkind={sub.Kind}\tstate={state}\t{cred}\tmodels={sub.Models.Count}");
                }

                if (dto.EnabledModels.Count > 0)
                {
                    stdout.WriteLine($"Enabled models ({dto.EnabledModels.Count}):");
                    foreach (var model in dto.EnabledModels)
                    {
                        var flags = BuildModelFlags(model);
                        stdout.WriteLine($"  {model.ProviderKey}/{model.ModelId}{flags}");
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
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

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
                using var emptyServices = new ServiceCollection().BuildServiceProvider();
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, emptyServices);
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
                        stdout.WriteLine($"  {repo.Alias}{primaryTag}\t{repo.LocalPath}\tbranch={repo.DefaultBranch}\tid={repo.RepoId}");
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
                using var emptyServices = new ServiceCollection().BuildServiceProvider();
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, emptyServices);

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

    // -----------------------------------------------------------------------
    // 2b. repo: list | attach | remove (Multi-Repo Projects)
    // -----------------------------------------------------------------------

    public static Command BuildRepoCommand(NoeCliContext? context = null, CancellationToken ct = default)
    {
        var group = Group("repo", "Manage attached repositories for a multi-repo Noe project.");
        group.Add(BuildRepoListSubcommand(context, ct));
        group.Add(BuildRepoAttachSubcommand(context, ct));
        group.Add(BuildRepoRemoveSubcommand(context, ct));
        return group;
    }

    private static Command BuildRepoListSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("list", "List repositories attached to a project.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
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
                    return WriteError(stderr, "repo.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                using var emptyServices = new ServiceCollection().BuildServiceProvider();
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, emptyServices);
                var snapshot = await workboard.GetWorkboardAsync(project.Viewer, project.ProjectId, ct).ConfigureAwait(false);
                if (snapshot is null)
                    return WriteError(stderr, "project.not_found", $"Project '{projectSlug.Trim()}' not found.", NoeCliExitCodes.Error, json);

                IReadOnlyList<ProjectRepoCliOutput> items = snapshot.Repositories.Select(ToProjectRepoCliOutput).ToArray();
                if (json)
                    return WriteJson(stdout, items, TeamsAndWorkboardCliJsonContext.Default.IReadOnlyListProjectRepoCliOutput);

                if (items.Count == 0)
                {
                    stdout.WriteLine($"No repositories attached to project '{project.Slug}'.");
                    return NoeCliExitCodes.Success;
                }

                foreach (var repo in items)
                {
                    var primaryTag = repo.IsPrimary ? " [primary]" : string.Empty;
                    stdout.WriteLine($"{repo.Alias}{primaryTag}\t{repo.LocalPath}\tbranch={repo.DefaultBranch}\tid={repo.RepoId}");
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
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildRepoAttachSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? alias = null;
        string? localPath = null;
        string? remoteUrl = null;
        string? branch = null;
        var primary = false;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("attach", "Attach a repository to a multi-repo project.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("<alias>", "Short repo alias (lowercase alphanumeric, '.', '_', '-').", v => alias = v);
        cmd.Add("<local-path>", "Local repository path.", v => localPath = v);
        cmd.Add("remote=", "Optional remote Git URL.", v => remoteUrl = v);
        cmd.Add("branch=", "Default branch (default: main).", v => branch = v);
        cmd.Add("primary", "Mark this repository as the project's primary repo.", v => primary = v is not null);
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
                    return WriteError(stderr, "repo.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);
                if (string.IsNullOrWhiteSpace(alias))
                    return WriteError(stderr, "repo.alias_required", "Argument <alias> is required.", NoeCliExitCodes.UsageOrValidation, json);
                if (string.IsNullOrWhiteSpace(localPath))
                    return WriteError(stderr, "repo.path_required", "Argument <local-path> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                using var emptyServices = new ServiceCollection().BuildServiceProvider();
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, emptyServices);

                var attached = await workboard.AttachRepositoryAsync(
                    project.Viewer,
                    project.ProjectId,
                    new AttachProjectRepoRequest(
                        alias.Trim(),
                        localPath.Trim(),
                        string.IsNullOrWhiteSpace(remoteUrl) ? null : remoteUrl.Trim(),
                        string.IsNullOrWhiteSpace(branch) ? "main" : branch.Trim(),
                        primary),
                    ct).ConfigureAwait(false);

                var dto = ToProjectRepoCliOutput(attached);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.ProjectRepoCliOutput);

                stdout.WriteLine($"Attached repo '{dto.Alias}' ({dto.RepoId}) -> {dto.LocalPath} [branch={dto.DefaultBranch}]");
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                projectSlug = null;
                alias = null;
                localPath = null;
                remoteUrl = null;
                branch = null;
                primary = false;
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildRepoRemoveSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? repoId = null;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("remove", "Detach a repository from a project.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("<repo-id>", "Repository id.", v => repoId = v);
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
                    return WriteError(stderr, "repo.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);
                if (string.IsNullOrWhiteSpace(repoId))
                    return WriteError(stderr, "repo.id_required", "Argument <repo-id> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                using var emptyServices = new ServiceCollection().BuildServiceProvider();
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, emptyServices);

                var removed = await workboard.RemoveRepositoryAsync(project.Viewer, project.ProjectId, repoId.Trim(), ct).ConfigureAwait(false);
                if (!removed)
                    return WriteError(stderr, "repo.not_found", $"Repository '{repoId.Trim()}' not found for project '{project.Slug}'.", NoeCliExitCodes.Error, json);

                var dto = new ProjectRepoRemoveCliOutput(project.Slug, repoId.Trim(), true);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.ProjectRepoRemoveCliOutput);

                stdout.WriteLine($"Removed repository '{dto.RepoId}' from project '{dto.ProjectSlug}'.");
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                projectSlug = null;
                repoId = null;
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // 3. soul: show <project-slug> | add-rule <project-slug> "<rule>"
    // -----------------------------------------------------------------------

    public static Command BuildSoulCommand(NoeCliContext? context = null, CancellationToken ct = default)
    {
        var group = Group("soul", "Inspect and manage a Project Bot's Soul, Instructions, and learned rules.");
        group.Add(BuildSoulShowSubcommand(context, ct));
        group.Add(BuildSoulAddRuleSubcommand(context, ct));
        return group;
    }

    private static Command BuildSoulShowSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        var rulesOnly = false;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("show", "Show the Bot Soul, Instructions, and rules for a project.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("rules-only", "Print only standing rules (omit full markdown bodies).", v => rulesOnly = v is not null);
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
                    return WriteError(stderr, "soul.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var intelligence = BotIntelligenceService.Create(store, clock: effectiveContext.TimeProvider);
                var snapshot = await intelligence.GetSoulAsync(project.Viewer, project.ProjectId, ct).ConfigureAwait(false);

                var dto = ToBotSoulCliOutput(project.Slug, snapshot);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.BotSoulCliOutput);

                stdout.WriteLine($"Project: {dto.ProjectSlug} ({dto.ProjectId}) · revision={dto.Revision} · rules={dto.Rules.Count}");
                if (!rulesOnly)
                {
                    stdout.WriteLine();
                    stdout.WriteLine(dto.SoulMarkdown.TrimEnd());
                    stdout.WriteLine();
                    stdout.WriteLine(dto.InstructionsMarkdown.TrimEnd());
                }

                stdout.WriteLine();
                if (dto.Rules.Count == 0)
                {
                    stdout.WriteLine("Rules: (none)");
                }
                else
                {
                    stdout.WriteLine($"Rules ({dto.Rules.Count}):");
                    foreach (var rule in snapshot.Rules)
                    {
                        var state = rule.Enabled ? "enabled" : "disabled";
                        stdout.WriteLine($"  {rule.RuleId}\t[{rule.Source},{state}]\t{LiveBotSoulStore.FormatRule(rule)}");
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
                rulesOnly = false;
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildSoulAddRuleSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? ruleText = null;
        string? triggerPhrase = null;
        var pinned = false;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("add-rule", "Add a standing behavioral rule to a project's Bot Soul.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("<rule>", "Behavioral rule text.", v => ruleText = v);
        cmd.Add("trigger=", "Optional trigger phrase (e.g., 'when opening a PR').", v => triggerPhrase = v);
        cmd.Add("pin", "Pin the rule so it wins conflicts.", v => pinned = v is not null);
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
                    return WriteError(stderr, "soul.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);
                if (string.IsNullOrWhiteSpace(ruleText))
                    return WriteError(stderr, "soul.rule_required", "Argument <rule> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var intelligence = BotIntelligenceService.Create(store, clock: effectiveContext.TimeProvider);
                var rule = await intelligence.AddRuleAsync(
                    project.Viewer,
                    project.ProjectId,
                    new CreateBotRuleRequest(ruleText.Trim(), triggerPhrase?.Trim(), BotRuleSource.Manual, pinned),
                    ct).ConfigureAwait(false);

                var dto = ToBotSoulRuleCliOutput(rule);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.BotSoulRuleCliOutput);

                stdout.WriteLine($"Added soul rule '{dto.RuleId}' to project '{project.Slug}': {LiveBotSoulStore.FormatRule(rule)}");
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                projectSlug = null;
                ruleText = null;
                triggerPhrase = null;
                pinned = false;
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // 4. routine: list <project-slug> | run <project-slug> <routine-id>
    // -----------------------------------------------------------------------

    public static Command BuildRoutineCommand(NoeCliContext? context = null, CancellationToken ct = default)
    {
        var group = Group("routine", "List and run Project Bot auto-learning and scheduled routines.");
        group.Add(BuildRoutineListSubcommand(context, ct));
        group.Add(BuildRoutineRunSubcommand(context, ct));
        return group;
    }

    private static Command BuildRoutineListSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("list", "List routines configured for a project.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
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
                    return WriteError(stderr, "routine.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var intelligence = BotIntelligenceService.Create(store, clock: effectiveContext.TimeProvider);
                var routines = await intelligence.ListRoutinesAsync(project.Viewer, project.ProjectId, ct).ConfigureAwait(false);
                IReadOnlyList<BotRoutineCliOutput> items = routines.Select(ToBotRoutineCliOutput).ToArray();

                if (json)
                    return WriteJson(stdout, items, TeamsAndWorkboardCliJsonContext.Default.IReadOnlyListBotRoutineCliOutput);

                if (items.Count == 0)
                {
                    stdout.WriteLine($"No routines found for project '{project.Slug}'.");
                    return NoeCliExitCodes.Success;
                }

                foreach (var routine in items)
                {
                    var schedule = string.IsNullOrWhiteSpace(routine.ScheduleExpression) ? "-" : routine.ScheduleExpression;
                    var lastRun = routine.LastRunAtUtc.HasValue ? routine.LastRunAtUtc.Value.ToString("O", CultureInfo.InvariantCulture) : "never";
                    var state = routine.Enabled ? "enabled" : "disabled";
                    stdout.WriteLine(
                        $"{routine.RoutineId}\t{routine.Name}\ttrigger={routine.TriggerKind}\tschedule={schedule}\tstate={state}\tautoLearn={routine.AutoLearnSkills}\tlastRun={lastRun}");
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
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildRoutineRunSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? routineId = null;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("run", "Run a project routine immediately.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("<routine-id>", "Routine id.", v => routineId = v);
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
                    return WriteError(stderr, "routine.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);
                if (string.IsNullOrWhiteSpace(routineId))
                    return WriteError(stderr, "routine.id_required", "Argument <routine-id> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var intelligence = BotIntelligenceService.Create(store, clock: effectiveContext.TimeProvider);
                var ran = await intelligence.RunRoutineNowAsync(project.Viewer, project.ProjectId, routineId.Trim(), ct).ConfigureAwait(false);
                if (ran is null)
                    return WriteError(stderr, "routine.not_found", $"Routine '{routineId.Trim()}' not found for project '{project.Slug}'.", NoeCliExitCodes.Error, json);

                var dto = ToBotRoutineCliOutput(ran);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.BotRoutineCliOutput);

                stdout.WriteLine($"Ran routine '{dto.Name}' ({dto.RoutineId}) for '{project.Slug}': {dto.LastOutcome ?? "completed"}");
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                projectSlug = null;
                routineId = null;
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // 5. voice: test-proxy
    // -----------------------------------------------------------------------

    public static Command BuildVoiceCommand(
        NoeCliContext? context = null,
        Func<HttpClient>? httpClientFactory = null,
        CancellationToken ct = default)
    {
        var group = Group("voice", "Inspect and test voice input and HomeLab STT proxy connectivity.");
        group.Add(BuildVoiceTestProxySubcommand(context, httpClientFactory, ct));
        return group;
    }

    private static Command BuildVoiceTestProxySubcommand(
        NoeCliContext? explicitContext,
        Func<HttpClient>? httpClientFactory,
        CancellationToken ct)
    {
        string? timeoutRaw = null;
        var json = false;
        // SECURITY: NEVER accept --token on argv; credentials are read exclusively from NOE_STT_PROXY_TOKEN env var.
        var cmd = Leaf("test-proxy", "Check NOE_STT_PROXY_URL /health via HomeLabSttProxyClient without exposing NOE_STT_PROXY_TOKEN.");
        cmd.Add("timeout=", "Health check timeout in seconds (1-120, default 15).", v => timeoutRaw = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            string? token = null;
            try
            {
                var timeoutSeconds = 15;
                if (timeoutRaw is not null)
                {
                    if (!int.TryParse(timeoutRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out timeoutSeconds) || timeoutSeconds is < 1 or > 120)
                    {
                        return WriteError(stderr, "voice.invalid_timeout", $"Invalid --timeout value '{timeoutRaw}'. Must be between 1 and 120 seconds.", NoeCliExitCodes.UsageOrValidation, json);
                    }
                }

                var baseUrl = effectiveContext.GetEnvironmentVariable("NOE_STT_PROXY_URL")?.Trim();
                token = effectiveContext.GetEnvironmentVariable("NOE_STT_PROXY_TOKEN")?.Trim();
                var modelEnv = effectiveContext.GetEnvironmentVariable("NOE_STT_PROXY_MODEL")?.Trim();
                var model = string.IsNullOrEmpty(modelEnv) ? "whisper-large-v3-turbo" : modelEnv;

                var options = new VoiceOptions
                {
                    BaseUrl = baseUrl,
                    Token = token,
                    Model = model,
                    RequestTimeout = TimeSpan.FromSeconds(timeoutSeconds),
                };

                using var http = httpClientFactory?.Invoke() ?? new HttpClient();
                var client = new HomeLabSttProxyClient(http, options);
                var status = await client.CheckHealthAsync(ct).ConfigureAwait(false);

                var dto = new VoiceProxyStatusCliOutput(
                    status.Configured,
                    status.Healthy,
                    ScrubSecret(status.EndpointDisplay, token),
                    ScrubSecret(status.Model, token),
                    status.LatencyMs,
                    ScrubSecret(status.Error, token));

                if (json)
                {
                    stdout.WriteLine(JsonSerializer.Serialize(dto, TeamsAndWorkboardCliJsonContext.Default.VoiceProxyStatusCliOutput));
                    return dto.Healthy ? NoeCliExitCodes.Success : NoeCliExitCodes.Error;
                }

                if (!dto.Configured)
                {
                    stdout.WriteLine($"Voice STT proxy: UNCONFIGURED ({dto.Error ?? "proxy_unconfigured"})");
                    stdout.WriteLine("  Set NOE_STT_PROXY_URL and NOE_STT_PROXY_TOKEN to enable the HomeLab STT proxy.");
                    return NoeCliExitCodes.Error;
                }

                if (dto.Healthy)
                {
                    stdout.WriteLine("Voice STT proxy: HEALTHY");
                    stdout.WriteLine($"  endpoint: {dto.EndpointDisplay}");
                    stdout.WriteLine($"  model:    {dto.Model}");
                    stdout.WriteLine($"  latency:  {dto.LatencyMs} ms");
                    return NoeCliExitCodes.Success;
                }

                stdout.WriteLine($"Voice STT proxy: UNHEALTHY ({dto.Error ?? "proxy_unhealthy"})");
                stdout.WriteLine($"  endpoint: {dto.EndpointDisplay}");
                stdout.WriteLine($"  model:    {dto.Model}");
                if (dto.LatencyMs.HasValue)
                    stdout.WriteLine($"  latency:  {dto.LatencyMs.Value} ms");
                return NoeCliExitCodes.Error;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json, token);
            }
            finally
            {
                timeoutRaw = null;
                json = false;
            }
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // Helpers: Command builders, Path/Identity/Project resolution, Output
    // -----------------------------------------------------------------------

    private static Command Group(string name, string help)
    {
        var command = new Command(name, help)
        {
            new CommandUsage(),
            new HelpOption(),
        };
        command.Add((runCtx, _) =>
        {
            runCtx.Error.WriteLine($"Specify a '{name}' subcommand. Run 'noe {name} --help' for available subcommands.");
            return ValueTask.FromResult(NoeCliExitCodes.UsageOrValidation);
        });
        return command;
    }

    private static Command Leaf(string name, string help) =>
        new(name, help)
        {
            new HelpOption(),
        };

    private static TextWriter ResolveOut(NoeCliContext? explicitContext, CommandRunContext runCtx) =>
        explicitContext is not null && !ReferenceEquals(explicitContext.Out, Console.Out)
            ? explicitContext.Out
            : runCtx.Out;

    private static TextWriter ResolveError(NoeCliContext? explicitContext, CommandRunContext runCtx) =>
        explicitContext is not null && !ReferenceEquals(explicitContext.Error, Console.Error)
            ? explicitContext.Error
            : runCtx.Error;

    private static NoePaths ResolvePaths(NoeCliContext context, string? explicitDataDir)
    {
        var explicitRoot = !string.IsNullOrWhiteSpace(explicitDataDir) ? explicitDataDir : context.DefaultDataDir;
        var loader = context.CreateConfigLoader();
        NoeConfig config;
        if (!string.IsNullOrWhiteSpace(explicitRoot))
        {
            var paths = new NoePaths(context.ResolveDataDir(explicitRoot));
            config = File.Exists(paths.ConfigFile)
                ? loader.Load(paths.ConfigFile).GetValidConfigOrThrow()
                : loader.Parse(string.Empty).GetValidConfigOrThrow();
            config.Node.DataDir = paths.Root;
            return NoePaths.FromConfig(config);
        }

        config = loader.Load(context.DefaultConfigPath).GetValidConfigOrThrow();
        return NoePaths.FromConfig(config);
    }

    private static TeamSubscriptionService CreateTeamService(
        SqliteLiveWorkspaceStore store,
        IIdentityStore identity,
        TimeProvider clock)
    {
        var sessions = new IdentitySessionService(identity, Options.Create(new IdentitySessionOptions()), clock);
        return new TeamSubscriptionService(new LiveTeamSubscriptionStore(store), identity, sessions);
    }

    private sealed record Resolution<T>(T? Value, string? ErrorCode, string? ErrorMessage, int ExitCode)
    {
        public bool IsSuccess => ErrorCode is null;
        public static Resolution<T> Ok(T value) => new(value, null, null, NoeCliExitCodes.Success);
        public static Resolution<T> Fail(string code, string message, int exitCode) => new(default, code, message, exitCode);
    }

    private sealed record ResolvedProject(WorkspaceId WorkspaceId, ProjectId ProjectId, string Slug, string Name, ViewerContext Viewer);

    private static async ValueTask<Resolution<ViewerContext>> ResolveDefaultViewerAsync(
        SharedJsonIdentityStore identity,
        string? teamFilter,
        CancellationToken ct)
    {
        return await identity.ExecuteAsync(tx =>
        {
            var activeMemberships = tx.ListUsers()
                .Where(u => u.Account.DisabledAt is null)
                .SelectMany(u => tx.ListMemberships(u.Account.UserId)
                    .Where(m => m.RemovedAt is null)
                    .Select(m => (User: u, Membership: m, Workspace: tx.FindWorkspace(m.WorkspaceId))))
                .Where(x => x.Workspace is not null)
                .OrderBy(x => x.Workspace!.CreatedAt)
                .ThenBy(x => x.Workspace!.WorkspaceId)
                .ThenByDescending(x => x.Membership.Role == WorkspaceRole.Owner)
                .ToArray();

            if (activeMemberships.Length == 0)
                return Resolution<ViewerContext>.Fail("team.no_owner", "Run 'noe auth create-owner' first.", NoeCliExitCodes.UsageOrValidation);

            if (string.IsNullOrWhiteSpace(teamFilter))
            {
                var first = activeMemberships[0];
                return Resolution<ViewerContext>.Ok(new ViewerContext(
                    first.User.Account.UserId,
                    first.User.Account.DisplayName,
                    first.User.Account.Handle,
                    first.Workspace!.WorkspaceId,
                    first.Membership.Role));
            }

            var filter = teamFilter.Trim();
            var byId = activeMemberships.FirstOrDefault(x => string.Equals(x.Workspace!.WorkspaceId.Value, filter, StringComparison.Ordinal));
            if (byId.Workspace is not null)
            {
                return Resolution<ViewerContext>.Ok(new ViewerContext(
                    byId.User.Account.UserId,
                    byId.User.Account.DisplayName,
                    byId.User.Account.Handle,
                    byId.Workspace.WorkspaceId,
                    byId.Membership.Role));
            }

            var byName = activeMemberships
                .Where(x => string.Equals(x.Workspace!.Name, filter, StringComparison.OrdinalIgnoreCase))
                .GroupBy(x => x.Workspace!.WorkspaceId)
                .Select(g => g.First())
                .ToArray();

            if (byName.Length == 1)
            {
                var match = byName[0];
                return Resolution<ViewerContext>.Ok(new ViewerContext(
                    match.User.Account.UserId,
                    match.User.Account.DisplayName,
                    match.User.Account.Handle,
                    match.Workspace!.WorkspaceId,
                    match.Membership.Role));
            }

            if (byName.Length > 1)
                return Resolution<ViewerContext>.Fail("team.ambiguous", $"Multiple teams match '{filter}'. Specify the team id from 'noe team list'.", NoeCliExitCodes.UsageOrValidation);

            return Resolution<ViewerContext>.Fail("team.not_found", $"Team '{filter}' not found.", NoeCliExitCodes.Error);
        }, ct).ConfigureAwait(false);
    }

    private static async ValueTask<IReadOnlyList<TeamCliSummary>> ReadTeamsFromIdentityOnlyAsync(
        SharedJsonIdentityStore identity,
        ViewerContext viewer,
        CancellationToken ct)
    {
        return await identity.ExecuteAsync(tx =>
        {
            return (IReadOnlyList<TeamCliSummary>)(from m in tx.ListMemberships(viewer.UserId)
                where m.RemovedAt is null
                let team = tx.FindWorkspace(m.WorkspaceId)
                where team is not null
                orderby team.Name, team.WorkspaceId
                let members = tx.ListMembers(m.WorkspaceId).Count(x => x.RemovedAt is null)
                select new TeamCliSummary(
                    team.WorkspaceId.Value,
                    team.Name,
                    m.Role.ToString(),
                    members,
                    0,
                    0,
                    null,
                    null,
                    viewer.WorkspaceId == team.WorkspaceId)).ToArray();
        }, ct).ConfigureAwait(false);
    }

    private static async ValueTask<Resolution<ResolvedProject>> ResolveProjectAsync(
        NoePaths paths,
        string projectSlug,
        string? teamFilter,
        CancellationToken ct)
    {
        if (!File.Exists(paths.MainDatabase))
            return Resolution<ResolvedProject>.Fail("project.not_found", $"Project '{projectSlug}' not found.", NoeCliExitCodes.Error);

        string? resolvedWorkspaceFilter = null;
        var identityPath = Path.Combine(paths.Root, "identity.json");
        if (!string.IsNullOrWhiteSpace(teamFilter))
        {
            var filter = teamFilter.Trim();
            if (File.Exists(identityPath))
            {
                var identity = new SharedJsonIdentityStore(identityPath);
                var teamViewer = await ResolveDefaultViewerAsync(identity, filter, ct).ConfigureAwait(false);
                if (teamViewer.IsSuccess)
                    resolvedWorkspaceFilter = teamViewer.Value!.WorkspaceId.Value;
                else if (teamViewer.ErrorCode == "team.ambiguous")
                    return Resolution<ResolvedProject>.Fail(teamViewer.ErrorCode, teamViewer.ErrorMessage!, teamViewer.ExitCode);
                else
                    resolvedWorkspaceFilter = filter;
            }
            else
            {
                resolvedWorkspaceFilter = filter;
            }
        }

        var matches = QueryMatchingProjects(paths.MainDatabase, projectSlug, resolvedWorkspaceFilter);
        if (matches.Count == 0)
            return Resolution<ResolvedProject>.Fail("project.not_found", $"Project '{projectSlug}' not found.", NoeCliExitCodes.Error);

        if (matches.Count > 1)
        {
            return Resolution<ResolvedProject>.Fail(
                "project.ambiguous",
                $"Multiple projects match slug '{projectSlug}'. Pass --team <team-id> to disambiguate.",
                NoeCliExitCodes.UsageOrValidation);
        }

        var match = matches[0];
        var workspaceId = new WorkspaceId(match.WorkspaceId);
        ViewerContext? viewer = null;
        if (File.Exists(identityPath))
        {
            var identity = new SharedJsonIdentityStore(identityPath);
            var teamViewer = await ResolveDefaultViewerAsync(identity, workspaceId.Value, ct).ConfigureAwait(false);
            if (teamViewer.IsSuccess)
                viewer = teamViewer.Value;
        }

        viewer ??= new ViewerContext(
            new UserId("cli-operator"),
            "Local Operator",
            "cli",
            workspaceId,
            WorkspaceRole.Owner);

        return Resolution<ResolvedProject>.Ok(new ResolvedProject(
            workspaceId,
            new ProjectId(match.ProjectId),
            match.Slug,
            match.Name,
            viewer));
    }

    private sealed record ProjectRow(string WorkspaceId, string ProjectId, string Slug, string Name);

    private static List<ProjectRow> QueryMatchingProjects(string dbPath, string slug, string? workspaceId)
    {
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
            DefaultTimeout = 5,
        }.ToString());
        db.Open();

        using var check = db.CreateCommand();
        check.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_projects'";
        if (check.ExecuteScalar() is null)
            return [];

        using var cmd = db.CreateCommand();
        cmd.CommandText = workspaceId is null
            ? "SELECT workspace_id, project_id, slug, name FROM app_projects WHERE slug = $slug COLLATE NOCASE LIMIT 2"
            : "SELECT workspace_id, project_id, slug, name FROM app_projects WHERE workspace_id = $ws AND slug = $slug COLLATE NOCASE LIMIT 2";
        cmd.Parameters.AddWithValue("$slug", slug);
        if (workspaceId is not null)
            cmd.Parameters.AddWithValue("$ws", workspaceId);

        var rows = new List<ProjectRow>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            rows.Add(new ProjectRow(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetString(3)));
        }

        return rows;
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

    private static string FormatDefaultModel(string? providerKey, string? modelId)
    {
        if (string.IsNullOrWhiteSpace(providerKey) && string.IsNullOrWhiteSpace(modelId))
            return "(none)";
        if (string.IsNullOrWhiteSpace(providerKey))
            return modelId!;
        if (string.IsNullOrWhiteSpace(modelId))
            return providerKey;
        return $"{providerKey}/{modelId}";
    }

    private static string BuildModelFlags(TeamModelOptionCliOutput model)
    {
        var tags = new List<string>();
        if (model.IsDefault) tags.Add("default");
        if (model.IsCodingDefault) tags.Add("coding");
        if (model.IsCompactionDefault) tags.Add("compaction");
        if (model.SupportsAudioInput) tags.Add("audio");
        return tags.Count == 0 ? string.Empty : $" [{string.Join(", ", tags)}]";
    }

    private static string? ScrubSecret(string? value, string? secret)
    {
        if (string.IsNullOrEmpty(value) || string.IsNullOrEmpty(secret))
            return value;

        return value.Replace(secret, "[redacted]", StringComparison.Ordinal);
    }

    private static int HandleException(TextWriter stderr, Exception ex, bool json, string? secretToScrub = null)
    {
        if (ex is NoeConfigException)
            return WriteError(stderr, "local.config", "Check noe.toml and the NOE_* configuration overrides.", NoeCliExitCodes.UsageOrValidation, json);

        if (ex is BotIntelligenceException botEx)
        {
            var exitCode = botEx.Status is >= 400 and < 500 and not 404
                ? NoeCliExitCodes.UsageOrValidation
                : NoeCliExitCodes.Error;
            return WriteError(stderr, botEx.Code, ScrubSecret(botEx.Message, secretToScrub) ?? botEx.Code, exitCode, json);
        }

        if (string.Equals(ex.GetType().Name, "LiveCommandException", StringComparison.Ordinal))
        {
            var code = ScrubSecret(ex.Message, secretToScrub) ?? "command.invalid";
            return WriteError(stderr, code, code, NoeCliExitCodes.UsageOrValidation, json);
        }

        if (ex is SqliteException)
            return WriteError(stderr, "local.database", "Cannot access noe.db. Check the data directory, schema and database lock.", NoeCliExitCodes.Error, json);

        if (ex is UnauthorizedAccessException)
            return WriteError(stderr, "auth.unauthorized", "Access denied for the selected team or resource.", NoeCliExitCodes.Error, json);

        if (ex is KeyNotFoundException)
            return WriteError(stderr, "resource.not_found", "Requested resource was not found.", NoeCliExitCodes.Error, json);

        var message = ScrubSecret(ex.Message, secretToScrub) ?? "Command failed.";
        return WriteError(stderr, "runtime.failed", message, NoeCliExitCodes.Error, json);
    }

    private static int WriteError(TextWriter stderr, string code, string message, int exitCode, bool json)
    {
        if (json)
        {
            var payload = new TeamsAndWorkboardCliErrorOutput(code, message, exitCode);
            stderr.WriteLine(JsonSerializer.Serialize(payload, TeamsAndWorkboardCliJsonContext.Default.TeamsAndWorkboardCliErrorOutput));
        }
        else
        {
            stderr.WriteLine($"error [{code}]: {message}");
        }

        return exitCode;
    }

    private static int WriteJson<T>(TextWriter stdout, T payload, JsonTypeInfo<T> typeInfo)
    {
        stdout.WriteLine(JsonSerializer.Serialize(payload, typeInfo));
        return NoeCliExitCodes.Success;
    }

    // -----------------------------------------------------------------------
    // DTO mappers
    // -----------------------------------------------------------------------

    private static TeamCliSummary ToTeamCliSummary(TeamSummaryDto team) =>
        new(
            team.TeamId.Value,
            team.Name,
            team.MyRole.ToString(),
            team.MemberCount,
            team.ProjectCount,
            team.SubscriptionCount,
            team.DefaultProviderKey,
            team.DefaultModelId,
            team.IsCurrent);

    private static TeamModelCatalogCliOutput ToTeamCatalogCliOutput(TeamModelCatalogSnapshot catalog) =>
        new(
            catalog.TeamId.Value,
            catalog.TeamName,
            catalog.DefaultProviderKey,
            catalog.DefaultModelId,
            catalog.DefaultCodingModelId,
            catalog.DefaultCompactionModelId,
            catalog.Revision,
            catalog.Subscriptions.Select(s => new TeamSubscriptionCliOutput(
                s.SubscriptionId,
                s.ProviderKey,
                s.ProviderType,
                s.DisplayName,
                s.Kind.ToString(),
                s.ApiBaseUrl,
                s.DefaultModelId,
                s.HasCredential,
                s.MaskedHint,
                s.Enabled,
                s.Models.Select(ToModelOptionCliOutput).ToArray(),
                s.Revision,
                s.CreatedAt,
                s.UpdatedAt)).ToArray(),
            catalog.EnabledModels.Select(ToModelOptionCliOutput).ToArray());

    private static TeamModelOptionCliOutput ToModelOptionCliOutput(TeamModelOptionDto m) =>
        new(
            m.ProviderKey,
            m.ModelId,
            m.DisplayName,
            m.Enabled,
            m.IsDefault,
            m.SupportsAudioInput,
            m.IsCodingDefault,
            m.IsCompactionDefault);

    private static ProjectRepoCliOutput ToProjectRepoCliOutput(ProjectRepoSummary repo) =>
        new(
            repo.RepoId,
            repo.ProjectId.Value,
            repo.Alias,
            repo.LocalPath,
            repo.RemoteUrl,
            repo.DefaultBranch,
            repo.IsPrimary,
            repo.CreatedAt);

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

    private static BotSoulCliOutput ToBotSoulCliOutput(string projectSlug, BotSoulSnapshot snapshot) =>
        new(
            snapshot.ProjectId.Value,
            projectSlug,
            snapshot.SoulMarkdown,
            snapshot.InstructionsMarkdown,
            snapshot.Rules.Select(ToBotSoulRuleCliOutput).ToArray(),
            snapshot.Revision,
            snapshot.UpdatedAt);

    private static BotSoulRuleCliOutput ToBotSoulRuleCliOutput(BotSoulRule rule) =>
        new(
            rule.RuleId,
            rule.ProjectId.Value,
            rule.TriggerPhrase,
            rule.RuleText,
            rule.Source.ToString(),
            rule.Pinned,
            rule.Enabled,
            rule.CreatedAt,
            rule.UpdatedAt);

    private static BotRoutineCliOutput ToBotRoutineCliOutput(BotRoutineSummary routine) =>
        new(
            routine.RoutineId,
            routine.ProjectId.Value,
            routine.Name,
            routine.Description,
            routine.TriggerKind.ToString(),
            routine.ScheduleExpression,
            routine.InstructionMarkdown,
            routine.AutoLearnSkills,
            routine.Enabled,
            routine.LastRunAt,
            routine.LastOutcome,
            routine.Revision,
            routine.CreatedAt,
            routine.UpdatedAt);
}

// ---------------------------------------------------------------------------
// Source-generated JSON output DTOs (Native AOT safe, zero reflection)
// ---------------------------------------------------------------------------

public sealed record TeamsAndWorkboardCliErrorOutput(string Error, string Message, int ExitCode);

public sealed record TeamCliSummary(
    string TeamId,
    string Name,
    string Role,
    int MemberCount,
    int ProjectCount,
    int SubscriptionCount,
    string? DefaultProviderKey,
    string? DefaultModelId,
    bool IsCurrent);

public sealed record TeamModelOptionCliOutput(
    string ProviderKey,
    string ModelId,
    string DisplayName,
    bool Enabled,
    bool IsDefault,
    bool SupportsAudioInput,
    bool IsCodingDefault,
    bool IsCompactionDefault);

public sealed record TeamSubscriptionCliOutput(
    string SubscriptionId,
    string ProviderKey,
    string ProviderType,
    string DisplayName,
    string Kind,
    string? ApiBaseUrl,
    string? DefaultModelId,
    bool HasCredential,
    string? MaskedHint,
    bool Enabled,
    IReadOnlyList<TeamModelOptionCliOutput> Models,
    long Revision,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record TeamModelCatalogCliOutput(
    string TeamId,
    string TeamName,
    string? DefaultProviderKey,
    string? DefaultModelId,
    string? DefaultCodingModelId,
    string? DefaultCompactionModelId,
    long Revision,
    IReadOnlyList<TeamSubscriptionCliOutput> Subscriptions,
    IReadOnlyList<TeamModelOptionCliOutput> EnabledModels);

public sealed record ProjectRepoCliOutput(
    string RepoId,
    string ProjectId,
    string Alias,
    string LocalPath,
    string? RemoteUrl,
    string DefaultBranch,
    bool IsPrimary,
    DateTimeOffset CreatedAtUtc);

public sealed record ProjectRepoRemoveCliOutput(
    string ProjectSlug,
    string RepoId,
    bool Removed);

public sealed record WorkItemCliOutput(
    string WorkItemId,
    string ProjectId,
    string Title,
    string Goal,
    string Status,
    IReadOnlyList<string> TargetRepoAliases,
    IReadOnlyList<string> DependsOnWorkItemIds,
    string? WorkerThreadId,
    string? TaskFolderId,
    bool RequiresApproval,
    string? ApprovalReason,
    string? ProofSummary,
    string? MissionId,
    string? MissionTitle,
    int StepOrder,
    string? LiveStatusLine,
    DateTimeOffset? LastHeartbeatAtUtc,
    long Revision,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record MissionWorkboardCliOutput(
    string ProjectId,
    string ProjectSlug,
    string BotThreadId,
    long Revision,
    IReadOnlyList<ProjectRepoCliOutput> Repositories,
    IReadOnlyList<WorkItemCliOutput> Items);

public sealed record BotSoulRuleCliOutput(
    string RuleId,
    string ProjectId,
    string TriggerPhrase,
    string RuleText,
    string Source,
    bool Pinned,
    bool Enabled,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record BotSoulCliOutput(
    string ProjectId,
    string ProjectSlug,
    string SoulMarkdown,
    string InstructionsMarkdown,
    IReadOnlyList<BotSoulRuleCliOutput> Rules,
    long Revision,
    DateTimeOffset UpdatedAtUtc);

public sealed record BotRoutineCliOutput(
    string RoutineId,
    string ProjectId,
    string Name,
    string Description,
    string TriggerKind,
    string? ScheduleExpression,
    string InstructionMarkdown,
    bool AutoLearnSkills,
    bool Enabled,
    DateTimeOffset? LastRunAtUtc,
    string? LastOutcome,
    long Revision,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record VoiceProxyStatusCliOutput(
    bool Configured,
    bool Healthy,
    string? EndpointDisplay,
    string? Model,
    long? LatencyMs,
    string? Error);

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    WriteIndented = true)]
[JsonSerializable(typeof(TeamsAndWorkboardCliErrorOutput))]
[JsonSerializable(typeof(TeamCliSummary))]
[JsonSerializable(typeof(IReadOnlyList<TeamCliSummary>))]
[JsonSerializable(typeof(TeamModelOptionCliOutput))]
[JsonSerializable(typeof(TeamSubscriptionCliOutput))]
[JsonSerializable(typeof(TeamModelCatalogCliOutput))]
[JsonSerializable(typeof(ProjectRepoCliOutput))]
[JsonSerializable(typeof(IReadOnlyList<ProjectRepoCliOutput>))]
[JsonSerializable(typeof(ProjectRepoRemoveCliOutput))]
[JsonSerializable(typeof(WorkItemCliOutput))]
[JsonSerializable(typeof(IReadOnlyList<WorkItemCliOutput>))]
[JsonSerializable(typeof(MissionWorkboardCliOutput))]
[JsonSerializable(typeof(BotSoulRuleCliOutput))]
[JsonSerializable(typeof(BotSoulCliOutput))]
[JsonSerializable(typeof(BotRoutineCliOutput))]
[JsonSerializable(typeof(IReadOnlyList<BotRoutineCliOutput>))]
[JsonSerializable(typeof(VoiceProxyStatusCliOutput))]
internal sealed partial class TeamsAndWorkboardCliJsonContext : JsonSerializerContext;
