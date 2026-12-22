using System.Text.Json;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Unit = Noe.Web.Projections.Live.SqliteLiveWorkspaceStore.Unit;

namespace Noe.Web.Projections.Live;

public sealed class LiveTeamSubscriptionStore
{
    private readonly SqliteLiveWorkspaceStore _store;

    public LiveTeamSubscriptionStore(SqliteLiveWorkspaceStore store)
    {
        _store = store;
        store.Write(static db =>
        {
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
                CREATE TABLE IF NOT EXISTS app_codex_models(
                  workspace_id TEXT PRIMARY KEY, models TEXT NOT NULL, refreshed_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS app_opencode_models(
                  workspace_id TEXT PRIMARY KEY, models TEXT NOT NULL, refreshed_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS app_team_model_defaults(
                  workspace_id TEXT PRIMARY KEY, provider_key TEXT, model_id TEXT,
                  coding_model_id TEXT, compaction_model_id TEXT, revision INTEGER NOT NULL
                );
                """);
            EnsureColumn(db, "app_team_subscriptions", "account_id", "TEXT");
            EnsureColumn(db, "app_team_subscriptions", "priority", "INTEGER NOT NULL DEFAULT 0");
            EnsureColumn(db, "app_team_subscriptions", "weight", "INTEGER NOT NULL DEFAULT 1");
            EnsureColumn(db, "app_team_subscriptions", "hidden_models", "TEXT NOT NULL DEFAULT '[]'");
            EnsureColumn(db, "app_team_model_defaults", "load_balance_strategy", "TEXT");
            return 0;
        });
    }

    private static void EnsureColumn(Unit db, string table, string column, string sqlType)
    {
        if (db.Number($"SELECT EXISTS(SELECT 1 FROM pragma_table_info('{table}') WHERE name='{column}')") == 1) return;
        db.Execute($"ALTER TABLE {table} ADD COLUMN {column} {sqlType}");
    }

    // A separate persistence shape keeps credential input out of SQL and serialized model lists.
    internal sealed record Subscription(string Id, string Key, string Type, string Name, TeamSubscriptionKind Kind,
        string? Url, string? DefaultModel, string[] Models, bool Enabled, string? VaultId, string? Hint,
        long Revision, DateTimeOffset Created, DateTimeOffset Updated,
        string? AccountId = null, int Priority = 0, int Weight = 1)
    {
        public bool UsesWorkspaceDiscovery(TeamSubscriptionKind kind) => Enabled && Kind == kind && VaultId is null;
        public string[]? Discovered { get; init; }
        /// <summary>Models the owner hid. Kept apart from <see cref="Models"/> so discovery cannot bring them back.</summary>
        public string[] Hidden { get; init; } = [];
        public string[] AvailableModels => Hidden.Length == 0 ? AllModels : AllModels.Except(Hidden, StringComparer.Ordinal).ToArray();
        public string[] AllModels => Kind switch
        {
            TeamSubscriptionKind.CodexCli or TeamSubscriptionKind.OpenCodeCli when Discovered is { } ids =>
                Models.Union(ids, StringComparer.Ordinal).ToArray(),
            TeamSubscriptionKind.ClaudeCodeCli when Enabled && VaultId is null && Models.Contains("auto") =>
                Models.Union(["haiku", "sonnet", "opus"], StringComparer.Ordinal).ToArray(),
            _ => Models
        };
    }

    internal sealed record Snapshot(UpdateTeamModelDefaultsRequest Defaults, long Revision, List<Subscription> Providers)
    {
        public TeamLoadBalanceStrategy Strategy => Defaults.LoadBalanceStrategy ?? TeamLoadBalanceStrategy.QuotaAware;
    }

    internal TeamSummaryDto Summary(WorkspaceId team, string name, WorkspaceRole role, int members, bool current)
    {
        using var db = _store.OpenRead();
        return db.Query("""
            SELECT (SELECT count(*) FROM app_projects WHERE workspace_id=$0),
                   (SELECT count(*) FROM app_team_subscriptions WHERE workspace_id=$0),
                   d.provider_key,d.model_id
            FROM (SELECT 1) LEFT JOIN app_team_model_defaults d ON d.workspace_id=$0
            """, r => new TeamSummaryDto(team, name, role, members, r.GetInt32(0), r.GetInt32(1),
                r.Optional(2), r.Optional(3), current), team.Value).Single();
    }

    internal TeamSummaryDto[] Summaries(
        IReadOnlyList<(WorkspaceDescriptor Team, WorkspaceRole Role, int Count)> teams,
        WorkspaceId currentWorkspace)
    {
        if (teams.Count == 0) return [];
        if (teams.Count == 1)
        {
            var t = teams[0];
            return [Summary(t.Team.WorkspaceId, t.Team.Name, t.Role, t.Count, currentWorkspace == t.Team.WorkspaceId)];
        }

        var idsJson = JsonSerializer.Serialize(teams.Select(static t => t.Team.WorkspaceId.Value));
        using var db = _store.OpenRead();
        using var read = db.ReadTransaction();
        var projectCounts = db.Query("""
            SELECT workspace_id, count(*) FROM app_projects
            WHERE workspace_id IN (SELECT value FROM json_each($0))
            GROUP BY workspace_id
            """, static r => (Workspace: r.GetString(0), Count: r.GetInt32(1)), idsJson)
            .ToDictionary(static x => x.Workspace, static x => x.Count, StringComparer.Ordinal);
        var subCounts = db.Query("""
            SELECT workspace_id, count(*) FROM app_team_subscriptions
            WHERE workspace_id IN (SELECT value FROM json_each($0))
            GROUP BY workspace_id
            """, static r => (Workspace: r.GetString(0), Count: r.GetInt32(1)), idsJson)
            .ToDictionary(static x => x.Workspace, static x => x.Count, StringComparer.Ordinal);
        var defaults = db.Query("""
            SELECT workspace_id, provider_key, model_id FROM app_team_model_defaults
            WHERE workspace_id IN (SELECT value FROM json_each($0))
            """, static r => (Workspace: r.GetString(0), Provider: r.Optional(1), Model: r.Optional(2)), idsJson)
            .ToDictionary(static x => x.Workspace, static x => (x.Provider, x.Model), StringComparer.Ordinal);

        var result = new TeamSummaryDto[teams.Count];
        for (int i = 0; i < teams.Count; i++)
        {
            var (team, role, memberCount) = teams[i];
            string ws = team.WorkspaceId.Value;
            defaults.TryGetValue(ws, out var def);
            result[i] = new TeamSummaryDto(
                team.WorkspaceId,
                team.Name,
                role,
                memberCount,
                projectCounts.GetValueOrDefault(ws),
                subCounts.GetValueOrDefault(ws),
                def.Provider,
                def.Model,
                currentWorkspace == team.WorkspaceId);
        }
        return result;
    }

    internal Snapshot Read(WorkspaceId team)
    {
        using var db = _store.OpenRead();
        using var read = db.ReadTransaction();
        return Read(db, team);
    }

    private static TeamLoadBalanceStrategy ParseStrategy(string? value) =>
        value is { Length: > 0 } && Enum.TryParse<TeamLoadBalanceStrategy>(value, ignoreCase: true, out var parsed)
            ? parsed : TeamLoadBalanceStrategy.QuotaAware;

    private static Snapshot Read(Unit db, WorkspaceId team)
    {
        var rows = db.Query("""
            SELECT subscription_id,provider_key,provider_type,display_name,kind,api_base_url,default_model_id,
                   enabled_models,enabled,vault_secret_id,masked_hint,revision,created_at_ms,updated_at_ms,
                   account_id,priority,weight,hidden_models
            FROM app_team_subscriptions WHERE workspace_id=$0 ORDER BY priority, provider_key
            """, r => new Subscription(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                Enum.Parse<TeamSubscriptionKind>(r.GetString(4)), r.Optional(5), r.Optional(6),
                JsonSerializer.Deserialize<string[]>(r.GetString(7))!, r.GetBoolean(8), r.Optional(9),
                r.Optional(10), r.GetInt64(11), r.Date(12), r.Date(13),
                r.Optional(14), r.IsDBNull(15) ? 0 : r.GetInt32(15), r.IsDBNull(16) ? 1 : Math.Max(1, r.GetInt32(16)))
                { Hidden = JsonSerializer.Deserialize<string[]>(r.GetString(17))! }, team.Value);
        foreach (var kind in DiscoveryKinds)
        {
            if (!rows.Any(p => p.UsesWorkspaceDiscovery(kind)) ||
                db.Text($"SELECT models FROM {DiscoveryTable(kind)} WHERE workspace_id=$0", team.Value) is not { } json)
                continue;
            var discovered = JsonSerializer.Deserialize<string[]>(json);
            for (int i = 0; i < rows.Count; i++)
                if (rows[i].UsesWorkspaceDiscovery(kind)) rows[i] = rows[i] with { Discovered = discovered };
        }
        return db.Query("""
            SELECT provider_key,model_id,coding_model_id,compaction_model_id,revision,load_balance_strategy
            FROM app_team_model_defaults WHERE workspace_id=$0
            """, r => new Snapshot(new(r.Optional(0), r.Optional(1), r.Optional(2), r.Optional(3), ParseStrategy(r.Optional(5))),
                r.GetInt64(4), rows), team.Value).SingleOrDefault() ?? new(new(LoadBalanceStrategy: TeamLoadBalanceStrategy.QuotaAware), 0, rows);
    }

    internal DateTimeOffset Now => DateTimeOffset.FromUnixTimeMilliseconds(_store.Now);

    private static readonly TeamSubscriptionKind[] DiscoveryKinds =
        [TeamSubscriptionKind.CodexCli, TeamSubscriptionKind.OpenCodeCli];

    private static string DiscoveryTable(TeamSubscriptionKind kind) => kind switch
    {
        TeamSubscriptionKind.CodexCli => "app_codex_models",
        TeamSubscriptionKind.OpenCodeCli => "app_opencode_models",
        _ => throw new ArgumentOutOfRangeException(nameof(kind))
    };

    internal bool DiscoveryFresh(WorkspaceId team, TeamSubscriptionKind kind) => _store.Read(db =>
        db.Number($"SELECT refreshed_at_ms FROM {DiscoveryTable(kind)} WHERE workspace_id=$0", team.Value)
            > _store.Now - (long)TimeSpan.FromMinutes(10).TotalMilliseconds);

    internal bool SaveDiscovery(WorkspaceId team, Snapshot current, string[] ids, TeamSubscriptionKind kind) => _store.Write(db =>
    {
        if (db.Number("SELECT revision FROM app_team_model_defaults WHERE workspace_id=$0", team.Value) != current.Revision)
            return false;
        db.Execute($"""
            INSERT INTO {DiscoveryTable(kind)}(workspace_id,models,refreshed_at_ms) VALUES($0,$1,$2)
            ON CONFLICT(workspace_id) DO UPDATE SET models=excluded.models, refreshed_at_ms=excluded.refreshed_at_ms;
            UPDATE app_team_model_defaults SET revision=revision+1 WHERE workspace_id=$0;
            """, team.Value, JsonSerializer.Serialize(ids), _store.Now);
        return true;
    });

    internal Snapshot Save(WorkspaceId team, Snapshot previous, UpdateTeamModelDefaultsRequest defaults,
        IReadOnlyList<Subscription>? upserts = null, string? delete = null) => _store.Write(db =>
    {
        if (db.Number("SELECT revision FROM app_team_model_defaults WHERE workspace_id=$0", team.Value) != previous.Revision)
            throw new LiveCommandException("team_catalog_changed", 409);

        foreach (var row in upserts ?? [])
            db.Execute("""
                INSERT INTO app_team_subscriptions(workspace_id,subscription_id,provider_key,provider_type,display_name,
                    kind,api_base_url,default_model_id,enabled_models,enabled,vault_secret_id,masked_hint,revision,
                    created_at_ms,updated_at_ms,account_id,priority,weight,hidden_models)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
                ON CONFLICT(workspace_id,subscription_id) DO UPDATE SET
                    provider_key=excluded.provider_key,provider_type=excluded.provider_type,display_name=excluded.display_name,
                    kind=excluded.kind,api_base_url=excluded.api_base_url,default_model_id=excluded.default_model_id,
                    enabled_models=excluded.enabled_models,enabled=excluded.enabled,vault_secret_id=excluded.vault_secret_id,
                    masked_hint=excluded.masked_hint,revision=excluded.revision,updated_at_ms=excluded.updated_at_ms,
                    account_id=excluded.account_id,priority=excluded.priority,weight=excluded.weight,
                    hidden_models=excluded.hidden_models
                """, team.Value, row.Id, row.Key, row.Type, row.Name, row.Kind.ToString(), row.Url, row.DefaultModel,
                JsonSerializer.Serialize(row.Models), row.Enabled, row.VaultId, row.Hint, row.Revision,
                row.Created.ToUnixTimeMilliseconds(), row.Updated.ToUnixTimeMilliseconds(),
                row.AccountId, row.Priority, row.Weight, JsonSerializer.Serialize(row.Hidden));
        if (delete is not null)
            db.Execute("DELETE FROM app_team_subscriptions WHERE workspace_id=$0 AND subscription_id=$1", team.Value, delete);

        if (delete is not null || upserts is not null)
            foreach (var kind in DiscoveryKinds)
                db.Execute($"""
                    DELETE FROM {DiscoveryTable(kind)} WHERE workspace_id=$0 AND NOT EXISTS
                      (SELECT 1 FROM app_team_subscriptions WHERE workspace_id=$0 AND kind=$1
                        AND enabled=1 AND vault_secret_id IS NULL)
                    """, team.Value, kind.ToString());
        var strategy = (defaults.LoadBalanceStrategy ?? previous.Defaults.LoadBalanceStrategy ?? TeamLoadBalanceStrategy.QuotaAware).ToString();
        db.Execute("""
            INSERT INTO app_team_model_defaults(workspace_id,provider_key,model_id,coding_model_id,compaction_model_id,revision,load_balance_strategy)
            VALUES($0,$1,$2,$3,$4,$5,$6)
            ON CONFLICT(workspace_id) DO UPDATE SET provider_key=excluded.provider_key,model_id=excluded.model_id,
                coding_model_id=excluded.coding_model_id,compaction_model_id=excluded.compaction_model_id,
                revision=excluded.revision,load_balance_strategy=excluded.load_balance_strategy
            """, team.Value, defaults.DefaultProviderKey, defaults.DefaultModelId, defaults.DefaultCodingModelId,
            defaults.DefaultCompactionModelId, previous.Revision + 1, strategy);
        return Read(db, team);
    });
}
