using Microsoft.Extensions.DependencyInjection;

namespace Noe.Web.Projections.Live;

public sealed partial class NoeToolCatalog
{
    private static bool HasPeerBots(IServiceProvider sp, NoeToolContext _) =>
        sp.GetService<LivePeerBots>() is not null;

    // A delegation exists only for a project bot's own build turn. Workers and read-only turns cannot reach other projects.
    private static bool CanSendPeerBot(IServiceProvider sp, NoeToolContext context) =>
        context.Delegation is not null && context.Command is not null && sp.GetService<LivePeerBots>() is not null;

    private static IEnumerable<OperationDescriptor> CreatePeerOperations()
    {
        yield return new("projects.list", "List the other projects in this workspace whose bots you can message.", EmptyObjectSchema, false, HasPeerBots,
            static (sp, context, viewer, _, ct) =>
            {
                ct.ThrowIfCancellationRequested();
                return Task.FromResult<object?>(sp.GetRequiredService<SqliteLiveWorkspaceStore>().Read(db => db.Query("""
                    SELECT p.slug,p.name,t.status,t.takeover_by IS NOT NULL,
                      (SELECT group_concat(alias,', ') FROM app_project_repos r WHERE r.workspace_id=p.workspace_id AND r.project_id=p.project_id)
                    FROM app_projects p JOIN app_threads t ON t.workspace_id=p.workspace_id AND t.project_id=p.project_id AND t.kind='Bot'
                    WHERE p.workspace_id=$0 AND p.project_id!=$1 ORDER BY p.updated_at_ms DESC,p.slug LIMIT 100
                    """, row => new
                    {
                        project = row.GetString(0), name = row.GetString(1), botStatus = row.GetString(2),
                        takenOver = row.GetBoolean(3), repositories = row.Optional(4)
                    }, viewer.WorkspaceId.Value, context.Project.Value)));
            });
        yield return new("bots.messages", "Read this bot's recent messages to and from other project bots, with their state and answers. If a message you sent is open, this waits up to two minutes for the answer without using tokens. Call it once, never in a loop.", EmptyObjectSchema, false, HasPeerBots,
            static async (sp, context, viewer, _, ct) =>
                await sp.GetRequiredService<LivePeerBots>().ListAsync(viewer.WorkspaceId, context.Thread, context.Delegation, ct));
        yield return new("bots.send", "Send work or a question to another project's bot. Use kind command when it should change its project, " +
            "or message for a read-only question. Include all context it needs. bots.messages waits for the answer. If this turn ends first, the answer starts a new turn here.",
            """
            {"type":"object","properties":{"project":{"type":"string","minLength":1,"maxLength":80},"kind":{"type":"string","enum":["message","command"],"description":"command: the other bot may save, change or run things in its project. message: a question, for which it can only read."},"text":{"type":"string","minLength":1,"maxLength":8000}},"required":["project","kind","text"],"additionalProperties":false}
            """, true, CanSendPeerBot,
            static async (sp, context, viewer, args, ct) => await sp.GetRequiredService<LivePeerBots>().SendAsync(
                viewer, context.Thread, context.Command!.Value,
                ProjectText(args, "project", 80), Text(args, "kind") == "command", ProjectText(args, "text", LivePeerBots.MaxTextChars), ct));
    }
}
