using System.Collections.Concurrent;
using System.Formats.Tar;
using System.IO.Compression;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Sandboxes;
using Noe.Host.Agents.Providers;
using Noe.Host.Agents.Servers;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Budget;

namespace Noe.UnitTests.Host;

/// <summary>Servers started on Agent 37 when the connected ones are full. Agent 37 is an in-memory fake.</summary>
public sealed partial class ServerWorkTests
{
    private const string ApiKey = "sk_test_key";

    [Fact]
    public async Task FullServersGetHelpFromAgent37AndTheExtraServersStopAfterwards()
    {
        var gamma = await ServerAsync("gamma", cores: 1, freeMb: 1_824);
        var cloud = new FakeAgent37(this);
        var calls = Enumerable.Range(0, 32).Select(i => AskAsync("thread-" + i)).ToArray();
        using var scaler = await ScalerAsync(cloud);

        // Two calls fit on gamma. Thirty more need three servers of twelve calls each, started together.
        await UntilAsync(() => gamma.Running + cloud.Servers.Sum(s => s.Running) == 32);
        Assert.Equal(3, cloud.Created.Count);
        Assert.Equal(1, cloud.Builds);
        Assert.All(cloud.Created, c =>
        {
            Assert.Equal("noe-worker", (string?)c["template"]);
            Assert.True((bool)c["auto_sleep"]!);
            Assert.False((bool)c["auto_wake"]!);
            Assert.DoesNotContain(ApiKey, c.ToJsonString());
        });
        Assert.Contains("noe-", Assert.Single(_pool.Connected(Team), n => n.NodeId == "agent37-srv1").Hostname);

        gamma.AnswerAll();
        foreach (var server in cloud.Servers) server.AnswerAll();
        Assert.All(await Task.WhenAll(calls), answer => Assert.Equal("answer", answer));
        await UntilAsync(() => cloud.Instances.IsEmpty);
        Assert.Equal((3, 3), (cloud.Slept, cloud.Deleted));
        Assert.Equal("gamma", Assert.Single(_pool.Servers()).Identity.Name);
    }

    [Fact]
    public async Task ASleepingServerIsUsedBeforeANewOneIsStarted()
    {
        var cloud = new FakeAgent37(this) { Answering = true };
        cloud.Add("asleep1", "sleeping", sleptAt: DateTimeOffset.UtcNow);
        using var scaler = await ScalerAsync(cloud, new() { DeleteAfter = TimeSpan.FromHours(1) }, built: true);
        _pool.SetStarting(Team, true);

        Assert.Equal("answer", await AskAsync("thread"));
        Assert.Empty(cloud.Created);
        Assert.Equal(0, cloud.Builds);
        Assert.Equal("agent37-asleep1", Assert.Single(_pool.Servers()).Identity.Id);
    }

    [Fact]
    public async Task RunningServersAreFoundAgainAfterARestartAndOthersAreLeftAlone()
    {
        var cloud = new FakeAgent37(this);
        cloud.Add("mine1", "running");
        cloud.Add("other1", "running", node: "another-coordinator");
        cloud.Instances["sandbox1"] = cloud.Instances["other1"].DeepClone().AsObject();
        cloud.Instances["sandbox1"]["id"] = "sandbox1";
        cloud.Instances["sandbox1"]["metadata"] = null;
        cloud.Add("old1", "sleeping", protocol: "0", sleptAt: DateTimeOffset.UtcNow);
        using var scaler = await ScalerAsync(cloud, new() { SleepAfter = TimeSpan.FromHours(1) }, built: true);

        await UntilAsync(() => _pool.Servers().Count == 1 && !cloud.Instances.ContainsKey("old1"));
        Assert.Equal("agent37-mine1", Assert.Single(_pool.Servers()).Identity.Id);
        Assert.Equal(["mine1", "other1", "sandbox1"], cloud.Instances.Keys.Order());
        Assert.Empty(cloud.Created);
    }

    [Fact]
    public async Task NoServerStartsWithoutAKeyOrOverTheBudget()
    {
        await ServerAsync("gamma", cores: 1, freeMb: 900);
        var waiting = AskAsync("thread");
        var cloud = new FakeAgent37(this);
        using (await ScalerAsync(cloud, key: ""))
        {
            await UntilAsync(() => _pool.Notice?.Contains("API key") == true);
            Assert.Equal(0, cloud.Requests);
        }

        var budget = new SandboxBudgetService(new SandboxBudgetPolicy(MonthlyBudgetUsd: 10m));
        await budget.RecordAccrualAsync(new(10m, 0m, 0m), null, Ct);
        using (await ScalerAsync(cloud, built: true, budget: budget))
        {
            await UntilAsync(() => _pool.Notice?.Contains("budget") == true);
            Assert.Empty(cloud.Created);
        }
        Assert.False(waiting.IsCompleted);
    }

    [Fact]
    public async Task AFailedImageBuildIsShownAndTriedAgain()
    {
        var cloud = new FakeAgent37(this) { FailedBuilds = 1 };
        using var scaler = await ScalerAsync(cloud);
        await UntilAsync(() => _pool.Notice?.Contains("could not build") == true);
        await UntilAsync(() => cloud.Builds == 2 && _pool.Notice is null);
    }

    private async Task<Agent37Servers> ScalerAsync(FakeAgent37 cloud, Agent37ServersOptions? options = null, bool built = false,
        string key = ApiKey, SandboxBudgetService? budget = null)
    {
        var context = Directory.CreateDirectory(Path.Combine(_root, "context")).FullName;
        await File.WriteAllTextAsync(Path.Combine(context, "Dockerfile"), "FROM scratch", Ct);
        var state = Path.Combine(_root, "agent37-worker.json");
        if (built) await File.WriteAllTextAsync(state, $$"""{"version":"v1","protocol":{{ServerProtocol.Version}}}""", Ct);
        var client = new Agent37ClientOptions { ApiKeyProvider = () => key };
        var fast = TimeSpan.FromMilliseconds(20);
        options ??= new();
        var scaler = new Agent37Servers(_pool, new(new HttpClient(cloud), client, new HttpClient(cloud)), client, budget ?? new SandboxBudgetService(),
            "node-1", context, state, "v1", cloud.ConnectAsync, options with
            {
                Tick = fast, Refresh = fast, BuildPoll = fast, StartAfter = TimeSpan.FromMilliseconds(200), RetryAfterFailure = TimeSpan.FromMilliseconds(300),
                SleepAfter = options.SleepAfter == new Agent37ServersOptions().SleepAfter ? TimeSpan.FromMilliseconds(400) : options.SleepAfter,
                DeleteAfter = options.DeleteAfter == new Agent37ServersOptions().DeleteAfter ? TimeSpan.Zero : options.DeleteAfter,
            });
        await scaler.StartAsync(Ct);
        return scaler;
    }

    private sealed class FakeAgent37(ServerWorkTests test) : HttpMessageHandler
    {
        public ConcurrentDictionary<string, JsonObject> Instances { get; } = new();
        public ConcurrentQueue<JsonObject> Created { get; } = new();
        public ConcurrentQueue<ScriptedServer> Servers { get; } = new();
        public bool Answering;
        public int Requests, Builds, FailedBuilds, Slept, Deleted;
        private int _ids;

        public JsonObject Add(string id, string status, string node = "node-1", string? protocol = null, DateTimeOffset? sleptAt = null) =>
            Instances[id] = Instance(id, status, "noe-" + id, new JsonObject
            {
                ["noe_role"] = "worker", ["noe_node"] = node, ["noe_workspace"] = Team.Value,
                ["noe_protocol"] = protocol ?? ServerProtocol.Version.ToString(System.Globalization.CultureInfo.InvariantCulture),
            }, sleptAt);

        private static JsonObject Instance(string id, string status, string? name, JsonNode? metadata, DateTimeOffset? sleptAt = null) => new()
        {
            ["id"] = id, ["status"] = status, ["name"] = name, ["type"] = "default", ["region"] = "us", ["metadata"] = metadata,
            ["resources"] = new JsonObject { ["cpu"] = 4, ["memory"] = 16, ["disk"] = 12 },
            ["created"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(), ["slept_at"] = sleptAt?.ToUnixTimeSeconds(),
        };

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Interlocked.Increment(ref Requests);
            var path = request.RequestUri!.AbsolutePath;
            if (request.RequestUri.Host == "uploads.example")
            {
                Assert.Null(request.Headers.Authorization);
                using var gzip = new GZipStream(await request.Content!.ReadAsStreamAsync(cancellationToken), CompressionMode.Decompress);
                using var tar = new TarReader(gzip);
                Assert.Equal("Dockerfile", (await tar.GetNextEntryAsync(cancellationToken: cancellationToken))!.Name);
                return new(HttpStatusCode.OK);
            }
            Assert.Equal("Bearer " + ApiKey, request.Headers.Authorization!.ToString());
            var body = request.Content is null ? null : JsonNode.Parse(await request.Content.ReadAsStringAsync(cancellationToken)) as JsonObject;
            var parts = path.Split('/', StringSplitOptions.RemoveEmptyEntries)[1..];
            switch (request.Method.Method, parts)
            {
                case ("GET", ["instances"]):
                    return Json(new JsonObject { ["instances"] = new JsonArray([.. Instances.Values.Select(i => i.DeepClone())]) });
                case ("GET", ["instances", var id]):
                    return Json(Instances[id].DeepClone());
                case ("POST", ["instances"]):
                    Created.Enqueue(body!);
                    var created = Instance("srv" + Interlocked.Increment(ref _ids), "running", (string?)body!["name"], body["metadata"]!.DeepClone());
                    Instances[(string)created["id"]!] = created;
                    return Json(created.DeepClone(), HttpStatusCode.Created);
                case ("POST", ["instances", var id, "start"]):
                    Instances[id]["status"] = "running";
                    return Json(new JsonObject { ["id"] = id, ["status"] = "running" });
                case ("POST", ["instances", var id, "sleep"]):
                    Interlocked.Increment(ref Slept);
                    Instances[id]["status"] = "sleeping";
                    Servers.First(s => s.Name == "agent37-" + id).Disconnect();
                    return Json(new JsonObject { ["id"] = id, ["status"] = "sleeping" });
                case ("DELETE", ["instances", var id]):
                    Interlocked.Increment(ref Deleted);
                    Assert.True(Instances.TryRemove(id, out _));
                    return Json(new JsonObject { ["id"] = id, ["deleted"] = true });
                case ("POST", ["template-builds"]):
                    Interlocked.Increment(ref Builds);
                    return Json(new JsonObject { ["id"] = "tb_1", ["name"] = "noe-worker", ["status"] = "created",
                        ["upload_url"] = "https://uploads.example/tb_1", ["expires_at"] = 1, ["max_bytes"] = 1_000_000_000 }, HttpStatusCode.Created);
                case ("POST", ["template-builds", _, "start"]):
                    return Json(new JsonObject { ["id"] = "tb_1", ["status"] = "building" });
                case ("GET", ["template-builds", _]):
                    return Interlocked.Decrement(ref FailedBuilds) >= 0
                        ? Json(new JsonObject { ["id"] = "tb_1", ["name"] = "noe-worker", ["status"] = "failed", ["error"] = new JsonObject { ["code"] = "build_failed", ["message"] = "no space" } })
                        : Json(new JsonObject { ["id"] = "tb_1", ["name"] = "noe-worker", ["status"] = "succeeded" });
                default:
                    throw new InvalidOperationException($"Unexpected {request.Method} {path}");
            }
        }

        private static HttpResponseMessage Json(JsonNode body, HttpStatusCode status = HttpStatusCode.OK) =>
            new(status) { Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json") };

        public async Task<WebSocket> ConnectAsync(Uri address, string apiKey, string token, CancellationToken ct)
        {
            var id = address.Host[..address.Host.IndexOf('-', StringComparison.Ordinal)];
            Assert.Equal($"wss://{id}-18420.agent37.app/worker", address.ToString());
            Assert.Equal(Agent37Servers.Token(ApiKey, (string?)Instances[id]["name"]), token);
            if ((string?)Instances[id]["status"] != "running") throw new WebSocketException("asleep");
            var (mine, theirs) = Sockets();
            var server = new ScriptedServer("agent37-" + id, theirs, 4);
            await server.Link.SendAsync(ServerProtocol.Hello, 0,
                new WorkerHello(ServerProtocol.Version, "test", "linux", "x64", 4, [NativeCliKind.ClaudeCode, NativeCliKind.Codex]), ct: ct);
            await server.ReportAsync(16_000);
            if (Answering) server.AnswerAll();
            test._connections.Add(server.RunAsync(test._stop.Token));
            Servers.Enqueue(server);
            return mine;
        }
    }
}
