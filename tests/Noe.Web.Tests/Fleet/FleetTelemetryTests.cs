using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Fleet;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;
using NSubstitute;

namespace Noe.Web.Tests.Fleet;

public sealed class FleetTelemetryTests : IDisposable
{
    private static readonly WorkspaceId A = new("team-a");
    private static readonly WorkspaceId B = new("team-b");
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-fleet-");
    private readonly Clock _clock = new();
    private readonly SqliteLiveWorkspaceStore _store;
    private readonly FleetTelemetryService _fleet;

    private sealed class Clock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 3, 10, 12, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => Now;
    }

    public FleetTelemetryTests()
    {
        _store = new(Path.Combine(_dir.FullName, "live.db"), _clock);
        _fleet = new(_store);
    }

    public void Dispose() => _dir.Delete(true);

    private void Sql(string sql)
    {
        using var db = new SqliteConnection($"Data Source={_store.DatabasePath};Pooling=False");
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        cmd.Parameters.AddWithValue("$now", _clock.Now.ToUnixTimeMilliseconds());
        cmd.ExecuteNonQuery();
    }

    private FleetNodeUtilizationDto Node(string id, int running) =>
        new(id, id + ".lan", "worker", true, 23.5, 1024, 4096, 10.5, 50, 0.5, running, 2, 1, 300, _clock.Now);

    [Fact]
    public async Task SamplesLocalHostAndCountsEachWorkerOnce()
    {
        _ = new LiveWorkboardStore(_store, new LiveProjectRepoStore(_store));
        Sql("""
            INSERT INTO app_projects VALUES
              ('team-a','p','test','Test',NULL,'blue','active',1,1),
              ('team-b','q','other','Other',NULL,'red','active',1,1);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES ('bot','team-a','p','bot','Bot','Bot','Idle',1,1),
                   ('one','team-a','p','one','One','Worker','Working',1,1),
                   ('two','team-a','p','two','Two','Worker','running',1,1),
                   ('three','team-a','p','three','Three','Worker','Idle',1,1),
                   ('other','team-b','q','four','Four','Worker','Working',1,1);
            INSERT INTO app_work_items(work_item_id,workspace_id,project_id,title,goal,status,target_repos_json,
                depends_on_json,worker_thread_id,requires_approval,step_order,revision,created_at_utc,updated_at_utc,
                bot_thread_id,auto_spawn)
            VALUES ('w1','team-a','p','Work','Goal','Running','[]','[]','one',0,0,1,1,1,'bot',0),
                   ('w2','team-a','p','Work','Goal','running','[]','[]','three',0,0,1,1,1,'bot',0),
                   ('w3','team-a','p','Work','Goal','Queued','[]','[]',NULL,0,0,1,1,1,'bot',0);
            """);

        var snapshot = await _fleet.GetSnapshotAsync(A);
        var local = Assert.Single(snapshot.Nodes);
        Assert.Equal(Environment.MachineName, local.Hostname);
        Assert.True(local.Online);
        Assert.Equal(3, local.RunningThreads);
        Assert.Equal(3, snapshot.TotalRunningThreads);
        Assert.Equal(1, local.QueuedThreads);
        Assert.Equal(1, (await _fleet.GetSnapshotAsync(B)).TotalRunningThreads);
        Assert.InRange(local.CpuPercent, 0, 100);
        Assert.InRange(local.DiskUsedGb, 0, local.DiskTotalGb);
        Assert.True(local.DiskTotalGb > 0);
        Assert.True(local.UptimeSeconds > 0);
        if (OperatingSystem.IsLinux())
        {
            long totalKb = long.Parse(File.ReadLines("/proc/meminfo").First(l => l.StartsWith("MemTotal:"))
                .Split(' ', StringSplitOptions.RemoveEmptyEntries)[1]);
            Assert.Equal(totalKb / 1024, local.MemoryTotalMb);
            Assert.InRange(local.MemoryUsedMb, 1, local.MemoryTotalMb);
            Assert.True(local.Load1m >= 0);
        }
    }

    [Fact]
    public async Task HeartbeatsSurviveRestartAndStaleNodesLeaveLiveTotals()
    {
        string[] names = ["alpha", "beta", "gamma", "delta", "mariogk-desktop"];
        for (int i = 0; i < names.Length; i++)
            await _fleet.RecordNodeHeartbeatAsync(A, Node(names[i], i + 1));
        await _fleet.RecordNodeHeartbeatAsync(A, Node("alpha", 90) with { LastHeartbeatUtc = _clock.Now.AddMinutes(-1) });
        await _fleet.RecordNodeHeartbeatAsync(A, Node("offline", 50) with { Online = false });

        var snapshot = await new FleetTelemetryService(_store).GetSnapshotAsync(A);
        Assert.Equal(6, snapshot.TotalOnlineNodes);
        Assert.Equal(15, snapshot.TotalRunningThreads);
        for (int i = 0; i < names.Length; i++)
            Assert.Equal(Node(names[i], i + 1), Assert.Single(snapshot.Nodes, n => n.NodeId == names[i]));

        _clock.Now = _clock.Now.AddMinutes(3);
        await _fleet.RecordNodeHeartbeatAsync(A, Node("alpha", 8));
        var later = await _fleet.GetSnapshotAsync(A);
        Assert.Equal(2, later.TotalOnlineNodes);
        Assert.Equal(8, later.TotalRunningThreads);
        Assert.False(Assert.Single(later.Nodes, n => n.NodeId == "beta").Online);
    }

    [Fact]
    public async Task CombinesNoeAndExternalCostsAtUtcBoundariesWithDecimalPrecision()
    {
        Sql("INSERT INTO app_usage VALUES('team-a','one','openai/gpt',10,4,2,0.125,$now)");
        const decimal precise = 0.1234567890123456789012345678m;
        await _fleet.RecordSpendAsync(A, new("Agent37", "Agent37", "vm", 10m, 0, 0));
        await _fleet.RecordSpendAsync(A, new("T3 Code", "OpenAI", "gpt", precise, 100, 50));
        await _fleet.RecordSpendAsync(A, new("t3-code", "openai", "gpt", 2m, 20, 10,
            OccurredAtUtc: _clock.Now.AddDays(-9).AddHours(-12)));
        await _fleet.RecordSpendAsync(A, new("t3-code", "openai", "gpt", 4m, 1, 1,
            OccurredAtUtc: _clock.Now.AddDays(-9).AddHours(-12).AddMilliseconds(-1)));
        await _fleet.RecordSpendAsync(A, new("OpenCode", "Anthropic", "sonnet", 3m, 80, 30,
            OccurredAtUtc: _clock.Now.AddHours(-12).ToOffset(TimeSpan.FromHours(-3))));
        await _fleet.RecordSpendAsync(A, new("codex", "openai", "gpt", 500m, 1, 1,
            OccurredAtUtc: _clock.Now.AddDays(1)));

        var snapshot = await _fleet.GetSnapshotAsync(A);
        Assert.Equal(13.125m + precise, snapshot.TotalTodayUsd);
        Assert.Equal(15.125m + precise, snapshot.TotalMonthUsd);
        Assert.Equal(["agent37", "noe", "opencode", "t3-code"], snapshot.SpendBySource.Select(s => s.Source));
        var t3 = Assert.Single(snapshot.SpendBySource, s => s.Source == "t3-code");
        Assert.Equal(precise, t3.TodayUsd);
        Assert.Equal(2m + precise, t3.MonthUsd);
        Assert.Equal(6m + precise, t3.TotalUsd);
        Assert.Equal(121, t3.InputTokens);
        Assert.Equal(61, t3.OutputTokens);
        Assert.Equal(3, t3.RequestCount);
        Assert.Equal(_clock.Now, t3.LastSeenUtc);
        var openai = Assert.Single(snapshot.SpendByProvider, s => s.Provider == "openai");
        Assert.Equal(6.125m + precise, openai.TotalUsd);
        Assert.Equal(131, openai.InputTokens);
        Assert.Equal(new DailySpendPointDto(new(2026, 3, 10), snapshot.TotalTodayUsd), snapshot.DailyTrendUsd[^1]);
        Assert.Equal(0m, snapshot.DailyTrendUsd[^2].CostUsd);
        Assert.Equal(19.125m + precise, snapshot.DailyTrendUsd.Sum(p => p.CostUsd));
    }

    [Fact]
    public async Task SeparatesBothSpendSourcesAndOverlappingNodeIdsByWorkspace()
    {
        Sql("INSERT INTO app_usage VALUES('team-a','one','model',100,20,0,9.5,$now)");
        await _fleet.RecordNodeHeartbeatAsync(A, Node("alpha", 10));
        await _fleet.RecordNodeHeartbeatAsync(B, Node("alpha", 2));
        foreach (string tool in new[] { "claude", "codex", "antigravity", "gemini" })
            await _fleet.RecordSpendAsync(A, new(tool, tool, "model", 1m, 10, 5));

        var a = await _fleet.GetSnapshotAsync(A);
        var b = await _fleet.GetSnapshotAsync(B);
        Assert.Equal(13.5m, a.TotalTodayUsd);
        Assert.Equal(10, a.TotalRunningThreads);
        Assert.Equal(2, b.TotalRunningThreads);
        Assert.Empty(b.SpendByProvider);
        Assert.Empty(b.SpendBySource);
        Assert.All(b.DailyTrendUsd, day => Assert.Equal(0m, day.CostUsd));
    }

    [Fact]
    public async Task BroadcastsBothCommittedChangesOnTheWorkspaceBroker()
    {
        await using var broker = new NoeRealtimeBroker();
        await using var subscription = await broker.SubscribeAsync(new(A, new("user")));
        var service = new FleetTelemetryService(_store, broker);
        await service.RecordNodeHeartbeatAsync(B, Node("other", 3));
        await service.RecordNodeHeartbeatAsync(A, Node("alpha", 1));
        await service.RecordSpendAsync(A, new("agent37", "agent37", "vm", 1m, 0, 0));

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await using var events = subscription.ReadAllAsync(timeout.Token).GetAsyncEnumerator();
        for (int i = 0; i < 2; i++)
        {
            Assert.True(await events.MoveNextAsync());
            Assert.Equal("fleet.updated", events.Current.EventName);
            Assert.Equal(A, events.Current.WorkspaceId);
        }
    }

    [Fact]
    public async Task RoutesRequireAuthenticatedWorkspaceAndGuardWrites()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddRazorComponents();
        builder.Services.AddNoeWebCore();
        builder.Services.AddNoeInMemoryEventStream();
        builder.Services.AddNoeWebStreaming();
        builder.Services.AddSingleton(Substitute.For<INoeProjectionReader>());
        builder.Services.AddSingleton(_store);
        builder.Services.AddSingleton<FleetTelemetryService>();
        await using var app = builder.Build();
        var key = typeof(NoeHostGuards).GetField("PrincipalKey", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;
        app.Use((http, next) =>
        {
            if (http.Request.Headers.TryGetValue("X-Test-Role", out var role))
                http.Items[key] = new Principal(PrincipalKind.User, new UserId("user"), Enum.Parse<WorkspaceRole>(role.ToString()),
                    new SessionId("session"), WorkspaceId: A);
            return next(http);
        });
        app.MapNoeFleetEndpoints();
        await app.StartAsync();
        using var client = app.GetTestClient();
        const string spend = "/api/fleet/spend";
        const string pulse = "/api/fleet/nodes/heartbeat";
        const string snapshot = "/api/fleet/snapshot?workspaceId=team-b";
        var entry = new RecordExternalSpendRequest("codex", "openai", "gpt", 2m, 40, 30);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(snapshot)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync(spend, entry)).StatusCode);
        client.DefaultRequestHeaders.Add("X-Test-Role", "Owner");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(spend, entry)).StatusCode);
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync(spend, entry with { CostUsd = -1 })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync(pulse, Node("local", 8))).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsJsonAsync(spend, entry)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsJsonAsync(pulse, Node("beta", 2))).StatusCode);
        client.DefaultRequestHeaders.Remove("X-Test-Role");
        client.DefaultRequestHeaders.Add("X-Test-Role", "Viewer");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(pulse, Node("beta", 9))).StatusCode);
        var result = await client.GetFromJsonAsync<FleetSnapshotDto>(snapshot);
        Assert.Equal(A, result!.WorkspaceId);
        Assert.Equal(2, result.TotalRunningThreads);
        Assert.Equal(2m, result.TotalTodayUsd);
        Assert.Empty((await _fleet.GetSnapshotAsync(B)).SpendBySource);
    }
}
