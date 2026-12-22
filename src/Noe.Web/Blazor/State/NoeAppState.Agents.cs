using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    /// <summary>Progress events arrive in bursts; the list reloads once per burst.</summary>
    private static readonly TimeSpan AgentReloadDelay = TimeSpan.FromMilliseconds(400);

    private int _agentReload;

    /// <summary>Every agent in the viewer's visible projects, newest first.</summary>
    public IReadOnlyList<NoeAgent> Agents { get; private set; } = [];

    public int WorkingAgentCount => Agents.Count(static a => a.State == NoeAgentState.Working);

    public NoeAgent? FindAgent(string? threadId) => threadId is null ? null
        : Agents.FirstOrDefault(a => string.Equals(a.ThreadId.Value, threadId, StringComparison.Ordinal));

    /// <summary>False for viewers with read-only access.</summary>
    public bool CanRunAgents => Viewer is { Role: WorkspaceRole.Owner or WorkspaceRole.Collaborator };

    public async Task ReloadAgentsAsync(CancellationToken ct = default)
    {
        if (_disposed || Viewer is not { } viewer)
            return;
        try
        {
            var agents = await ReadAgentsAsync(viewer, ct).ConfigureAwait(false);
            lock (_gate)
            {
                if (viewer != Viewer || _disposed)
                    return;
                Agents = agents;
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // The list keeps its last state; the next event or navigation loads it again.
            _logger.LogWarning(ex, "Loading agents failed.");
            return;
        }

        Notify(NoeStateArea.Agents);
    }

    private async Task<IReadOnlyList<NoeAgent>> ReadAgentsAsync(ViewerContext viewer, CancellationToken ct)
    {
        var projects = Projects;
        var service = Svc<INoeProjectThreadTreeService>();
        if (service is LiveProjectThreadTreeService live)
        {
            var visible = projects.ToDictionary(static p => p.ProjectId);
            var rows = live.GetAgents(viewer);
            var titles = rows.ToDictionary(static r => r.ThreadId, static r => r.Title);
            return [.. rows.Where(r => visible.ContainsKey(r.ProjectId)).Select(r => NoeAgent.From(r, visible[r.ProjectId],
                r.ParentThreadId is { } parent ? titles.GetValueOrDefault(parent) : null))];
        }

        var agents = new List<NoeAgent>();
        foreach (var project in projects)
        {
            if (service is null)
            {
                if (Svc<INoeRichProjectionReader>() is SeededNoeProjectionReader demo)
                    agents.AddRange(demo.DemoWorkers(project).Select(n => NoeAgent.From(n, project, null)));
            }
            else if (await service.GetTreeAsync(viewer, project.ProjectId, ct).ConfigureAwait(false) is { } tree)
            {
                foreach (var root in tree.Roots)
                    Add(root, project);
            }
        }

        return [.. agents.OrderByDescending(static a => a.UpdatedAt)];

        void Add(ProjectThreadTreeNode parent, ProjectBotSummary project)
        {
            foreach (var child in parent.Children)
            {
                agents.Add(NoeAgent.From(child, project, parent.Kind == ThreadKind.Bot ? null : parent.Title));
                Add(child, project);
            }
        }
    }

    private void QueueAgentReload()
    {
        if (_disposed || Interlocked.Exchange(ref _agentReload, 1) != 0)
            return;
        _ = RunAsync();

        async Task RunAsync()
        {
            try
            {
                await Task.Delay(AgentReloadDelay, _lifetime.Token).ConfigureAwait(false);
                Volatile.Write(ref _agentReload, 0);
                await ReloadAgentsAsync(_lifetime.Token).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
            {
            }
        }
    }

    /// <summary>Starts an agent in <paramref name="project"/>, under the bot or under another agent.</summary>
    public async Task<(ThreadId? Thread, string? Error)> StartAgentAsync(
        ProjectId project, string title, string? prompt, ThreadId? parent = null, CancellationToken ct = default)
    {
        if (Viewer is not { } viewer || Svc<INoeProjectThreadTreeService>() is not { } service)
            return (null, "Agents need a live workspace. This is a demo.");
        try
        {
            var created = await service.SpawnChildThreadAsync(viewer, project,
                new SpawnProjectThreadRequest(title, parent, ThreadKind.Subagent, string.IsNullOrWhiteSpace(prompt) ? null : prompt.Trim()), ct).ConfigureAwait(false);
            if (created is null)
                return (null, "This project is no longer available.");
            await ReloadAgentsAsync(ct).ConfigureAwait(false);
            return (created.ThreadId, null);
        }
        catch (LiveCommandException ex)
        {
            return (null, ex.Message == "forbidden" ? "You need collaborator access to start agents." : ex.Message);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Starting an agent failed.");
            return (null, "The agent could not start. Try again.");
        }
    }

    /// <summary>Sends a message to an agent. A running agent receives it in its current turn.</summary>
    public async Task<string?> SendToAgentAsync(NoeAgent agent, string text, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(agent);
        text = text.Trim();
        if (text.Length == 0)
            return "Type a message first.";
        if (Viewer is not { } viewer || !await CanControlAsync(viewer, ct).ConfigureAwait(false))
            return "You need collaborator access to message agents.";
        if (Svc<LiveWorkspaceMutator>() is not { } live || Svc<LiveDispatch>() is not { } dispatch
            || Svc<INoeLiveChatDispatcher>() is not { } dispatcher)
            return "Agents need a live workspace. This is a demo.";
        try
        {
            if (!await LiveDispatch.ReadyAsync(dispatcher, viewer.WorkspaceId, ct).ConfigureAwait(false))
                return "No model is ready for this workspace. Check Settings → Models.";
            var id = "msg-" + Guid.CreateVersion7().ToString("N");
            var mode = dispatcher.HasActiveRun(viewer.WorkspaceId, agent.ThreadId) ? "steer" : "send";
            var posted = live.Post(viewer, agent.ThreadId.Value, id, id, mode, text, false, null, [], true, new LiveTurnOptions());
            if (Svc<NoeStreamPublisher>() is { } publisher)
            {
                try
                {
                    await LiveTranscriptRecorder.PublishMessageAsync(publisher, posted.Thread,
                        new(agent.ThreadId.Value, posted.BlockId, posted.Seq, "user", viewer.DisplayName, posted.Text,
                            posted.At, agent.ProjectSlug, ClientCommandId: id), ct).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    // The message is stored; a failed notification must not stop its delivery.
                    _logger.LogWarning(ex, "Could not publish agent message {BlockId}.", posted.BlockId);
                }
            }

            if (posted.Thread.Holder is null)
                await dispatch.SubmitAsync(agent.ThreadId.Value, posted.BlockId, ct).ConfigureAwait(false);
            QueueAgentReload();
            return null;
        }
        catch (LiveCommandException ex)
        {
            return ex.Message == "taken_over" ? "Someone else has taken over this thread." : "The agent did not accept the message.";
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Messaging an agent failed.");
            return "Sending failed. Your text is still here.";
        }
    }

    public async Task<bool> StopAgentAsync(NoeAgent agent, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(agent);
        if (Viewer is not { } viewer || !await CanControlAsync(viewer, ct).ConfigureAwait(false)
            || Svc<INoeLiveChatDispatcher>() is not { } dispatcher)
        {
            ShowToast("info", "Not connected", "Stopping an agent needs a live workspace.");
            return false;
        }

        try
        {
            var stopped = await dispatcher.ControlThreadAsync(new(viewer.WorkspaceId, viewer.UserId), agent.ThreadId.Value, "interrupt", null, ct).ConfigureAwait(false);
            ShowToast(stopped ? "success" : "warning", stopped ? "Agent stopped" : "Nothing to stop", stopped ? agent.Title : "This agent is not running right now.");
            QueueAgentReload();
            return stopped;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Stopping an agent failed.");
            ShowToast("error", "The agent did not stop", "Try again in a moment.");
            return false;
        }
    }

    /// <summary>Roles can change while a page stays open, so check again before a command reaches an agent.</summary>
    private async Task<bool> CanControlAsync(ViewerContext viewer, CancellationToken ct)
    {
        if (viewer.Role == WorkspaceRole.Viewer)
            return false;
        if (Svc<NoeCircuitContext>() is not { } circuit)
            return true;
        var current = await circuit.RefreshAndValidateAsync(ct).ConfigureAwait(false);
        return current is not null && current.WorkspaceId == viewer.WorkspaceId && current.UserId == viewer.UserId
            && current.Role != WorkspaceRole.Viewer && Viewer == viewer;
    }
}
