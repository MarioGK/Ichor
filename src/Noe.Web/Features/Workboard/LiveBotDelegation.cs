using System.Diagnostics;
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
            new(services.GetRequiredService<LiveWorkSignal>(),
                // A steer reaches this turn directly. Any other newer message waits for the turn to end.
                () => store.Read(db => db.Number("""
                    SELECT EXISTS(SELECT 1 FROM app_messages WHERE workspace_id=$0 AND thread_id=$1 AND role='user'
                      AND status='complete' AND kind NOT IN ('aside','steer')
                      AND seq > (SELECT seq FROM app_messages WHERE message_id=$2))
                    """, workspace.Value, thread.Value, message.Value) != 0),
                worker => store.Write(db => db.Execute("""
                    UPDATE app_worker_resumes SET claimed=2 WHERE worker_id=$1 AND claimed=0
                      AND report_id IN (SELECT message_id FROM app_messages WHERE thread_id=$0)
                    """, thread.Value, worker.Value))),
            board.Delegations(workspace, thread, message.Value),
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

    // LiveWorkerHandoff reads the parent message and the slot number back from this ID.
    private static string DelegationId(CommandId message, int slot) => $"delegation-{message.Value}-{slot}";

    private sealed record DelegationSource(ProjectId Project, LiveControlActor Actor);
}

/// <summary>One planned step. A slot hands it to a worker; without one the bot does it. After holds 1-based step numbers.</summary>
internal sealed record PlannedStep(string Title, string Goal, IReadOnlyList<int> After, int? Slot);

/// <summary>What a waiting turn needs: a wake-up, a check for newer messages and a receipt for results it has read.</summary>
internal sealed record LiveBotWait(LiveWorkSignal Signal, Func<bool> HasNewerMessage, Action<ThreadId> MarkRead);

public sealed class LiveBotDelegation
{
    private const int ResultChars = 4_000;
    private const int WaitResultChars = 16_000;

    // The wait holds a turn slot. Return now and then, so waiting bots can never keep every slot from their workers.
    private static readonly TimeSpan MaxWait = TimeSpan.FromMinutes(30);

    // Commits wake the wait. This only covers a change made outside this process or a lost membership.
    private static readonly TimeSpan Recheck = TimeSpan.FromMinutes(1);
    private readonly Func<string, IReadOnlyList<PlannedStep>, CancellationToken, Task<IReadOnlyList<WorkItemSummary>>>? _plan;
    private readonly Func<int, string, string, CancellationToken, Task<WorkItemSummary>> _start;
    private readonly Func<string, CancellationToken, Task<WorkItemSummary?>> _status;
    private readonly Func<ThreadId, CancellationToken, Task<bool>> _cancel;
    private readonly LiveBotWait? _wait;
    private readonly List<string> _started = [];
    private Func<bool> _hasSteering = static () => false;
    private int _attempts;

    internal LiveBotDelegation(Func<int, string, string, CancellationToken, Task<WorkItemSummary>> start,
        Func<string, CancellationToken, Task<WorkItemSummary?>> status,
        Func<ThreadId, CancellationToken, Task<bool>> cancel, LiveBotWait? wait = null,
        IReadOnlyList<(int Slot, string Id)>? started = null,
        Func<string, IReadOnlyList<PlannedStep>, CancellationToken, Task<IReadOnlyList<WorkItemSummary>>>? plan = null)
    {
        _plan = plan;
        foreach (var (slot, id) in started ?? [])
        {
            _started.Add(id);
            _attempts = Math.Max(_attempts, slot);
        }
        _start = start;
        _status = status;
        _cancel = cancel;
        _wait = wait;
    }

    public Task<WorkItemSummary> StartAsync(string title, string task, CancellationToken ct)
    {
        return StartCoreAsync(Interlocked.Increment(ref _attempts), title, task, ct);
    }

    /// <summary>
    /// Create a mission whose worker steps start together. A step with prerequisites starts when they are done,
    /// without another bot turn.
    /// </summary>
    internal async Task<IReadOnlyList<WorkItemSummary>> PlanAsync(string title,
        IReadOnlyList<(string Title, string Goal, IReadOnlyList<int> After, bool Worker)> steps, CancellationToken ct)
    {
        if (_plan is null) throw new LiveCommandException("delegation_unavailable", 403);
        if (steps.Count == 0) throw new LiveCommandException("invalid_arguments");
        // Only earlier steps can be prerequisites, so a plan cannot contain a cycle.
        if (steps.Where((step, index) => step.After.Any(n => n < 1 || n > index)).Any())
            throw new LiveCommandException("invalid_step_order");
        int workers = steps.Count(step => step.Worker);
        int slot = Interlocked.Add(ref _attempts, workers) - workers;
        var items = await _plan(title, steps.Select(step =>
            new PlannedStep(step.Title, step.Goal, step.After, step.Worker ? ++slot : null)).ToArray(), ct);
        lock (_started)
            _started.AddRange(items.Where(item => item.WorkItemId.StartsWith("delegation-", StringComparison.Ordinal))
                .Select(item => item.WorkItemId).Except(_started, StringComparer.Ordinal).ToArray());
        return items;
    }

    private async Task<WorkItemSummary> StartCoreAsync(int slot, string title, string task, CancellationToken ct)
    {
        try
        {
            var item = await _start(slot, title, task, ct);
            lock (_started) _started.Add(item.WorkItemId);
            return item;
        }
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

    /// <summary>Let the engine end a wait when the user steers the running turn.</summary>
    public void AttachSteering(Func<bool> hasSteering) => _hasSteering = hasSteering;

    /// <summary>Re-check a running wait now.</summary>
    public void Wake() => _wait?.Signal.Pulse();

    /// <summary>
    /// Block until every task settles, or the first one when <paramref name="any"/> is set. A user message ends the
    /// wait early. Without IDs it covers the tasks this turn started. The model is not called while this waits.
    /// </summary>
    internal async Task<object> WaitAsync(IReadOnlyList<string> ids, bool any, CancellationToken ct)
    {
        if (ids.Count == 0) lock (_started) ids = [.. _started];
        if (_wait is null || ids.Count == 0) return new { outcome = "nothing_to_wait_for" };
        long started = Stopwatch.GetTimestamp();
        while (true)
        {
            var change = _wait.Signal.Next;
            List<WorkItemSummary> items = [];
            foreach (var id in ids.Distinct(StringComparer.Ordinal))
            {
                if (await StatusAsync(id, ct) is not { } item) return new { outcome = "unknown_task", taskId = id };
                items.Add(item);
            }

            int pending = items.Count(IsPending);
            var (outcome, next) = pending == 0 || any && pending < items.Count ? ("settled", null)
                : items.All(item => item.Status != WorkItemStatus.Running) && await IsStuckAsync(items, ct)
                    ? ("blocked", "The remaining steps wait for a step that has not succeeded. Fix or finish that step first.")
                : _hasSteering() ? ("user_message", "The user sent a message to this turn. Handle it, then wait again if you still need these results.")
                : _wait.HasNewerMessage() ? ("user_message", "The user sent a new message. Finish this turn now so it can start. Results that arrive later start a turn here.")
                : Stopwatch.GetElapsedTime(started) >= MaxWait ? ("still_running", "Wait again, or cancel a stuck worker with task_cancel.")
                : ((string?)null, (string?)null);
            if (outcome is not null)
            {
                foreach (var item in items) MarkRead(item);
                return new { outcome, next, tasks = items.Select(item => Describe(item, limit: Math.Min(ResultChars, WaitResultChars / items.Count))) };
            }
            try { await change.WaitAsync(Recheck, ct); }
            catch (TimeoutException) { }
        }
    }

    /// <summary>Nothing runs and every queued step waits for a step that failed or that the bot does itself.</summary>
    private async Task<bool> IsStuckAsync(IEnumerable<WorkItemSummary> items, CancellationToken ct)
    {
        foreach (var item in items.Where(item => item.Status == WorkItemStatus.Queued))
        {
            bool waits = false;
            foreach (var id in item.DependsOnWorkItemIds ?? [])
            {
                if (await StatusAsync(id, ct) is { Status: WorkItemStatus.Running }) return false;
                waits |= await StatusAsync(id, ct) is not { Status: WorkItemStatus.Done };
            }
            if (!waits) return false; // It is about to start.
        }
        return true;
    }

    /// <summary>Block until <paramref name="done"/>, a user message or the limit. The model is not called while this waits.</summary>
    internal async Task WaitUntilAsync(Func<bool> done, TimeSpan limit, CancellationToken ct)
    {
        if (_wait is null) return;
        long started = Stopwatch.GetTimestamp();
        while (true)
        {
            var change = _wait.Signal.Next;
            var left = limit - Stopwatch.GetElapsedTime(started);
            if (done() || _hasSteering() || _wait.HasNewerMessage() || left <= TimeSpan.Zero) return;
            try { await change.WaitAsync(left < Recheck ? left : Recheck, ct); }
            catch (TimeoutException) { }
        }
    }

    /// <summary>The bot has seen this result, so it must not start another turn.</summary>
    internal void MarkRead(WorkItemSummary item)
    {
        if (!IsPending(item) && item.WorkerThreadId is { } worker) _wait?.MarkRead(worker);
    }

    internal static bool IsPending(WorkItemSummary item) => item.Status is WorkItemStatus.Queued or WorkItemStatus.Running;

    /// <summary>Only what the bot needs. It wrote the assignment itself, so do not send that back.</summary>
    internal static object Describe(WorkItemSummary item, string? next = null, int limit = ResultChars) => new
    {
        taskId = item.WorkItemId,
        title = item.Title,
        status = item.Status.ToString(),
        approvalReason = item.ApprovalReason,
        result = item.ProofSummary is { } text && text.Length > limit ? text[..limit] + "…" : item.ProofSummary,
        next
    };
}
