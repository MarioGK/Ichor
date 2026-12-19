using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Policy;
using Noe.Authority.ModeA;
using Noe.Contracts.Agents;
using Noe.Contracts.Policy;
using Noe.Data;
using Noe.Events.Execution;
using Noe.Host.Cli.Core;
using Noe.Host.Hosting;
using Noe.Identity.Shares;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Registry.Mcp;
using Noe.Registry.Skills;
using Noe.Secrets.Service;
using Noe.Web.Projections.Live;
using NSubstitute;

namespace Noe.UnitTests.Host;

[Collection("ConsoleStreams")]
public sealed class DomainCliTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-domain-cli-");
    private readonly Dictionary<string, string?> _environment = new();
    private string Root => _root.FullName;

    public void Dispose() => _root.Delete(recursive: true);

    private async Task<(int Code, string Output, string Error)> Run(string[] args,
        Action<IServiceCollection>? configure = null)
    {
        using var output = new StringWriter();
        using var error = new StringWriter();
        var context = new NoeCliContext(output, error, TextReader.Null, environment: _environment, userHome: Root);
        var code = await NoeUnifiedCli.RunAsync(args, context, configure);
        return (code, output.ToString(), error.ToString());
    }

    private async Task<JsonElement> Json(params string[] args)
    {
        var result = await Run([.. args, "--data-dir", Root, "--json"]);
        Assert.True(result.Code == 0, result.Error);
        Assert.Empty(result.Error);
        using var doc = JsonDocument.Parse(result.Output);
        return doc.RootElement.Clone();
    }

    private void Execute(string sql)
    {
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(Root, "noe.db"), Pooling = false,
        }.ToString());
        db.Open();
        using var command = db.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    [Fact]
    public async Task FreshNode_CommandsPersistAcrossUnifiedCliInvocations()
    {
        await Json("init", "--role", "anchor");
        var pass = Path.Combine(Root, "passphrase");
        await File.WriteAllTextAsync(pass, "test-owner-local-passphrase");
        var owner = await Run(["auth", "create-owner", "--handle", "alice", "--passphrase-file", pass,
            "--workspace", "First", "--data-dir", Root]);
        Assert.True(owner.Code == 0, owner.Error);
        var first = (await Json("workspace", "list"))[0];
        Assert.Equal("First", first.GetProperty("name").GetString());
        var id = first.GetProperty("workspaceId").GetString()!;
        var created = await Json("project", "create", "--name", "Demo", "--slug", "demo", "--repo", Root, "--workspace", id);
        Assert.Equal(id, created.GetProperty("workspaceId").GetString());
        using var services = new ServiceCollection().BuildServiceProvider();
        var store = new SqliteLiveWorkspaceStore(Path.Combine(Root, "noe.db"));
        var reader = new SqliteNoeProjectionReader(store, services);
        var bot = Assert.Single((await reader.GetSidebarAsync(new(id))).Projects);
        Assert.Equal(created.GetProperty("projectId").GetString(), bot.ProjectId.Value);
        Assert.Equal("Demo · Bot", (await reader.GetChatPageAsync(bot.ProjectId, bot.BotThreadId))!.Title);
        var listed = (await Json("project", "list", "--workspace", id))[0];
        Assert.Equal("Demo", listed.GetProperty("name").GetString());
        Assert.Equal(created.GetProperty("projectId").GetString(), listed.GetProperty("projectId").GetString());
        Assert.Equal(Root, (await Json("project", "show", "demo")).GetProperty("repository").GetString());
        Assert.Equal(0, (await Json("mcp", "list")).GetArrayLength());
        Assert.Equal(0, (await Json("skill", "list")).GetArrayLength());
        Assert.False((await Json("authority", "status")).GetProperty("isAuthority").GetBoolean());
        Assert.Equal(0, (await Json("peer", "list")).GetProperty("peers").GetArrayLength());
        Assert.False(File.Exists(Path.Combine(Root, "node-peer-id")));
        Assert.Equal(0, (await Json("ledger", "effects")).GetArrayLength());
        Assert.Equal(0, (await Json("events", "handlers")).GetArrayLength());
        Assert.Equal(0, (await Json("events", "runs")).GetArrayLength());
        Assert.Equal(0, (await Json("share", "list")).GetArrayLength());

        var second = await Json("workspace", "create", "--name", "Second");
        Assert.Equal(first.GetProperty("ownerUserId").GetString(), second.GetProperty("ownerUserId").GetString());
        Assert.Equal(2, (await Json("workspace", "list")).GetArrayLength());
        Assert.Equal(0, (await Json("project", "list", "--workspace", second.GetProperty("workspaceId").GetString()!)).GetArrayLength());
        var duplicate = await Run(["project", "create", "--slug", "demo", "--repo", Root, "--data-dir", Root]);
        Assert.Equal(2, duplicate.Code);
        Assert.Contains("project.duplicate", duplicate.Error);

        var migrated = await new NoeDbInitializer().InitializeAsync(Path.Combine(Root, "noe.db"), Path.Combine(Root, "backups"));
        Assert.False(migrated.NeedsIncrementalVacuum);
        Assert.Equal(0, (await Json("events", "runs")).GetArrayLength());
        Assert.Equal(0, (await Json("events", "handlers")).GetArrayLength());
        Assert.Equal(0, (await Json("sandbox", "list")).GetArrayLength());
        Assert.Equal(0, (await Json("image", "list")).GetArrayLength());

        _environment["NOE_CONFIG"] = Path.Combine(Root, "noe.toml");
        Assert.Contains("Demo", (await Run(["project", "list"])).Output);
        _environment["NOE_DATA_DIR"] = Path.Combine(Root, "other");
        Assert.DoesNotContain("Demo", (await Run(["project", "list"])).Output);
        Assert.Equal(1, (await Json("project", "list")).GetArrayLength());
    }

    [Fact]
    public async Task LegacyCliProjectsMigrateWithStableBotAndNullableRepository()
    {
        Execute("""
            CREATE TABLE app_projects(project_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, slug TEXT NOT NULL,
              name TEXT NOT NULL, repo_path TEXT NOT NULL, accent TEXT NOT NULL, status TEXT NOT NULL,
              created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, UNIQUE(workspace_id,slug)) STRICT;
            INSERT INTO app_projects(project_id,workspace_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
              VALUES('prj-1','ws-1','example','Example','/tmp/example','#ffffff','active',1,1);
            """);
        using var services = new ServiceCollection().BuildServiceProvider();
        SqliteNoeProjectionReader Open() => new(new SqliteLiveWorkspaceStore(Path.Combine(Root, "noe.db")), services);
        var bot = Assert.Single((await Open().GetSidebarAsync(new("ws-1"))).Projects);
        Assert.Equal("Example", bot.Name);
        Execute("""
            PRAGMA foreign_keys=ON;
            UPDATE app_projects SET repo_path=NULL;
            INSERT INTO app_projects(workspace_id,project_id,slug,name,accent,status,created_at_ms,updated_at_ms)
              VALUES('ws-1','prj-2','next','Next','#ffffff','active',2,2);
            """);
        var projects = (await Open().GetSidebarAsync(new("ws-1"))).Projects;
        Assert.Equal(2, projects.Count);
        Assert.Equal(bot.BotThreadId, projects.Single(p => p.Name == "Example").BotThreadId);
    }

    [Fact]
    public async Task LongLivedRegistryStoresMergeCliChangesAndConcurrentWrites()
    {
        var mcp = new JsonFileMcpStore(Path.Combine(Root, "mcp.json"));
        var skills = new JsonFileSkillStore(Path.Combine(Root, "skills.json"));
        Assert.Empty(await mcp.ListServersAsync());
        Assert.Empty(await skills.ListAllAsync());
        await Json("mcp", "add", "--name", "docs", "--transport", "stdio", "--target", "node");
        var source = Directory.CreateDirectory(Path.Combine(Root, "bundle")).FullName;
        await File.WriteAllTextAsync(Path.Combine(source, "SKILL.md"), "---\nname: test-skill\ndescription: Local test\n---\nTest body");
        await Json("skill", "add", source);
        var server = Assert.Single(await mcp.ListServersAsync());
        var skill = Assert.Single(await skills.ListAllAsync());
        await Task.WhenAll(Enumerable.Range(1, 6).Select(async i =>
        {
            var m = i == 1 ? mcp : new JsonFileMcpStore(Path.Combine(Root, "mcp.json"));
            var s = i == 1 ? skills : new JsonFileSkillStore(Path.Combine(Root, "skills.json"));
            await m.UpsertServerAsync(server with { ServerId = McpServerId.New(), Name = "server-" + i });
            await s.UpsertSkillAsync(skill with { SkillId = SkillId.New(), Name = "skill-" + i });
        }));
        Assert.Equal(7, (await Json("mcp", "list")).GetArrayLength());
        Assert.Equal(7, (await Json("skill", "list")).GetArrayLength());
        await Json("mcp", "remove", "docs");
        await Json("skill", "remove", skill.SkillId.Value);
        Assert.Null(await mcp.GetServerAsync(server.ServerId));
        Assert.Equal(SkillApprovalStatus.Rejected, (await skills.GetByIdAsync(skill.SkillId))!.ApprovalStatus);
    }

    [Fact]
    public async Task FileRegistries_RoundTripAndRemove()
    {
        await Json("mcp", "add", "--name", "docs", "--transport", "stdio", "--target", "node", "--scope", "project:demo");
        Assert.Equal("demo", (await Json("mcp", "list", "--scope", "project:demo"))[0].GetProperty("scopeId").GetString());
        Assert.Equal(0, (await Json("mcp", "list", "--scope", "global")).GetArrayLength());
        await Json("mcp", "remove", "docs");
        Assert.Equal(0, (await Json("mcp", "list")).GetArrayLength());

        var source = Directory.CreateDirectory(Path.Combine(Root, "bundle")).FullName;
        await File.WriteAllTextAsync(Path.Combine(source, "SKILL.md"), "---\nname: test-skill\ndescription: Local test\n---\nTest body");
        var skill = await Json("skill", "add", source);
        Assert.Equal("test-skill", (await Json("skill", "list"))[0].GetProperty("name").GetString());
        await Json("skill", "remove", skill.GetProperty("skillId").GetString()!);
        Assert.Equal(0, (await Json("skill", "list")).GetArrayLength());
        Assert.True(File.Exists(Path.Combine(Root, "skills.json")));
        Assert.True(File.Exists(Path.Combine(Root, "mcp.json")));
    }

    [Fact]
    public async Task AuthorityAndPeers_PreferStoredIdentityAndRespectQuarantine()
    {
        var filePeer = PeerId.New();
        var peer = PeerId.New();
        var incarnation = PeerIncarnationId.New();
        await File.WriteAllTextAsync(Path.Combine(Root, "node-peer-id"), filePeer.Value);
        await File.WriteAllTextAsync(Path.Combine(Root, "node-incarnation"), PeerIncarnationId.New().Value);
        Assert.Equal(filePeer.Value, (await Json("authority", "status")).GetProperty("localPeerId").GetString());
        Assert.False(File.Exists(Path.Combine(Root, "noe.db")));
        Execute(ModeAAuthoritySchemaSql.Create + $"""
            INSERT INTO authority_local_state VALUES ('local_peer_id','{peer}'),('peer_incarnation','{incarnation}');
            INSERT INTO authority_log(log_index,term,authority_peer_id,command_id,kind,payload_digest,payload_json,committed_at_ms)
            VALUES (1,9,'{peer}','cmd','bootstrap','digest','payload',1);
            CREATE TABLE peers(peer_id,incarnation,display_name,role,trust_level,last_seen_at_ms,retired_at_ms);
            INSERT INTO peers VALUES ('{peer}','{incarnation}','node','anchor','trusted_admin',123,NULL),
                                     ('{peer}','old','retired','anchor','trusted_admin',456,123);
            """);
        var status = await Json("authority", "status");
        Assert.Equal(9, status.GetProperty("epoch").GetInt64());
        Assert.Equal(peer.Value, status.GetProperty("leaderPeerId").GetString());
        Assert.True(status.GetProperty("isAuthority").GetBoolean());
        var peers = (await Json("peer", "list")).GetProperty("peers");
        Assert.Equal(1, peers.GetArrayLength());
        Assert.Equal("node", peers[0].GetProperty("name").GetString());
        Assert.Equal(0, (await Json("peer", "list", "--role", "worker")).GetProperty("peers").GetArrayLength());
        Execute("INSERT INTO authority_local_state VALUES ('quarantined','true'),('quarantine_reason','restore')");
        status = await Json("authority", "status");
        Assert.True(status.GetProperty("isQuarantined").GetBoolean());
        Assert.False(status.GetProperty("isAuthority").GetBoolean());
    }

    [Fact]
    public async Task SqliteInventory_ReadsFiltersAndLimits()
    {
        Assert.Contains("Agent 37", (await Run(["sandbox", "list", "--data-dir", Root])).Error);
        Assert.Contains("Agent 37", (await Run(["image", "list", "--data-dir", Root])).Error);
        Execute(LedgerSchemaSql.Create + DurableEventsSchemaSql.CreateTables + """
            INSERT INTO effects(effect_id,intent_key,effect_kind,project_id,effect_state,planned_term,attempts,
                payload_json,correlation_id,created_at_ms,updated_at_ms) VALUES
                ('e1','i1','send','demo','planned',1,0,'{}','c1',100,100),
                ('e2','i2','send','demo','confirmed',1,1,'{}','c2',200,200);
            INSERT INTO handlers(handler_id,project_id,name,source,status,created_at_ms,updated_at_ms)
                VALUES ('h','demo','build','test','active',123,123);
            INSERT INTO handler_runs(handler_run_id,handler_id,handler_version_id,event_id,project_id,status,
                deterministic_clock_ms,started_at_ms,handler_index,event_type,event_json,subject,ordering_key,
                script_digest,manifest_digest,policy_digest,updated_at_ms)
                VALUES ('run','h','v1','event','demo','running',1,1,0,'custom.test','{}','s','k','a','b','c',1);
            CREATE TABLE sandboxes(sandbox_id,external_id,pool,runtime_type,region,shape,disk_gb,state,
                auto_sleep,auto_wake,auto_delete_seconds,updated_at_ms);
            INSERT INTO sandboxes VALUES ('box','ext','default','vm','us','small',40,'ready',1,0,NULL,1);
            CREATE TABLE base_snapshots(snapshot_id,source_sandbox_external_id,mode,runtime_type,region,disk_gb,
                stored_bytes,stamp_digest,credential_free_verified,created_at_ms);
            INSERT INTO base_snapshots VALUES ('image',NULL,'golden','vm','us',40,1024,'stamp',1,1);
            """);
        var effects = await Json("ledger", "effects", "--limit", "1");
        Assert.Equal(1, effects.GetArrayLength());
        Assert.Equal("e2", effects[0].GetProperty("effectId").GetString());
        Assert.Equal("e1", (await Json("ledger", "effects", "--status", "Planned"))[0].GetProperty("effectId").GetString());
        Assert.True((await Json("events", "handlers", "--project", "demo"))[0].GetProperty("enabled").GetBoolean());
        Assert.Equal(0, (await Json("events", "handlers", "--project", "other")).GetArrayLength());
        Assert.Equal("custom.test", (await Json("events", "runs", "--handler", "h"))[0].GetProperty("eventType").GetString());
        Assert.Equal("box", (await Json("sandbox", "list"))[0].GetProperty("sandboxId").GetString());
        Assert.Equal("image", (await Json("image", "list"))[0].GetProperty("snapshotId").GetString());
    }

    [Fact]
    public async Task Shares_ListAndRevokePersistedToken()
    {
        var store = new FileShareSnapshotStore(Path.Combine(Root, "shares", "snapshots.json"));
        var record = new ShareSnapshotRecord(ShareSnapshotId.New(), WorkspaceId.New(), ShareSnapshotKind.ThreadExcerpt,
            "thread", "html", null, Sha256Digest.New(), UserId.New(), null, null, false, 4);
        await store.SaveSnapshotAsync(new(record, 1), default);
        var token = new ShareSnapshotTokenRecord(Sha256Digest.New(), record.SnapshotId, record.WorkspaceId, 1,
            record.CreatedBy, DateTimeOffset.UtcNow, DateTimeOffset.UtcNow.AddDays(1));
        await store.SaveTokenAsync(token, default);
        var rows = await Json("share", "list");
        Assert.DoesNotContain(token.TokenDigest.Value, rows.GetRawText());
        Assert.Equal(4, rows[0].GetProperty("viewCount").GetInt64());
        await Json("share", "revoke", record.SnapshotId.Value);
        Assert.NotNull((await store.GetTokenByDigestAsync(token.TokenDigest, default))!.RevokedAt);
    }

    [Fact]
    public async Task Vault_RequiresCorrectWrappingKeyAndOnlyOutputsMetadata()
    {
        const string password = "test-wrapping-passphrase";
        const string secret = "test-private-payload";
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(true)));
        using (var services = new ServiceCollection().AddSingleton(policy).AddNoeProductionVault(o =>
        {
            o.DataDirectory = Root;
            o.KeyFile = null;
            o.MasterKey = password;
        }).BuildServiceProvider())
        {
            var result = await services.GetRequiredService<IVaultService>().WriteAsync(new Principal(PrincipalKind.System),
                SecretScope.Global, null, "sample", System.Text.Encoding.UTF8.GetBytes(secret), default);
            Assert.True(result.IsSuccess);
        }
        string[] args = ["secret", "list", "--json", "--data-dir", Root];
        Assert.Contains("NOE_VAULT_MASTER_KEY", (await Run(args)).Error);
        _environment["NOE_VAULT_MASTER_KEY"] = "wrong-passphrase";
        var locked = await Run(args);
        Assert.NotEqual(0, locked.Code);
        Assert.DoesNotContain("wrong-passphrase", locked.Error);
        _environment["NOE_VAULT_MASTER_KEY"] = password;
        var list = await Json("secret", "list");
        Assert.Equal("sample", list[0].GetProperty("name").GetString());
        Assert.DoesNotContain(secret, list.GetRawText());
        Assert.DoesNotContain(password, list.GetRawText());
    }

    [Fact]
    public async Task InjectedServicesTakePrecedenceOverDataDirectory()
    {
        var projects = Substitute.For<IProjectBotService>();
        var workspace = WorkspaceId.New();
        projects.ListBotsAsync(workspace, Arg.Any<CancellationToken>()).Returns(Array.Empty<ProjectBotDescriptor>());
        await File.WriteAllTextAsync(Path.Combine(Root, "noe.toml"), "[malformed");
        var result = await Run(["project", "list", "--workspace", workspace.Value, "--data-dir", Root, "--json"],
            services => services.AddSingleton(projects));
        Assert.Equal(0, result.Code);
        await projects.Received(1).ListBotsAsync(workspace, Arg.Any<CancellationToken>());

        var vault = Substitute.For<IVaultService>();
        vault.ListAsync(Arg.Any<Principal>(), SecretScope.Global, null, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<IReadOnlyList<SecretMetadata>>.Success([])));
        result = await Run(["secret", "list", "--data-dir", Root, "--json"], services => services.AddSingleton(vault));
        Assert.Equal(0, result.Code);
        await vault.Received(1).ListAsync(Arg.Any<Principal>(), SecretScope.Global, null, Arg.Any<CancellationToken>());
    }
}
