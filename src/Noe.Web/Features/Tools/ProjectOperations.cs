using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

public sealed partial class NoeToolCatalog
{
    private static bool HasWorkboardOrchestration(IServiceProvider sp, NoeToolContext _) =>
        sp.GetService<INoeWorkboardService>() is WorkboardOrchestrationService;

    // Only the bot plans a mission. Its workers report on the steps they were given.
    private static bool CanPlanMission(IServiceProvider sp, NoeToolContext context) =>
        context.Command is not null &&
        sp.GetService<INoeWorkboardService>() is WorkboardOrchestrationService &&
        IsBot(sp, context);

    private static bool IsBot(IServiceProvider sp, NoeToolContext context) =>
        sp.GetRequiredService<SqliteLiveWorkspaceStore>()
            .Read(db => db.Thread(context.Thread.Value, context.Workspace)?.Kind == ThreadKind.Bot);

    private static IEnumerable<OperationDescriptor> CreateProjectOperations()
    {
        yield return new("project.get", "Read the current project and its attached repositories.", EmptyObjectSchema, false, AlwaysAvailable,
            static async (sp, context, viewer, _, ct) =>
            {
                var board = await sp.GetRequiredService<INoeWorkboardService>().GetWorkboardAsync(viewer, context.Project, ct);
                return board is null ? null : new
                {
                    board.ProjectId, board.ProjectSlug, board.BotThreadId,
                    repositories = board.Repositories.Select(repo => new { repo.Alias, repo.DefaultBranch, repo.IsPrimary })
                };
            });
        yield return new("threads.list", "Read the current project's bot and worker hierarchy.", EmptyObjectSchema, false, AlwaysAvailable,
            static async (sp, context, viewer, _, ct) => await sp.GetRequiredService<INoeProjectThreadTreeService>()
                .GetTreeAsync(viewer, context.Project, ct));
        yield return new("chat.recent", "Read the most recent completed shared messages in the current thread.", EmptyObjectSchema, false, AlwaysAvailable,
            static (sp, context, viewer, _, ct) =>
            {
                ct.ThrowIfCancellationRequested();
                var rows = sp.GetRequiredService<SqliteLiveWorkspaceStore>().Read(db => db.Query("""
                    SELECT m.seq,m.role,substr(m.markdown,1,1000)
                    FROM app_messages m JOIN app_threads t ON t.workspace_id=m.workspace_id AND t.thread_id=m.thread_id
                    WHERE t.workspace_id=$0 AND t.project_id=$1 AND t.thread_id=$2
                      AND m.status='complete' AND m.kind!='aside'
                    ORDER BY m.seq DESC LIMIT 10
                    """, row => new { sequence = row.GetInt64(0), role = row.GetString(1), text = row.GetString(2) },
                    viewer.WorkspaceId.Value, context.Project.Value, context.Thread.Value));
                rows.Reverse();
                return Task.FromResult<object?>(rows);
            });
        yield return new("workboard.list", "Read work items in the current project.", EmptyObjectSchema, false, AlwaysAvailable,
            static async (sp, context, viewer, _, ct) => (await sp.GetRequiredService<INoeWorkboardService>()
                .GetWorkboardAsync(viewer, context.Project, ct))?.Items.Take(50));
        yield return new("workboard.create", "Create an unassigned work item for the current project.", """
            {"type":"object","properties":{"title":{"type":"string"},"goal":{"type":"string"}},"required":["title","goal"],"additionalProperties":false}
            """, true, AlwaysAvailable,
            static async (sp, context, viewer, args, ct) => await sp.GetRequiredService<INoeWorkboardService>()
                .CreateWorkItemAsync(viewer, context.Project,
                    new CreateWorkItemRequest(ProjectText(args, "title", 200), ProjectText(args, "goal", 4000), AutoSpawn: false), ct));
        yield return new("mission.plan", """
            Create this request's numbered mission. Send title and steps. Steps go to workers by default, and all steps
            without prerequisites start at once, so list independent work as separate steps. after holds the numbers of
            earlier steps that must finish first; those steps then start by themselves. Give a worker a self-contained goal
            and files no other worker edits. Set owner to bot only for steps you will do in this turn. There
            is no limit on workers: Noe spreads them over its servers. Without delegation, send plan: a heading line, then one step per line.
            Returns the existing mission on retries. Use workboard.list first.
            """,
            """
            {"type":"object","properties":{"title":{"type":"string","minLength":1,"maxLength":120},"steps":{"type":"array","minItems":1,"items":{"type":"object","properties":{"title":{"type":"string","minLength":1,"maxLength":120},"goal":{"type":"string","minLength":1,"maxLength":8000},"after":{"type":"array","items":{"type":"integer","minimum":1}},"owner":{"type":"string","enum":["worker","bot"]}},"required":["title"],"additionalProperties":false}},"plan":{"type":"string","minLength":1,"maxLength":4000}},"additionalProperties":false}
            """, true, CanPlanMission,
            static async (sp, context, viewer, args, ct) =>
            {
                var steps = args.TryGetProperty("steps", out var planned)
                    ? await (context.Delegation ?? throw new LiveCommandException("delegation_unavailable", 403))
                        .PlanAsync(ProjectText(args, "title", 120), PlannedSteps(planned), ct)
                    : await ((WorkboardOrchestrationService)sp.GetRequiredService<INoeWorkboardService>()).EnsureChatMissionAsync(
                        viewer, context.Project, context.Thread, context.Command!.Value.Value, ProjectText(args, "plan", 4000), ct);
                // Leave goals out. A long plan must not fail on the response limit after its workers started.
                return steps.Select(step => new
                {
                    step.WorkItemId, step = step.StepOrder, step.Title, step.Status, step.WorkerThreadId, step.DependsOnWorkItemIds
                });
            });
        yield return new("mission.step.update", "Update an unassigned checklist step with the actual result. Supply proof for a completed step. Use worker reporting for delegated steps.",
            """
            {"type":"object","properties":{"id":{"type":"string","maxLength":256},"status":{"type":"string","enum":["running","done","failed"]},"evidence":{"type":"string","maxLength":2000}},"required":["id","status","evidence"],"additionalProperties":false}
            """, true, HasWorkboardOrchestration,
            static async (sp, context, viewer, args, ct) =>
            {
                var status = ProjectText(args, "status", 16) switch
                {
                    "running" => WorkItemStatus.Running,
                    "done" => WorkItemStatus.Done,
                    "failed" => WorkItemStatus.Failed,
                    _ => throw new LiveCommandException("invalid_status")
                };
                var evidence = ProjectText(args, "evidence", 2000);
                return await ((WorkboardOrchestrationService)sp.GetRequiredService<INoeWorkboardService>()).UpdateBotStepAsync(
                    viewer, context.Project, ProjectText(args, "id", 256),
                    new(Status: status, ProofSummary: evidence,
                        LiveStatusLine: evidence.Length <= 500 ? evidence : evidence[..499] + "…"), ct);
            });
        yield return new("bot.soul", "Read the current project's bot instructions and rules.", EmptyObjectSchema, false, AlwaysAvailable,
            static async (sp, context, viewer, _, ct) => await sp.GetRequiredService<INoeBotIntelligenceService>()
                .GetSoulAsync(viewer, context.Project, ct));
        yield return new("routines.list", "List the current project's routines and their schedules.", EmptyObjectSchema, false, AlwaysAvailable,
            static async (sp, context, viewer, _, ct) => (await sp.GetRequiredService<INoeBotIntelligenceService>()
                .ListRoutinesAsync(viewer, context.Project, ct)).Take(50).Select(routine => new
                {
                    routine.RoutineId, routine.Name, routine.TriggerKind, routine.ScheduleExpression,
                    routine.Enabled, routine.LastRunAt
                }));
        yield return new("skills.list", "List skills available to the current project.", EmptyObjectSchema, false, AlwaysAvailable,
            static async (sp, context, viewer, _, ct) => (await sp.GetRequiredService<INoeBotIntelligenceService>()
                .ListSkillsAsync(viewer, context.Project, ct)).Take(50).Select(skill => new
                {
                    skill.SkillId, skill.Slug, skill.Name, skill.Description, skill.Enabled
                }));
        yield return new("skills.read", "Read the full text of a project skill by its slug. Long skills come in parts: pass nextOffset as offset.", """
            {"type":"object","properties":{"slug":{"type":"string","minLength":1,"maxLength":64},"offset":{"type":"integer","minimum":0}},"required":["slug"]}
            """, false, AlwaysAvailable,
            static async (sp, context, viewer, args, ct) =>
            {
                const int part = 20_000;
                var slug = ProjectText(args, "slug", 64);
                var skill = (await sp.GetRequiredService<INoeBotIntelligenceService>().ListSkillsAsync(viewer, context.Project, ct))
                    .FirstOrDefault(s => s.Slug == slug) ?? throw new LiveCommandException("skill_not_found", 404);
                var offset = args.TryGetProperty("offset", out var from) ? (int)Math.Min(from.GetInt64(), skill.ContentMarkdown.Length) : 0;
                var end = Math.Min(offset + part, skill.ContentMarkdown.Length);
                return new
                {
                    skill.Slug, skill.Name, skill.Description, skill.Enabled, skill.Revision,
                    content = skill.ContentMarkdown[offset..end], nextOffset = end < skill.ContentMarkdown.Length ? end : (int?)null
                };
            });
        yield return new("decisions.list", "List open decisions and approvals in the current project.", EmptyObjectSchema, false, AlwaysAvailable,
            static (sp, context, viewer, _, ct) =>
            {
                ct.ThrowIfCancellationRequested();
                return Task.FromResult<object?>(sp.GetRequiredService<SqliteLiveWorkspaceStore>().Read(db => db.Query("""
                    SELECT id,kind,title,status,urgency,revision FROM app_needs_you
                    WHERE workspace_id=$0 AND project_id=$1 AND kind IN ('Decision','Approval') AND status IN ('Open','Claimed')
                    ORDER BY urgency DESC,updated_at_ms DESC LIMIT 50
                    """, row => new
                    {
                        id = row.GetString(0), kind = row.GetString(1), title = row.GetString(2),
                        status = row.GetString(3), urgent = row.GetBoolean(4), revision = row.GetInt64(5)
                    }, viewer.WorkspaceId.Value, context.Project.Value)));
            });
    }

    private static List<(string Title, string Goal, IReadOnlyList<int> After, bool Worker)> PlannedSteps(JsonElement steps) =>
        // The catalog has validated the array against the operation's schema.
        steps.EnumerateArray().Select(step =>
        {
            var title = ProjectText(step, "title", 120);
            return (title, step.TryGetProperty("goal", out _) ? ProjectText(step, "goal", 8000) : title,
                (IReadOnlyList<int>)(step.TryGetProperty("after", out var after)
                    ? after.EnumerateArray().Select(n => n.TryGetInt32(out var number) ? number : 0).Distinct().ToArray() : []),
                !step.TryGetProperty("owner", out var owner) || owner.GetString() != "bot");
        }).ToList();

    private static string ProjectText(JsonElement arguments, string key, int maximumLength) =>
        arguments.TryGetProperty(key, out var property) && property.ValueKind == JsonValueKind.String &&
        property.GetString() is { } value && !string.IsNullOrWhiteSpace(value) &&
        value.Length <= maximumLength && !value.Contains('\0')
            ? value.Trim()
            : throw new LiveCommandException("invalid_arguments");
}
