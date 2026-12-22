using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    public async Task ReloadWorkboardAsync(CancellationToken ct = default)
    {
        var generation = Volatile.Read(ref _loadGeneration);
        if (Viewer is not { } viewer || FocusedProject is not { } project || Svc<INoeWorkboardService>() is not { } workboard)
            return;

        var load = Interlocked.Increment(ref _workboardLoad);
        try
        {
            var snapshot = await workboard.GetWorkboardAsync(viewer, project.ProjectId, ct).ConfigureAwait(false);
            lock (_gate)
            {
                if (generation != _loadGeneration || load != _workboardLoad || project != FocusedProject || _disposed)
                    return;
                Workboard = snapshot;
                Checklist = NoeMissionChecklist.Build(snapshot);
            }
            Notify(NoeStateArea.Workboard);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading the workboard failed.");
        }
    }

    private void SetWorkboard(WorkboardSnapshot? snapshot)
    {
        Workboard = snapshot;
        Checklist = NoeMissionChecklist.Build(snapshot);
        Notify(NoeStateArea.Workboard);
    }

    /// <summary>Directly installs a workboard snapshot (tests, prerender handoff).</summary>
    public void ApplyWorkboard(WorkboardSnapshot? snapshot) => SetWorkboard(snapshot);

    private async Task TriageMissionIfDetectedAsync(
        ViewerContext viewer,
        ProjectBotSummary project,
        string prompt,
        bool? autoTriage,
        string entryId,
        CancellationToken ct)
    {
        if (Svc<INoeWorkboardService>() is not { } workboard)
            return;
        if (DetectMissionPrompt(prompt, autoTriage) is not { } missionPrompt)
            return;

        try
        {
            if (workboard is WorkboardOrchestrationService orchestration && Svc<LiveWorkspaceMutator>() is not null)
                await orchestration.EnsureChatMissionAsync(viewer, project.ProjectId, project.BotThreadId,
                    entryId, missionPrompt, ct, autoSpawn: true).ConfigureAwait(false);
            else
                await workboard.TriageBrainDumpAsync(viewer, project.ProjectId, missionPrompt, ct).ConfigureAwait(false);
            await ReloadWorkboardAsync(ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Automatic mission triage failed for {Entry}.", entryId);
        }
    }

    public async Task<bool> ApproveWorkItemAsync(string workItemId, CancellationToken ct = default)
    {
        if (Viewer is not { } viewer || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var requestId = new RequestId("req-" + workItemId);
        if (Svc<INoeNeedsYouResponder>() is { } responder)
        {
            bool approved;
            try
            {
                approved = await responder.AnswerAsync(viewer, requestId, "approve", ct).ConfigureAwait(false);
            }
            catch (LiveCommandException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Approval failed", FormatWorkItemError(ex.Message));
                return false;
            }
            catch (InvalidOperationException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Approval failed", ex.Message);
                return false;
            }

            if (approved)
            {
                MarkNeedsYouResolvedLocally(requestId);
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                var after = Workboard?.Items.FirstOrDefault(i => i.WorkItemId == workItemId);
                if (after is not null && after.Status != WorkItemStatus.NeedsYou)
                    return true;
            }
        }
        else if (Svc<LiveWorkspaceMutator>() is { } mutator && Svc<SqliteLiveWorkspaceStore>() is { } store)
        {
            try
            {
                if (LiveNeedsYouResponderAdapter.FindOpenRequest(store, viewer.WorkspaceId, requestId) is { } pending)
                {
                    mutator.Resolve(viewer, pending, "approve", "Approved.", busy: false, configured: false);
                    MarkNeedsYouResolvedLocally(requestId);
                }
            }
            catch (LiveCommandException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Approval failed", FormatWorkItemError(ex.Message));
                return false;
            }
            catch (InvalidOperationException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Approval failed", ex.Message);
                return false;
            }
        }

        return await UpdateWorkItemStatusAsync(workItemId, WorkItemStatus.Queued, ct).ConfigureAwait(false);
    }

    /// <summary>Hand a planned step to a worker, or retry a failed one with a fresh worker.</summary>
    public async Task<bool> StartWorkItemAsync(string workItemId, CancellationToken ct = default)
    {
        if (Viewer is not { } viewer || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var started = false;
        string? error = null;
        try
        {
            started = await workboard.SpawnWorkerForWorkItemAsync(viewer, workItemId, ct).ConfigureAwait(false)
                is { Status: WorkItemStatus.Running };
        }
        catch (LiveCommandException ex) { error = FormatWorkItemError(ex.Message); }
        catch (InvalidOperationException ex) { error = ex.Message; }

        await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
        if (error is not null)
            ShowToast("error", "Could not start worker", error);
        return started;
    }

    public Task<bool> SetWorkItemDoneAsync(string workItemId, bool done, CancellationToken ct = default) =>
        UpdateWorkItemStatusAsync(workItemId, done ? WorkItemStatus.Done : WorkItemStatus.Inbox, ct);

    private async Task<bool> UpdateWorkItemStatusAsync(string workItemId, WorkItemStatus status, CancellationToken ct)
    {
        if (Viewer is not { } viewer || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var current = Workboard?.Items.FirstOrDefault(i => i.WorkItemId == workItemId);
        WorkItemSummary? updated;
        try
        {
            updated = await workboard.UpdateWorkItemAsync(viewer, workItemId,
                new UpdateWorkItemRequest(Status: status, ExpectedRevision: current?.Revision), ct).ConfigureAwait(false);
        }
        catch (InvalidOperationException ex) when (ex.Message.Contains("revision", StringComparison.OrdinalIgnoreCase))
        {
            await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
            ShowToast("info", "Checklist updated in background — refreshed.", null);
            return false;
        }
        catch (LiveCommandException ex)
        {
            await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
            ShowToast("error", "Checklist update failed", FormatWorkItemError(ex.Message));
            return false;
        }
        catch (InvalidOperationException ex)
        {
            await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
            ShowToast("error", "Checklist update failed", ex.Message);
            return false;
        }

        if (updated is not null && status == WorkItemStatus.Queued)
        {
            try
            {
                await workboard.SpawnWorkerForWorkItemAsync(viewer, workItemId, ct).ConfigureAwait(false);
            }
            catch (LiveCommandException ex) when (string.Equals(ex.Message, "dependencies_pending", StringComparison.Ordinal))
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("info", "Work item queued", "Waiting for prerequisite steps to complete.");
                return true;
            }
            catch (LiveCommandException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Could not start worker", FormatWorkItemError(ex.Message));
                return false;
            }
            catch (InvalidOperationException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Could not start worker", ex.Message);
                return false;
            }
        }

        await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
        return updated is not null;
    }

    private async Task RefreshWorkboardAfterMutationAsync(ViewerContext viewer, INoeWorkboardService workboard, CancellationToken ct)
    {
        if (FocusedProject is not null)
        {
            await ReloadWorkboardAsync(ct).ConfigureAwait(false);
            return;
        }

        if (Workboard?.ProjectId is not { } projectId)
            return;

        try
        {
            if (await workboard.GetWorkboardAsync(viewer, projectId, ct).ConfigureAwait(false) is { } snapshot)
                SetWorkboard(snapshot);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Refreshing workboard snapshot failed.");
        }
    }

    private static string FormatWorkItemError(string code) => code switch
    {
        "approval_required" => "This step still requires approval before it can run.",
        "dependencies_pending" => "Prerequisite steps must finish first.",
        "forbidden" => "You need collaborator or owner access to update the checklist.",
        "required_mission_step" => "Required mission steps cannot be archived.",
        "worker_scope_managed" => "This step is already managed by an active worker.",
        "claimed_by_other" => "This approval request is currently claimed by another teammate.",
        "stale_revision" => "This item changed in the background. Please try again.",
        _ => code
    };

    public async Task<ProjectRepoSummary?> AttachRepositoryAsync(AttachProjectRepoRequest request, CancellationToken ct = default)
    {
        if (Viewer is null || FocusedProject is null || Svc<INoeWorkboardService>() is not { } workboard)
            return null;

        var repo = await workboard.AttachRepositoryAsync(Viewer, FocusedProject.ProjectId, request, ct).ConfigureAwait(false);
        await ReloadWorkboardAsync(ct).ConfigureAwait(false);
        ShowToast("success", "Repository attached", repo.Alias);
        return repo;
    }

    public async Task<bool> RemoveRepositoryAsync(string repoId, CancellationToken ct = default)
    {
        if (Viewer is null || FocusedProject is null || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var ok = await workboard.RemoveRepositoryAsync(Viewer, FocusedProject.ProjectId, repoId, ct).ConfigureAwait(false);
        await ReloadWorkboardAsync(ct).ConfigureAwait(false);
        return ok;
    }
}
