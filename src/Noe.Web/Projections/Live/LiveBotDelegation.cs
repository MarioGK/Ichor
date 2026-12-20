using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

public sealed partial class WorkboardOrchestrationService
{
    public async Task<LiveBotDelegation?> OpenBotDelegationAsync(WorkspaceId workspace, ThreadId thread,
        CommandId message, CancellationToken ct)
    {
        if (services.GetService<SqliteLiveWorkspaceStore>() is not { } store ||
            services.GetService<LiveWorkspaceMutator>() is not { } live)
            return null;
        var source = store.Read<DelegationSource?>(db =>
        {
            if (db.Thread(thread.Value, workspace) is not { Kind: ThreadKind.Bot, Holder: null } bot)
                return null;
            string? author = db.Text("""
                SELECT author_id FROM app_messages WHERE workspace_id=$0 AND thread_id=$1 AND message_id=$2
                AND role='user' AND status='complete' AND kind!='aside'
                """, workspace.Value, thread.Value, message.Value);
            return string.IsNullOrWhiteSpace(author) ? null : new DelegationSource(bot.Project, new(workspace, new(author)));
        });
        if (source is null || await live.ResolveControlActorAsync(source.Actor, thread, ct) is null)
            return null;

        return new(
            async (slot, title, task, token) =>
            {
                var viewer = await live.ResolveControlActorAsync(source.Actor, thread, token)
                    ?? throw new LiveCommandException("delegation_unavailable", 403);
                token.ThrowIfCancellationRequested();
                var changes = board.Create(viewer, source.Project, _ => [new(title, task)],
                    $"delegation-{message.Value}-{slot}", thread);
                await NotifyAsync(workspace, changes, token);
                return changes.Single().Item;
            },
            async (id, token) =>
            {
                if (await live.ResolveControlActorAsync(source.Actor, thread, token) is null)
                    throw new LiveCommandException("delegation_unavailable", 403);
                return id.StartsWith("delegation-", StringComparison.Ordinal)
                    ? board.FindDelegation(workspace, source.Project, thread, id)
                    : null;
            },
            async (worker, token) =>
            {
                var dispatcher = services.GetService<INoeLiveChatDispatcher>();
                return dispatcher is not null &&
                    await dispatcher.ControlThreadAsync(source.Actor, worker.Value, "cancel", null, token);
            });
    }

    private sealed record DelegationSource(ProjectId Project, LiveControlActor Actor);
}

public sealed class LiveBotDelegation
{
    public const int MaxTasks = 3;
    private readonly Func<int, string, string, CancellationToken, Task<WorkItemSummary>> _start;
    private readonly Func<string, CancellationToken, Task<WorkItemSummary?>> _status;
    private readonly Func<ThreadId, CancellationToken, Task<bool>> _cancel;
    private int _attempts;

    internal LiveBotDelegation(Func<int, string, string, CancellationToken, Task<WorkItemSummary>> start,
        Func<string, CancellationToken, Task<WorkItemSummary?>> status,
        Func<ThreadId, CancellationToken, Task<bool>> cancel)
    {
        _start = start;
        _status = status;
        _cancel = cancel;
    }

    public Task<WorkItemSummary?> StartAsync(string title, string task, CancellationToken ct)
    {
        int slot = Interlocked.Increment(ref _attempts);
        return slot <= MaxTasks ? StartCoreAsync(slot, title, task, ct) : Task.FromResult<WorkItemSummary?>(null);
    }

    private async Task<WorkItemSummary?> StartCoreAsync(int slot, string title, string task, CancellationToken ct)
    {
        try { return await _start(slot, title, task, ct); }
        catch (LiveCommandException ex) { throw new InvalidOperationException(ex.Message, ex); }
    }

    public async Task<bool> CancelAsync(string id, CancellationToken ct)
    {
        // Resolve the worker from the authorized board. Never accept a thread ID from a tool call.
        var item = await StatusAsync(id, ct);
        return item is { Status: WorkItemStatus.Running, WorkerThreadId: { } worker }
            && await _cancel(worker, ct);
    }

    public async Task<WorkItemSummary?> StatusAsync(string id, CancellationToken ct)
    {
        try { return await _status(id, ct); }
        catch (LiveCommandException ex) { throw new InvalidOperationException(ex.Message, ex); }
    }
}
