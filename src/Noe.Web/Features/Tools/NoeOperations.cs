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
    private const string EmptyObjectSchema = """{"type":"object","additionalProperties":false}""";

    private sealed class OperationDescriptor
    {
        public string Name { get; }
        public string Description { get; }
        public JsonElement Schema { get; }
        public string ExplainJson { get; }
        public bool Writes { get; }
        public Func<IServiceProvider, NoeToolContext, bool> IsAvailable { get; }
        public Func<IServiceProvider, NoeToolContext, ViewerContext, JsonElement, CancellationToken, Task<object?>> Run { get; }

        public OperationDescriptor(
            string name,
            string description,
            string schemaJson,
            bool writes,
            Func<IServiceProvider, NoeToolContext, bool> isAvailable,
            Func<IServiceProvider, NoeToolContext, ViewerContext, JsonElement, CancellationToken, Task<object?>> run)
        {
            Name = name;
            Description = description;
            using var doc = JsonDocument.Parse(schemaJson);
            Schema = doc.RootElement.Clone();
            Writes = writes;
            IsAvailable = isAvailable;
            Run = run;
            ExplainJson = JsonSerializer.Serialize(new { Name, Description, Writes, inputSchema = Schema }, Json);
        }
    }

    private static bool AlwaysAvailable(IServiceProvider _, NoeToolContext __) => true;

    private static bool HasDelegation(IServiceProvider _, NoeToolContext context) => context.Delegation is not null;

    private static OperationDescriptor[] BuildAllOperations()
    {
        List<OperationDescriptor> ops = [];
        ops.AddRange(CreateProjectOperations());
        ops.AddRange(CreateSettingsOperations());
        ops.AddRange(CreateWorkflowOperations());
        ops.AddRange(CreateRoutineOperations());
        ops.AddRange(CreatePeerOperations());
        ops.AddRange(CreateDelegationOperations());
        ops.AddRange(CreateUserOperations());
        ops.Sort(static (a, b) => string.CompareOrdinal(a.Name, b.Name));
        return [.. ops];
    }

    private static IEnumerable<OperationDescriptor> CreateDelegationOperations()
    {
        const string taskId = """{"type":"object","properties":{"taskId":{"type":"string","minLength":1,"maxLength":256}},"required":["taskId"]}""";
        yield return new("delegate_task", "Start a worker in this project. It runs in the background. Its result comes from task_wait, or starts a new turn here if this turn has ended.",
            """{"type":"object","properties":{"title":{"type":"string","minLength":1,"maxLength":120},"task":{"type":"string","minLength":1,"maxLength":8000}},"required":["title","task"]}""",
            true, HasDelegation,
            static async (_, context, _, args, ct) => LiveBotDelegation.Describe(
                await context.Delegation!.StartAsync(Text(args, "title")!, Text(args, "task")!, ct),
                "Continue with other work. Call task_wait once when you need the result. If nothing depends on it, finish the turn."));
        yield return new("task_wait", "Wait for delegated workers without using tokens. Returns their results when all have settled, or the first with any=true. " +
            "Returns early if the user sends a message. Omit taskIds to wait for every worker this turn started.",
            """{"type":"object","properties":{"taskIds":{"type":"array","items":{"type":"string","minLength":1,"maxLength":256}},"any":{"type":"boolean"}},"additionalProperties":false}""",
            false, HasDelegation,
            static async (_, context, _, args, ct) => await context.Delegation!.WaitAsync(
                args.TryGetProperty("taskIds", out var ids) ? [.. ids.EnumerateArray().Select(id => id.GetString()!)] : [],
                args.TryGetProperty("any", out var any) && any.GetBoolean(), ct));
        yield return new("task_status", "Read one delegated work item once, for example to answer a user's question. Never repeat it to wait. Use task_wait.", taskId, false, HasDelegation,
            static async (_, context, _, args, ct) =>
            {
                if (await context.Delegation!.StatusAsync(Text(args, "taskId")!, ct) is not { } item) return null;
                context.Delegation.MarkRead(item);
                return LiveBotDelegation.Describe(item, LiveBotDelegation.IsPending(item) ? "Still running. Do not check again. Use task_wait." : null);
            });
        yield return new("task_cancel", "Stop a running delegated worker.", taskId, true, HasDelegation,
            static async (_, context, _, args, ct) => await context.Delegation!.CancelAsync(Text(args, "taskId")!, ct));
    }
}
