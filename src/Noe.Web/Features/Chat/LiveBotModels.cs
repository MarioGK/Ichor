using Noe.Contracts.Ui;
using Noe.Primitives;
using Unit = Noe.Web.Projections.Live.SqliteLiveWorkspaceStore.Unit;

namespace Noe.Web.Projections.Live;

/// <summary>A bot can follow the workspace default independently of its reasoning effort.</summary>
internal sealed record BotModelChoice(string? Provider, string? Model, string Effort, long Revision = 0)
{
    internal TeamModelOptionDto? Resolve(TeamModelCatalogSnapshot? catalog) =>
        catalog?.EnabledModels.FirstOrDefault(m => m.Enabled && m.ModelId == Model &&
            string.Equals(m.ProviderKey, Provider, StringComparison.OrdinalIgnoreCase));
}

public sealed partial class LiveWorkspaceMutator
{
    private static BotModelChoice? ReadBotModel(Unit db, WorkspaceId workspace, ThreadId bot) =>
        db.Query("""
            SELECT provider_key, model_id, effort, revision FROM app_bot_models
            WHERE workspace_id=$0 AND thread_id=$1
            """, r => new BotModelChoice(r.Optional(0), r.Optional(1), r.GetString(2), r.GetInt64(3)),
            workspace.Value, bot.Value).SingleOrDefault();

    internal BotModelChoice? ReadBotModel(WorkspaceId workspace, ThreadId bot) =>
        store.Read(db => ReadBotModel(db, workspace, bot));

    internal async Task<(BotModelChoice? Previous, BotModelChoice Saved)> SetBotModelAsync(ViewerContext actor, ThreadId bot, BotModelChoice choice,
        TeamModelCatalogSnapshot catalog, CancellationToken ct, BotModelChoice? expected = null)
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

        return store.Write<(BotModelChoice?, BotModelChoice)>(db =>
        {
            var thread = RequireThread(db, actor, bot.Value);
            if (thread.Kind != ThreadKind.Bot) throw new LiveCommandException("not_a_bot");
            var current = ReadBotModel(db, actor.WorkspaceId, bot);
            if (expected is not null && current != expected) throw new LiveCommandException("model_changed", 409);
            if (current is not null && current == choice with { Revision = current.Revision }) return (current, current);
            var saved = choice with { Revision = (current?.Revision ?? 0) + 1 };
            db.Execute("""
                INSERT INTO app_bot_models(workspace_id,thread_id,provider_key,model_id,effort,revision)
                VALUES($0,$1,$2,$3,$4,$5)
                ON CONFLICT(workspace_id,thread_id) DO UPDATE SET
                    provider_key=excluded.provider_key, model_id=excluded.model_id, effort=excluded.effort, revision=excluded.revision
                """, actor.WorkspaceId.Value, bot.Value, choice.Provider, choice.Model, choice.Effort, saved.Revision);
            db.Audit(actor, "bot.model_changed", bot.Value, store.Now, choice.Model ?? "workspace default");
            return (current, saved);
        });
    }

    // Snapshot defaults when the message is written. An explicit API choice and a
    // queued turn's previously saved choice take precedence over the current bot.
    internal static LiveTurnOptions ApplyBotModel(Unit db, LiveThread thread, LiveTurnOptions options)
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
