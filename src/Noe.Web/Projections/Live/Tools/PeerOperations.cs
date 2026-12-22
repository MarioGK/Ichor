using Microsoft.Extensions.DependencyInjection;

namespace Noe.Web.Projections.Live;

public sealed partial class NoeToolCatalog
{
    private IEnumerable<NoeOperation> PeerOperations(NoeToolContext context)
    {
        const string empty = """{"type":"object","additionalProperties":false}""";
        if (services.GetService<LivePeerBots>() is not { } peers) yield break;
        yield return new("projects.list", "List the other projects in this workspace whose bots you can message.", empty, false,
            (viewer, _, ct) =>
            {
                ct.ThrowIfCancellationRequested();
                return Task.FromResult<object?>(services.GetRequiredService<SqliteLiveWorkspaceStore>().Read(db => db.Query("""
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
        yield return new("bots.messages", "Read this bot's recent messages to and from other project bots, with their state and answers.", empty, false,
            (viewer, _, ct) =>
            {
                ct.ThrowIfCancellationRequested();
                return Task.FromResult<object?>(peers.List(viewer.WorkspaceId, context.Thread));
            });
        // A delegation exists only for a project bot's own build turn. Workers and read-only turns cannot reach other projects.
        if (context.Delegation is null || context.Command is not { } turn) yield break;
        yield return new("bots.send", "Send work or a question to another project's bot. Use kind command when it should change its project, " +
            "or message for a read-only question. Include all context it needs. Its answer arrives later as a new turn here.",
            """
            {"type":"object","properties":{"project":{"type":"string","minLength":1,"maxLength":80},"kind":{"type":"string","enum":["message","command"]},"text":{"type":"string","minLength":1,"maxLength":8000}},"required":["project","kind","text"],"additionalProperties":false}
            """, true, async (viewer, args, ct) => await peers.SendAsync(viewer, context.Thread, turn,
                ProjectText(args, "project", 80), Text(args, "kind") == "command", ProjectText(args, "text", LivePeerBots.MaxTextChars), ct));
    }
}
