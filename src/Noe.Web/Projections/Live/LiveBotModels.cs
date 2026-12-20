using Noe.Contracts.Ui;
using Noe.Primitives;
using Unit = Noe.Web.Projections.Live.SqliteLiveWorkspaceStore.Unit;

namespace Noe.Web.Projections.Live;

/// <summary>A bot can follow the workspace default independently of its reasoning effort.</summary>
internal sealed record BotModelChoice(string? Provider, string? Model, string Effort)
{
    internal TeamModelOptionDto? Resolve(TeamModelCatalogSnapshot? catalog) =>
        catalog?.EnabledModels.FirstOrDefault(m => m.Enabled && m.ModelId == Model &&
            string.Equals(m.ProviderKey, Provider, StringComparison.OrdinalIgnoreCase));
}

public sealed partial class LiveWorkspaceMutator
{
    private static BotModelChoice? ReadBotModel(Unit db, WorkspaceId workspace, ThreadId bot) =>
        db.Query("""
            SELECT provider_key, model_id, effort FROM app_bot_models
            WHERE workspace_id=$0 AND thread_id=$1
            """, r => new BotModelChoice(r.Optional(0), r.Optional(1), r.GetString(2)),
            workspace.Value, bot.Value).SingleOrDefault();

    internal BotModelChoice? ReadBotModel(WorkspaceId workspace, ThreadId bot) =>
        store.Read(db => ReadBotModel(db, workspace, bot));

    internal async Task SetBotModelAsync(ViewerContext actor, ThreadId bot, BotModelChoice choice,
        TeamModelCatalogSnapshot catalog, CancellationToken ct)
    {
        if (actor.Role is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator) || catalog.TeamId != actor.WorkspaceId)
            throw new UnauthorizedAccessException();
        if (_identity is not null)
            actor = await ResolveControlActorAsync(new(actor.WorkspaceId, actor.UserId), bot, ct)
                ?? throw new UnauthorizedAccessException();

        if ((choice.Provider is null) != (choice.Model is null)
            || (choice.Model is not null && choice.Resolve(catalog) is null)
            || !LiveTurnOptions.IsAllowed(choice.Effort, LiveTurnOptions.Efforts))
            throw new LiveCommandException("model_not_enabled");

        store.Write(db =>
        {
            var thread = RequireThread(db, actor, bot.Value);
            if (thread.Kind != ThreadKind.Bot) throw new LiveCommandException("not_a_bot");
            if (ReadBotModel(db, actor.WorkspaceId, bot) == choice) return false;
            db.Execute("""
                INSERT INTO app_bot_models(workspace_id,thread_id,provider_key,model_id,effort)
                VALUES($0,$1,$2,$3,$4)
                ON CONFLICT(workspace_id,thread_id) DO UPDATE SET
                    provider_key=excluded.provider_key, model_id=excluded.model_id, effort=excluded.effort
                """, actor.WorkspaceId.Value, bot.Value, choice.Provider, choice.Model, choice.Effort);
            db.Audit(actor, "bot.model_changed", bot.Value, store.Now, choice.Model ?? "workspace default");
            return true;
        });
    }

    // Snapshot defaults when the message is written. An explicit API choice and a
    // queued turn's previously saved choice take precedence over the current bot.
    private static LiveTurnOptions ApplyBotModel(Unit db, LiveThread thread, LiveTurnOptions options)
    {
        if (thread.Kind != ThreadKind.Bot || options.ProviderId is not null || options.ModelId is not null
            || ReadBotModel(db, thread.Workspace, thread.Id) is not { } choice) return options;
        return options with
        {
            ProviderId = choice.Provider, ModelId = choice.Model,
            ReasoningEffort = options.ReasoningEffort ?? choice.Effort
        };
    }
}
