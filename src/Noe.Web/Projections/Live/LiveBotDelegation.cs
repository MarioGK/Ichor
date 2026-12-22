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
                // Work delegated after planning joins this request's mission instead of floating beside it.
                var mission = MissionKey(message.Value);
                var siblings = board.MissionSteps(workspace, source.Project, mission);
                CreateWorkItemRequest request = siblings.Count == 0 ? new(title, task)
                    : new(title, task, MissionId: mission, MissionTitle: siblings[0].MissionTitle,
                        StepOrder: siblings.Max(step => step.StepOrder) + 1);
                var changes = board.Create(viewer, source.Project, _ => [request], DelegationId(message, slot), thread);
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
            },
            async (title, steps, token) =>
            {
                var viewer = await live.ResolveControlActorAsync(source.Actor, thread, token)
                    ?? throw new LiveCommandException("delegation_unavailable", 403);
                token.ThrowIfCancellationRequested();
                var ids = steps.Select(step => step.Slot is { } slot ? DelegationId(message, slot) : LiveWorkspaceMutator.Id("work")).ToArray();
                var mission = MissionKey(message.Value);
                var changes = board.Create(viewer, source.Project, _ => steps.Select((step, index) =>
                    new CreateWorkItemRequest(step.Title, step.Goal, DependsOnWorkItemIds: step.After.Select(n => ids[n - 1]).ToArray(),
                        AutoSpawn: step.Slot is not null, MissionId: mission, MissionTitle: title, StepOrder: index + 1)),
                    expectedBot: thread, missionKey: mission, ids: ids);
                await NotifyAsync(workspace, changes, token);
                return changes.Select(change => change.Item).ToArray();
            });
    }

    private static string MissionKey(string command) => "mission-chat-" + command;

    // LiveWorkerHandoff reads the parent message and the slot (1 to 99) back from this ID.
    private static string DelegationId(CommandId message, int slot) => $"delegation-{message.Value}-{slot}";

    private sealed record DelegationSource(ProjectId Project, LiveControlActor Actor);
}

/// <summary>One planned step. A slot hands it to a worker; without one the bot does it. After holds 1-based step numbers.</summary>
internal sealed record PlannedStep(string Title, string Goal, IReadOnlyList<int> After, int? Slot);

public sealed class LiveBotDelegation
{
    /// <summary>Workers one bot turn may start, including those waiting for an earlier step.</summary>
    public const int MaxTasks = 16;
    public const int MaxSteps = 24;
    private readonly Func<string, IReadOnlyList<PlannedStep>, CancellationToken, Task<IReadOnlyList<WorkItemSummary>>>? _plan;
    private readonly Func<int, string, string, CancellationToken, Task<WorkItemSummary>> _start;
    private readonly Func<string, CancellationToken, Task<WorkItemSummary?>> _status;
    private readonly Func<ThreadId, CancellationToken, Task<bool>> _cancel;
    private int _attempts;

    internal LiveBotDelegation(Func<int, string, string, CancellationToken, Task<WorkItemSummary>> start,
        Func<string, CancellationToken, Task<WorkItemSummary?>> status,
        Func<ThreadId, CancellationToken, Task<bool>> cancel,
        Func<string, IReadOnlyList<PlannedStep>, CancellationToken, Task<IReadOnlyList<WorkItemSummary>>>? plan = null)
    {
        _plan = plan;
        _start = start;
        _status = status;
        _cancel = cancel;
    }

    public Task<WorkItemSummary?> StartAsync(string title, string task, CancellationToken ct)
    {
        int slot = Interlocked.Increment(ref _attempts);
        return slot <= MaxTasks ? StartCoreAsync(slot, title, task, ct) : Task.FromResult<WorkItemSummary?>(null);
    }

    /// <summary>
    /// Create a mission whose worker steps start together. A step with prerequisites starts when they are done,
    /// without another bot turn.
    /// </summary>
    internal async Task<IReadOnlyList<WorkItemSummary>> PlanAsync(string title,
        IReadOnlyList<(string Title, string Goal, IReadOnlyList<int> After, bool Worker)> steps, CancellationToken ct)
    {
        if (_plan is null) throw new LiveCommandException("delegation_unavailable", 403);
        if (steps.Count is 0 or > MaxSteps) throw new LiveCommandException("invalid_arguments");
        // Only earlier steps can be prerequisites, so a plan cannot contain a cycle.
        if (steps.Where((step, index) => step.After.Any(n => n < 1 || n > index)).Any())
            throw new LiveCommandException("invalid_step_order");
        int workers = steps.Count(step => step.Worker);
        int last = Interlocked.Add(ref _attempts, workers);
        if (last > MaxTasks)
        {
            Interlocked.Add(ref _attempts, -workers);
            throw new LiveCommandException("delegation_limit", 409);
        }
        int slot = last - workers;
        return await _plan(title, steps.Select(step =>
            new PlannedStep(step.Title, step.Goal, step.After, step.Worker ? ++slot : null)).ToArray(), ct);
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
