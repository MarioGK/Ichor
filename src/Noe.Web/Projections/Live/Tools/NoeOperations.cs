using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

public sealed record NoeToolContext(WorkspaceId Workspace, ProjectId Project, ThreadId Thread, bool AllowWrites,
    Func<CancellationToken, Task<ViewerContext?>> AuthorizeAsync, Func<CancellationToken, Task> RequireWriteAsync,
    LiveBotDelegation? Delegation = null, CommandId? Command = null);

public sealed record NoeOperation(string Name, string Description, string Schema, bool Writes,
    Func<ViewerContext, JsonElement, CancellationToken, Task<object?>> Run);

public sealed class LiveToolContextFactory(SqliteLiveWorkspaceStore store, LiveWorkspaceMutator live)
{
    public NoeToolContext? Open(WorkspaceId workspace, ThreadId thread, CommandId command, bool allowWrites,
        Func<CancellationToken, Task> requireWriteAsync, LiveBotDelegation? delegation) =>
        store.Read<NoeToolContext?>(db =>
        {
            if (db.Thread(thread.Value, workspace) is not { } current) return null;
            // Worker reports resume the original user's run in read-only mode.
            var author = db.Text("""
                SELECT original.author_id FROM app_messages m
                LEFT JOIN app_worker_resumes r ON r.report_id=m.message_id
                JOIN app_messages original ON original.message_id=coalesce(r.source_id,m.message_id)
                WHERE m.workspace_id=$0 AND m.thread_id=$1 AND m.message_id=$2
                  AND original.workspace_id=$0 AND original.thread_id=$1 AND original.role='user'
                  AND original.status='complete' AND original.kind!='aside'
                  AND (r.report_id IS NULL OR $3=0)
                """, workspace.Value, thread.Value, command.Value, allowWrites);
            if (string.IsNullOrWhiteSpace(author)) return null;
            var actor = new LiveControlActor(workspace, new(author));
            return new(workspace, current.Project, thread, allowWrites,
                ct => live.ResolveControlActorAsync(actor, thread, ct).AsTask(), requireWriteAsync, delegation, command);
        });
}

public sealed partial class NoeToolCatalog
{
    private IEnumerable<NoeOperation> Enumerate(NoeToolContext context)
    {
        foreach (var op in ProjectOperations(context)) yield return op;
        foreach (var op in SettingsOperations(context)) yield return op;
        foreach (var op in WorkflowOperations(context)) yield return op;
        foreach (var op in PeerOperations(context)) yield return op;
        if (context.Delegation is not { } delegation) yield break;
        const string taskId = """{"type":"object","properties":{"taskId":{"type":"string","minLength":1,"maxLength":256}},"required":["taskId"]}""";
        yield return new("delegate_task", "Start a worker in this project. It runs in the background. Its result comes from task_wait, or starts a new turn here if this turn has ended.",
            """{"type":"object","properties":{"title":{"type":"string","minLength":1,"maxLength":120},"task":{"type":"string","minLength":1,"maxLength":8000}},"required":["title","task"]}""",
            true, async (_, args, ct) => await delegation.StartAsync(Text(args, "title")!, Text(args, "task")!, ct) is { } item
                ? LiveBotDelegation.Describe(item, "Continue with other work. Call task_wait once when you need the result. If nothing depends on it, finish the turn.")
                : new { started = false, reason = $"This turn already started {LiveBotDelegation.MaxTasks} workers. Do the rest yourself or give a worker a larger task." });
        yield return new("task_wait", "Wait for delegated workers without using tokens. Returns their results when all have settled, or the first with any=true. " +
            "Returns early if the user sends a message. Omit taskIds to wait for every worker this turn started.",
            """{"type":"object","properties":{"taskIds":{"type":"array","maxItems":10,"items":{"type":"string","minLength":1,"maxLength":256}},"any":{"type":"boolean"}},"additionalProperties":false}""",
            false, async (_, args, ct) => await delegation.WaitAsync(
                args.TryGetProperty("taskIds", out var ids) ? [.. ids.EnumerateArray().Select(id => id.GetString()!)] : [],
                args.TryGetProperty("any", out var any) && any.GetBoolean(), ct));
        yield return new("task_status", "Read one delegated work item once, for example to answer a user's question. Never repeat it to wait. Use task_wait.", taskId, false,
            async (_, args, ct) =>
            {
                if (await delegation.StatusAsync(Text(args, "taskId")!, ct) is not { } item) return null;
                delegation.MarkRead(item);
                return LiveBotDelegation.Describe(item, LiveBotDelegation.IsPending(item) ? "Still running. Do not check again. Use task_wait." : null);
            });
        yield return new("task_cancel", "Stop a running delegated worker.", taskId, true,
            async (_, args, ct) => await delegation.CancelAsync(Text(args, "taskId")!, ct));
    }
}
