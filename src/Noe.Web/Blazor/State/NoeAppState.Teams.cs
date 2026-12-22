using Microsoft.AspNetCore.Components;
using Microsoft.Extensions.Logging;
using Microsoft.JSInterop;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    private void SetCatalogLocked(TeamModelCatalogSnapshot? catalog)
    {
        Catalog = catalog;
        _catalogLoadedAt = catalog is null ? default : _time.GetUtcNow();
    }

    private bool IsCatalogFreshFor(WorkspaceId workspaceId, out TeamModelCatalogSnapshot? catalog)
    {
        lock (_gate)
        {
            catalog = Catalog;
            return catalog is not null
                && catalog.TeamId == workspaceId
                && _catalogLoadedAt != default
                && _time.GetUtcNow() - _catalogLoadedAt < CatalogFreshnessWindow;
        }
    }

    private async Task LoadTeamsAsync(CancellationToken ct)
    {
        if (Viewer is not { } viewer)
            return;
        if (Svc<INoeTeamSubscriptionService>() is not { } teams)
        {
            if (Svc<ISeededDemoMutator>() is not null && Svc<LiveWorkspaceMutator>() is null)
            {
                lock (_gate)
                    SetCatalogLocked(DemoCatalog(viewer.WorkspaceId));
            }
            return;
        }

        try
        {
            var list = await teams.ListMyTeamsAsync(viewer, ct).ConfigureAwait(false);
            var catalog = await teams.GetTeamCatalogAsync(viewer, ct).ConfigureAwait(false);
            lock (_gate)
            {
                if (viewer != Viewer)
                    return;
                Teams = list;
                SetCatalogLocked(catalog);
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading teams failed.");
        }
    }

    public async Task SwitchTeamAsync(WorkspaceId teamId, CancellationToken ct = default)
    {
        if (_switchingTeam || Viewer is not { } viewer || viewer.WorkspaceId == teamId)
            return;

        var team = Teams.FirstOrDefault(t => t.TeamId == teamId);
        if (team is null)
            return;

        _switchingTeam = true;
        var persisted = false;
        try
        {
            var next = viewer with { WorkspaceId = teamId, Role = team.MyRole };
            var demo = IsDemo;
            if (!demo)
            {
                // Only a browser request can install the HttpOnly workspace cookie for the next circuit.
                if (Svc<IJSRuntime>() is { } js)
                {
                    await using var ui = await js.InvokeAsync<IJSObjectReference>("import", ct, "/js/noe-ui.js");
                    persisted = await ui.InvokeAsync<bool>("switchWorkspace", ct, teamId.Value);
                    if (!persisted)
                    {
                        ShowToast("error", "Workspace not switched", "Could not save the selected workspace.");
                        return;
                    }
                }

                var accessor = Svc<INoeBlazorViewerAccessor>() as NoeCircuitViewerAccessor ?? Svc<NoeCircuitViewerAccessor>();
                if (accessor is not null)
                {
                    var validated = await accessor.SwitchWorkspaceAsync(teamId, ct);
                    if (validated is null || validated.WorkspaceId != teamId)
                    {
                        ShowToast("error", "Workspace not switched", "The workspace could not be verified.");
                        return;
                    }
                    next = validated;
                }
            }

            await WriteUiStateAsync();
            await StopRealtimeAsync();
            lock (_gate)
            {
                ++_loadGeneration;
                ResetProject();
                Viewer = next;
                Sidebar = null;
                SetCatalogLocked(null);
                NeedsYouCount = 0;
                Agents = [];
                _digests.Clear();
                _projectIcons.Clear();
                _projectIconLoads.Clear();
                Teams = [.. Teams.Select(t => t with { IsCurrent = t.TeamId == teamId })];
                LastProjectSlug = null;
            }
            RestoreWorkspaceUiState(next);
            Notify(NoeStateArea.Navigation);
            await LoadTeamsAsync(ct);
            Teams = [.. Teams.Select(t => t with { IsCurrent = t.TeamId == teamId })];
            await LoadShellAsync(ct);
            await ReloadAgentsAsync(ct);
            StartRealtime();
            ShowToast("success", "Switched workspace", team.Name);
            Notify(NoeStateArea.Teams);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Switching teams failed.");
            ShowToast("error", "Workspace not switched", "Check your connection and try again.");
        }
        finally
        {
            _switchingTeam = false;
            if (persisted)
                Svc<NavigationManager>()?.NavigateTo("/", forceLoad: true);
        }
    }

    /// <summary>Creates a workspace and switches to it; <see langword="null"/> when it could not be created.</summary>
    public async Task<TeamSummaryDto?> CreateTeamAsync(string name, CancellationToken ct = default)
    {
        if (Viewer is null || string.IsNullOrWhiteSpace(name) || Svc<INoeTeamSubscriptionService>() is not { } teams)
            return null;

        TeamSummaryDto team;
        try
        {
            team = await teams.CreateTeamAsync(Viewer, new CreateTeamRequest(name.Trim()), ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Creating a team failed.");
            return null;
        }

        Teams = [.. Teams, team];
        IsNewWorkspaceOpen = false;
        Notify(NoeStateArea.Teams);
        Notify(NoeStateArea.Shell);
        await SwitchTeamAsync(team.TeamId, ct).ConfigureAwait(false);
        return team;
    }

    public async Task RefreshCatalogAsync(CancellationToken ct = default)
    {
        await LoadTeamsAsync(ct).ConfigureAwait(false);
        Notify(NoeStateArea.Teams);
    }
}
