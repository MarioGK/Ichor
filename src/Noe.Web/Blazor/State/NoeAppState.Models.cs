using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    // Demo hosts have no workspace database. Keep demo selections within this circuit.
    private static TeamModelCatalogSnapshot DemoCatalog(WorkspaceId workspace) =>
        new(workspace, "Demo", "openai", "gpt-5.5-audio", "claude-opus-5-5", "gpt-5.5-mini", [],
        [
            new("openai", "gpt-5.5-audio", "GPT-5.5 Audio", true, true, true),
            new("anthropic", "claude-opus-5-5", "Claude Opus 5.5", true, false, false, IsCodingDefault: true),
            new("openai", "gpt-5.5-mini", "GPT-5.5 mini", true, false, false, IsCompactionDefault: true)
        ], 1);

    private readonly Dictionary<(WorkspaceId, ThreadId), BotModelChoice> _demoModels = [];
    internal BotModelChoice? BotModel { get; private set; }
    public bool BotModelUnavailable => BotModel?.Model is not null && BotModel.Resolve(Catalog) is null;

    public TeamModelOptionDto? WorkspaceModel =>
        Catalog?.EnabledModels.FirstOrDefault(m => m.Enabled && m.IsDefault)
        ?? Catalog?.EnabledModels.FirstOrDefault(m => m.Enabled && m.ModelId == Catalog.DefaultModelId
            && (Catalog.DefaultProviderKey is null || string.Equals(m.ProviderKey, Catalog.DefaultProviderKey, StringComparison.OrdinalIgnoreCase)))
        ?? Catalog?.EnabledModels.FirstOrDefault(m => m.Enabled);

    public TeamModelOptionDto? ActiveModel => BotModel?.Model is null ? WorkspaceModel : BotModel.Resolve(Catalog);

    public async Task DiscoverModelsAsync() => await RefreshModelsCoreAsync(false, default);
    public Task<bool> RefreshModelsAsync(CancellationToken ct = default) => RefreshModelsCoreAsync(true, ct);

    private async Task<bool> RefreshModelsCoreAsync(bool force, CancellationToken ct)
    {
        if (_disposed || Viewer is not { } viewer || Svc<INoeTeamSubscriptionService>() is not TeamSubscriptionService service)
            return false;
        try
        {
            if (!await service.DiscoverModelsAsync(viewer, force, ct) || viewer != Viewer || _disposed) return false;
            var catalog = await service.GetTeamCatalogAsync(viewer, ct);
            lock (_gate)
            {
                if (viewer != Viewer || _disposed) return false;
                if (Catalog is null || Catalog.TeamId != catalog.TeamId || Catalog.Revision <= catalog.Revision)
                    SetCatalogLocked(catalog);
            }
            Notify(NoeStateArea.Teams);
            return true;
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or LiveCommandException or IOException or InvalidOperationException)
        {
            return false;
        }
    }

    private void LoadBotModel(ViewerContext viewer, ProjectBotSummary project, long generation)
    {
        var live = Svc<LiveWorkspaceMutator>();
        var choice = live?.ReadBotModel(viewer.WorkspaceId, project.BotThreadId);
        lock (_gate)
        {
            if (_disposed || _loadGeneration != generation || viewer != Viewer || project != FocusedProject) return;
            BotModel = live is null ? _demoModels.GetValueOrDefault((viewer.WorkspaceId, project.BotThreadId)) : choice;
        }
    }

    public Task<bool> ChooseBotModelAsync(string scope, TeamModelOptionDto? model, string effort,
        CancellationToken ct = default) => SaveBotModelAsync(scope, model, effort, null, ct);

    private async Task<bool> SaveBotModelAsync(string scope, TeamModelOptionDto? model, string effort,
        BotModelChoice? undoing, CancellationToken ct)
    {
        if (_disposed || Viewer is not { } viewer || FocusedProject is not { } project ||
            scope != ProjectScope || viewer.Role == WorkspaceRole.Viewer) return false;
        var previous = BotModel;
        var choice = new BotModelChoice(model?.ProviderKey, model?.ModelId, effort.ToLowerInvariant());
        if (!LiveTurnOptions.IsAllowed(choice.Effort, LiveTurnOptions.Efforts)) return false;
        var live = Svc<LiveWorkspaceMutator>();
        try
        {
            var catalog = Svc<INoeTeamSubscriptionService>() is { } teams
                ? await teams.GetTeamCatalogAsync(viewer, ct) : Catalog;
            if (viewer != Viewer || scope != ProjectScope || _disposed) return false;
            if (catalog is null || catalog.TeamId != viewer.WorkspaceId ||
                (model is not null && choice.Resolve(catalog) is null))
            {
                ShowToast("error", "Model unavailable", "Choose an enabled model in this workspace.");
                return false;
            }

            if (live is not null)
                (previous, choice) = await live.SetBotModelAsync(viewer, project.BotThreadId, choice, catalog, ct, undoing);
            lock (_gate)
            {
                if (_disposed || viewer != Viewer || scope != ProjectScope) return false;
                if (live is null)
                {
                    if (undoing is not null && BotModel != undoing)
                        throw new LiveCommandException("model_changed", 409);
                    choice = choice with { Revision = (BotModel?.Revision ?? 0) + 1 };
                    _demoModels[(viewer.WorkspaceId, project.BotThreadId)] = choice;
                }
                SetCatalogLocked(catalog);
                BotModel = choice;
            }
            Notify(NoeStateArea.Teams);
            if (undoing is not null)
                ShowToast("success", "Previous model restored", null);
            else if (previous?.Model != choice.Model || previous?.Provider != choice.Provider)
            {
                var oldModel = previous?.Resolve(catalog);
                var title = choice.Model is null ? "Following workspace default" : $"Pinned to {model!.DisplayName}";
                ShowToast("success", title, $"{project.Name} Bot keeps its conversation history.",
                    previous?.Model is not null && oldModel is null ? null : () =>
                        SaveBotModelAsync(scope, oldModel, previous?.Effort ?? "medium", choice, CancellationToken.None));
            }
            return true;
        }
        catch (LiveCommandException ex) when (ex.Message == "model_changed")
        {
            ShowToast("warning", "Model changed again", "Kept the newer selection.");
            return false;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Could not save the model for bot {ThreadId}.", project.BotThreadId);
            ShowToast("error", "Model change failed", "Your current model is unchanged. Refresh the model list and try again.");
            return false;
        }
    }
}
