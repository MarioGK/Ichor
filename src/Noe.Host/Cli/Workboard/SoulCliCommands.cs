using Noe.Contracts.Ui;
using Noe.Host.Cli.Core;
using Noe.Web.Projections.Live;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli;

public static partial class TeamsAndWorkboardCommands
{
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
}
