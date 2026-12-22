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
