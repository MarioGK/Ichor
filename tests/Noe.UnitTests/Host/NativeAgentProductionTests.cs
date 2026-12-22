using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Host.Agents;
using Noe.Host.Agents.Servers;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.UnitTests.Host;

/// <summary>
/// The whole production path with no CodeAlta: HTTP post → live dispatch → fenced admission → outbox → native
/// engine → provider HTTP client → a local OpenAI-compatible server, with one tool round before the answer.
/// </summary>
public sealed class NativeAgentProductionTests : IDisposable
{
    private const string Secret = "sk-native-e2e-7c1f2a9b44";
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-native-e2e-");
    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(90));
    private CancellationToken Ct => _timeout.Token;

    public void Dispose()
    {
        _timeout.Dispose();
        try { _root.Delete(true); }
        catch (IOException) { }
    }

    private NoeConfig Config => new()
    {
        Node = new() { Name = "native", DataDir = _root.FullName, ShutdownTimeoutSeconds = 5 },
        Web = new() { PrivateListen = "http://127.0.0.1:0", PublicListen = "" },
        Telemetry = new() { Enabled = false },
    };

    [Fact]
    public async Task BotTurnRunsOnTheNativeEngineWithTheWorkspaceCredential()
    {
        using var server = new FakeChatCompletions();
        var env = new Dictionary<string, string?> { ["NOE_VAULT_AUTO_KEY"] = "1" };
        await using var app = await NoeServerRunner.CreateProductionApplicationAsync(Config, env.GetValueOrDefault, ct: Ct);
        await app.StartAsync(Ct);
        try
        {
            var (http, owner) = await SetupOwnerAsync(app);
            using var client = http;
            var services = app.Services;
            var chat = Assert.IsType<NoeAgentChatAdapter>(services.GetRequiredService<INoeLiveChatDispatcher>());
            Assert.False(await chat.IsConfiguredAsync(owner.WorkspaceId, Ct));

            await services.GetRequiredService<INoeTeamSubscriptionService>().UpsertSubscriptionAsync(owner,
                new("local", "openai-chat", "Local", TeamSubscriptionKind.OpenAiCompatibleEndpoint, SecretCredential: Secret,
                    ApiBaseUrl: server.BaseUrl, DefaultModelId: "fixture", EnabledModelIds: ["fixture"]), ct: Ct);
            Assert.True(await chat.IsConfiguredAsync(owner.WorkspaceId, Ct));

            // The coordinator only queues. A paired server connects like a real one and runs the turn.
            var fleet = services.GetRequiredService<WorkspaceFleetServers>();
            var delta = await fleet.AddAsync(owner, "delta", FleetConnectionKind.Tailscale, "delta.example.net", null, 22, Ct);
            var key = Convert.ToHexStringLower(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
            using (var stranger = new HttpRequestMessage(HttpMethod.Get, app.Urls.Single() + "/api/fleet/worker/package"))
            {
                stranger.Headers.Add("Authorization", "Bearer " + key);
                using var machine = new HttpClient();
                Assert.Equal(HttpStatusCode.Unauthorized, (await machine.SendAsync(stranger, Ct)).StatusCode);
            }
            await fleet.PairAsync(owner, delta.Id, Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(Encoding.ASCII.GetBytes(key))), Ct);
            using var stopWorker = CancellationTokenSource.CreateLinkedTokenSource(Ct);
            var worker = new WorkerRuntime(Path.Combine(_root.FullName, "delta"));
            var working = WorkerCommandBuilder.DialAsync(worker, new(app.Urls.Single()), key, NullLogger.Instance, stopWorker.Token);

            var project = await PostAsync(client, "/cmd/projects", new { name = "Native" });
            var projectId = new ProjectId(project.GetProperty("projectId").GetString()!);
            var bot = new ThreadId(project.GetProperty("threadId").GetString()!);
            await PostAsync(client, $"/cmd/threads/{bot.Value}/messages", new { text = "Say hello", autoTriage = false });

            var reader = services.GetRequiredService<INoeProjectionReader>();
            using (var wait = CancellationTokenSource.CreateLinkedTokenSource(Ct))
            {
                wait.CancelAfter(TimeSpan.FromSeconds(45));
                while (!(await reader.GetChatPageAsync(projectId, bot))!.Blocks.Any(b =>
                           !b.IsStreaming && b.AuthorRole == "assistant" && b.ContentMarkdown == "Hello from Noe"))
                    await Task.Delay(50, wait.Token);
            }

            // Two model calls: the tool round trip, then the answer. Both carried only this workspace's key.
            Assert.Equal(2, server.Requests.Count);
            Assert.All(server.Requests, r => Assert.Equal("Bearer " + Secret, r.Authorization));
            Assert.Contains("\"fixture\"", server.Requests[0].Body);
            Assert.Contains("list_files", server.Requests[0].Body);
            Assert.Contains("\"role\":\"tool\"", server.Requests[1].Body);
            Assert.Contains("Say hello", server.Requests[1].Body);

            Assert.Equal("delta", services.GetRequiredService<IThreadServers>().ServerOf(bot));
            await stopWorker.CancelAsync();
            await working;

            // The session is journaled under the workspace and replays with its full history.
            var store = services.GetRequiredService<NoeAgentSessionStore>();
            var session = store.Load(owner.WorkspaceId, bot)!;
            Assert.Equal(("local", "fixture"), (session.ProviderKey, session.ModelId));
            Assert.Equal([NoeChatRole.User, NoeChatRole.Assistant, NoeChatRole.Tool, NoeChatRole.Assistant],
                session.Messages.Select(m => m.Role));
            Assert.StartsWith(store.WorkspaceRoot(owner.WorkspaceId), session.WorkingDirectory, StringComparison.Ordinal);
            Assert.DoesNotContain(Secret, string.Concat(Directory.EnumerateFiles(store.Root, "*", SearchOption.AllDirectories)
                .Select(File.ReadAllText)));
        }
        finally { await app.StopAsync(CancellationToken.None); }
    }

    private static async Task<(HttpClient Client, ViewerContext Owner)> SetupOwnerAsync(WebApplication app)
    {
        var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { BaseAddress = new(Assert.Single(app.Urls)) };
        client.DefaultRequestHeaders.Add("Origin", client.BaseAddress.GetLeftPart(UriPartial.Authority));
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using var setup = await client.PostAsJsonAsync("/auth/setup", new
        {
            handle = "ada", displayName = "Ada", workspace = "Team", passphrase = "offline test owner passphrase",
        });
        Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
        var owner = await app.Services.GetRequiredService<IIdentityStore>().ExecuteAsync(tx =>
        {
            var user = Assert.Single(tx.ListUsers()).Account.UserId;
            var workspace = Assert.Single(tx.ListMemberships(user)).WorkspaceId;
            return new ViewerContext(user, "Ada", "ada", workspace, WorkspaceRole.Owner);
        }, default);
        return (client, owner);
    }

    private static async Task<JsonElement> PostAsync(HttpClient client, string path, object body)
    {
        using var response = await client.PostAsJsonAsync(path, body);
        var json = await response.Content.ReadAsStringAsync();
        Assert.True(response.IsSuccessStatusCode, $"{response.StatusCode} {json}");
        return JsonSerializer.Deserialize<JsonElement>(json);
    }

    /// <summary>Streams a tool call on the first request and a text answer afterwards.</summary>
    private sealed class FakeChatCompletions : IDisposable
    {
        private readonly HttpListener _listener = new();
        private readonly Task _loop;

        public FakeChatCompletions()
        {
            using var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            var port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            BaseUrl = $"http://127.0.0.1:{port}/v1/";
            _listener.Prefixes.Add($"http://127.0.0.1:{port}/");
            _listener.Start();
            _loop = Task.Run(ServeAsync);
        }

        public string BaseUrl { get; }
        public List<(string? Authorization, string Body)> Requests { get; } = [];

        private async Task ServeAsync()
        {
            while (_listener.IsListening)
            {
                HttpListenerContext context;
                try { context = await _listener.GetContextAsync(); }
                catch (Exception e) when (e is HttpListenerException or ObjectDisposedException) { return; }
                using var reader = new StreamReader(context.Request.InputStream, Encoding.UTF8);
                var body = await reader.ReadToEndAsync();
                int index;
                lock (Requests)
                {
                    Requests.Add((context.Request.Headers["Authorization"], body));
                    index = Requests.Count;
                }
                context.Response.ContentType = "text/event-stream";
                var frames = index == 1
                    ? new[]
                    {
                        """{"choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"list_files","arguments":""}}]}}]}""",
                        """{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]},"finish_reason":"tool_calls"}]}""",
                        """{"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}""",
                    }
                    : new[]
                    {
                        """{"choices":[{"index":0,"delta":{"content":"Hello "}}]}""",
                        """{"choices":[{"index":0,"delta":{"content":"from Noe"},"finish_reason":"stop"}]}""",
                        """{"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":4}}""",
                    };
                var payload = Encoding.UTF8.GetBytes(string.Concat(frames.Select(f => $"data: {f}\n\n")) + "data: [DONE]\n\n");
                await context.Response.OutputStream.WriteAsync(payload);
                context.Response.Close();
            }
        }

        public void Dispose()
        {
            _listener.Stop();
            _listener.Close();
            try { _loop.Wait(TimeSpan.FromSeconds(5)); }
            catch (AggregateException) { }
        }
    }
}
