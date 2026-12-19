using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Unit = Noe.Web.Projections.Live.SqliteLiveWorkspaceStore.Unit;

namespace Noe.Web.Projections.Live;

public sealed class LiveTeamSubscriptionStore
{
    private readonly SqliteLiveWorkspaceStore _store;

    public LiveTeamSubscriptionStore(SqliteLiveWorkspaceStore store)
    {
        _store = store;
        using var db = store.Open();
        db.Execute("""
            CREATE TABLE IF NOT EXISTS app_team_subscriptions(
              workspace_id TEXT NOT NULL, subscription_id TEXT NOT NULL,
              provider_key TEXT NOT NULL COLLATE NOCASE, provider_type TEXT NOT NULL,
              display_name TEXT NOT NULL, kind TEXT NOT NULL, api_base_url TEXT, default_model_id TEXT,
              enabled_models TEXT NOT NULL, enabled INTEGER NOT NULL,
              vault_secret_id TEXT, masked_hint TEXT, revision INTEGER NOT NULL,
              created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
              PRIMARY KEY(workspace_id,subscription_id), UNIQUE(workspace_id,provider_key)
            );
            CREATE TABLE IF NOT EXISTS app_team_model_defaults(
              workspace_id TEXT PRIMARY KEY, provider_key TEXT, model_id TEXT,
              coding_model_id TEXT, compaction_model_id TEXT, revision INTEGER NOT NULL
            );
            """);
    }

    // A separate persistence shape keeps credential input out of SQL and serialized model lists.
    internal sealed record Subscription(string Id, string Key, string Type, string Name, TeamSubscriptionKind Kind,
        string? Url, string? DefaultModel, string[] Models, bool Enabled, string? VaultId, string? Hint,
        long Revision, DateTimeOffset Created, DateTimeOffset Updated);

    internal sealed record Snapshot(UpdateTeamModelDefaultsRequest Defaults, long Revision, List<Subscription> Providers);

    internal TeamSummaryDto Summary(WorkspaceId team, string name, WorkspaceRole role, int members, bool current)
    {
        using var db = _store.Open();
        return db.Query("""
            SELECT (SELECT count(*) FROM app_projects WHERE workspace_id=$0),
                   (SELECT count(*) FROM app_team_subscriptions WHERE workspace_id=$0),
                   d.provider_key,d.model_id
            FROM (SELECT 1) LEFT JOIN app_team_model_defaults d ON d.workspace_id=$0
            """, r => new TeamSummaryDto(team, name, role, members, r.GetInt32(0), r.GetInt32(1),
                r.Optional(2), r.Optional(3), current), team.Value).Single();
    }

    internal Snapshot Read(WorkspaceId team)
    {
        using var db = _store.Open();
        using var tx = db.Begin();
        var snapshot = Read(db, team);
        tx.Commit();
        return snapshot;
    }

    private static Snapshot Read(Unit db, WorkspaceId team)
    {
        var rows = db.Query("""
            SELECT subscription_id,provider_key,provider_type,display_name,kind,api_base_url,default_model_id,
                   enabled_models,enabled,vault_secret_id,masked_hint,revision,created_at_ms,updated_at_ms
            FROM app_team_subscriptions WHERE workspace_id=$0 ORDER BY provider_key
            """, r => new Subscription(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                Enum.Parse<TeamSubscriptionKind>(r.GetString(4)), r.Optional(5), r.Optional(6),
                JsonSerializer.Deserialize<string[]>(r.GetString(7))!, r.GetBoolean(8), r.Optional(9),
                r.Optional(10), r.GetInt64(11), r.Date(12), r.Date(13)), team.Value);
        return db.Query("""
            SELECT provider_key,model_id,coding_model_id,compaction_model_id,revision
            FROM app_team_model_defaults WHERE workspace_id=$0
            """, r => new Snapshot(new(r.Optional(0), r.Optional(1), r.Optional(2), r.Optional(3)),
                r.GetInt64(4), rows), team.Value).SingleOrDefault() ?? new(new(), 0, rows);
    }

    internal DateTimeOffset Now => DateTimeOffset.FromUnixTimeMilliseconds(_store.Now);

    internal Snapshot Save(WorkspaceId team, Snapshot previous, UpdateTeamModelDefaultsRequest defaults,
        Subscription? upsert = null, string? delete = null) => _store.Write(db =>
    {
        if (db.Number("SELECT revision FROM app_team_model_defaults WHERE workspace_id=$0", team.Value) != previous.Revision)
            throw new LiveCommandException("team_catalog_changed", 409);

        if (upsert is { } row)
            db.Execute("""
                INSERT INTO app_team_subscriptions(workspace_id,subscription_id,provider_key,provider_type,display_name,
                    kind,api_base_url,default_model_id,enabled_models,enabled,vault_secret_id,masked_hint,revision,
                    created_at_ms,updated_at_ms)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
                ON CONFLICT(workspace_id,subscription_id) DO UPDATE SET
                    provider_key=excluded.provider_key,provider_type=excluded.provider_type,display_name=excluded.display_name,
                    kind=excluded.kind,api_base_url=excluded.api_base_url,default_model_id=excluded.default_model_id,
                    enabled_models=excluded.enabled_models,enabled=excluded.enabled,vault_secret_id=excluded.vault_secret_id,
                    masked_hint=excluded.masked_hint,revision=excluded.revision,updated_at_ms=excluded.updated_at_ms
                """, team.Value, row.Id, row.Key, row.Type, row.Name, row.Kind.ToString(), row.Url, row.DefaultModel,
                JsonSerializer.Serialize(row.Models), row.Enabled, row.VaultId, row.Hint, row.Revision,
                row.Created.ToUnixTimeMilliseconds(), row.Updated.ToUnixTimeMilliseconds());
        if (delete is not null)
            db.Execute("DELETE FROM app_team_subscriptions WHERE workspace_id=$0 AND subscription_id=$1", team.Value, delete);

        db.Execute("""
            INSERT INTO app_team_model_defaults(workspace_id,provider_key,model_id,coding_model_id,compaction_model_id,revision)
            VALUES($0,$1,$2,$3,$4,$5)
            ON CONFLICT(workspace_id) DO UPDATE SET provider_key=excluded.provider_key,model_id=excluded.model_id,
                coding_model_id=excluded.coding_model_id,compaction_model_id=excluded.compaction_model_id,revision=excluded.revision
            """, team.Value, defaults.DefaultProviderKey, defaults.DefaultModelId, defaults.DefaultCodingModelId,
            defaults.DefaultCompactionModelId, previous.Revision + 1);
        return Read(db, team);
    });
}
