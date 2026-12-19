using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using CodeAlta.Agent;
using CodeAlta.Agent.Runtime;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Ui;
using Noe.CodeAlta.Bridge;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Data.Writers;
using Noe.Execution.Admission;
using Noe.GitHub.Ingress;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;

namespace Noe.UnitTests.Host;

public sealed class ProductionEndToEndTests : IDisposable
{
    private const string Origin = "https://noe.mariogk.com";
    private const string Secret = "offline-share-sentinel-9e708541";
    private const string Prompt = "Audit this repository for " + Secret;
    private static readonly object Owner = new
    {
        handle = "alice", displayName = "Alice", workspace = "Orbit", passphrase = "local test owner passphrase",
    };
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-production-");
    private readonly OfflineProvider _provider = new();
    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(90));
    private CancellationToken Ct => _timeout.Token;

    public void Dispose()
    {
        _timeout.Dispose();
        _root.Delete(recursive: true);
    }

    private async Task RunHostAsync(Func<HttpClient, IServiceProvider, Task> exercise, bool proxy = false, bool vault = true)
    {
        var key = Path.Combine(_root.FullName, "vault-key");
        if (vault && !File.Exists(key))
            await File.WriteAllTextAsync(key, Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)), Ct);
        var config = new NoeConfig
        {
            Node = new() { Name = "e2e", DataDir = Path.Combine(_root.FullName, "node"), ShutdownTimeoutSeconds = 5 },
            Web = new() { PrivateListen = "http://127.0.0.1:0", PublicListen = "", PublicBaseUrl = proxy ? Origin : null },
            Telemetry = new() { Enabled = false },
            GitHub = new() { WebhookSecret = "test-webhook" },
        };
        await using var app = await NoeServerRunner.CreateProductionApplicationAsync(config,
            name => vault && name == "NOE_VAULT_KEY_FILE" ? key : null, ct: Ct, configureModelProviders: _provider.Register);
        if (proxy)
            app.MapGet("/_test/https", (HttpContext context) => context.Request.IsHttps
                && context.Connection.RemoteIpAddress?.Equals(IPAddress.Loopback) == true);
        await app.StartAsync(Ct);
        try
        {
            using var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = !proxy })
            {
                BaseAddress = new Uri(Assert.Single(app.Urls)),
            };
            client.DefaultRequestHeaders.Add("Origin", proxy ? Origin : client.BaseAddress.GetLeftPart(UriPartial.Authority));
            client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
            client.DefaultRequestHeaders.Accept.ParseAdd("text/html");
            if (proxy)
            {
                client.DefaultRequestHeaders.Add("X-Forwarded-Proto", "https");
                client.DefaultRequestHeaders.Add("X-Forwarded-Host", "noe.mariogk.com");
            }
            await exercise(client, app.Services);
        }
        finally
        {
            await app.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task Setup_Chat_Vault_AndFrozenShare_SurviveProductionRestarts()
    {
        string repo = Path.Combine(_root.FullName, "repo");
        using var git = Process.Start(new ProcessStartInfo("git") { ArgumentList = { "init", "-q", repo }, UseShellExecute = false })!;
        await git.WaitForExitAsync(Ct);
        Assert.Equal(0, git.ExitCode);

        string projectId = "", thread = "", share = "";
        long head = 0;
        await RunHostAsync(async (http, services) =>
        {
            foreach (string path in new[]
            {
                "/_noe/livez",
                "/_noe/readyz",
                "/_noe/version",
                "/manifest.webmanifest",
                "/vendor/monaco/vs/loader.js",
                "/fonts/jetbrains-mono-latin-wght-normal.woff2"
            })
            {
                using var response = await http.GetAsync(path, Ct);
                Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            }
            using var redirect = await http.GetAsync("/", Ct);
            Assert.Equal(HttpStatusCode.Redirect, redirect.StatusCode);
            Assert.Equal("/auth/setup", redirect.Headers.Location?.OriginalString);
            Assert.Contains("Create owner account", await http.GetStringAsync("/auth/setup", Ct));
            using var setup = await http.PostAsJsonAsync("/auth/setup", Owner, Ct);
            Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
            Assert.Contains(setup.Headers.GetValues("Set-Cookie"), c => c.StartsWith("noe_session=", StringComparison.Ordinal));
            using var closed = await http.GetAsync("/auth/setup", Ct);
            Assert.Equal(HttpStatusCode.NotFound, closed.StatusCode);
            using var duplicate = await http.PostAsJsonAsync("/auth/setup", Owner, Ct);
            Assert.Equal(HttpStatusCode.Conflict, duplicate.StatusCode);
            var workspace = await services.GetRequiredService<IIdentityStore>().ExecuteAsync(db =>
            {
                var owner = Assert.Single(db.ListUsers());
                Assert.True(owner.IsInstanceAdmin);
                var member = Assert.Single(db.ListMemberships(owner.Account.UserId));
                Assert.Equal(WorkspaceRole.Owner, member.Role);
                Assert.Equal("Orbit", db.FindWorkspace(member.WorkspaceId)?.Name);
                return member.WorkspaceId;
            }, Ct);
            string home = await http.GetStringAsync("/", Ct);
            Assert.Contains("_framework/blazor.web.js", home, StringComparison.Ordinal);
            Assert.DoesNotContain("/sse/app", home, StringComparison.Ordinal);
            Assert.DoesNotContain("karaziaki-lab", home);
            Assert.DoesNotContain("sbx-us-01", home);
            var readiness = await http.GetFromJsonAsync<LiveRuntimeReadiness>("/api/doctor", Ct);
            Assert.False(readiness!.ChatConfigured);
            Assert.True(services.GetRequiredService<CodeAltaRuntimeHostedService>().GetReadiness().ChatReady);
            Assert.False(await services.GetRequiredService<CodeAltaWebBridgeAdapter>().IsConfiguredAsync(workspace, Ct));
            await ConfigureWorkspaceProviderAsync(services);
            readiness = await http.GetFromJsonAsync<LiveRuntimeReadiness>("/api/doctor", Ct);
            Assert.True(readiness!.Onboarding.Vault);
            Assert.True(readiness.Onboarding.Sqlite);
            Assert.True(readiness.ChatConfigured);
            Assert.Contains("offline", readiness.ChatStatus);

            var project = await PostAsync(http, "/cmd/projects", new { name = "Solar Wind", repoPath = repo });
            Assert.Equal("solar-wind", project.GetProperty("projectSlug").GetString());
            projectId = project.GetProperty("projectId").GetString()!;
            var created = await PostAsync(http, "/cmd/projects/solar-wind/threads", new { title = "Review" });
            thread = created.GetProperty("threadId").GetString()!;
            await StreamTurnAsync(http, services, new ProjectId(projectId), thread);
            Assert.Equal(repo, _provider.WorkingDirectory);
            var reader = services.GetRequiredService<INoeProjectionReader>();
            var chat = await reader.GetChatPageAsync(new(project.GetProperty("projectId").GetString()!), new(thread), ct: Ct);
            Assert.NotNull(chat);
            Assert.Contains(chat.Blocks, b => b.ContentMarkdown == "Thinking");
            Assert.Contains(chat.Blocks, b => b.AuthorLabel == "local" && b.ContentMarkdown == "Succeeded");
            var answer = Assert.Single(chat.Blocks, b => b.AuthorRole == "assistant");
            Assert.Equal("Repository reviewed", answer.ContentMarkdown);
            Assert.False(answer.IsStreaming);
            var analytics = await reader.GetAnalyticsPageAsync(workspace, DateTimeOffset.UtcNow.AddHours(-1), DateTimeOffset.UtcNow, Ct);
            Assert.Equal(123, analytics.TotalInputTokens);
            Assert.Equal(0.03m, analytics.TotalEstimatedCostUsd);
            var saved = await PostAsync(http, "/cmd/secrets", new { name = "test-webhook", value = Secret });
            Assert.Equal("stored", saved.GetProperty("status").GetString());
            head = services.GetRequiredService<INoeStreamPosition>().HeadSeq;
            Assert.True(head > 0);
        });

        await RunHostAsync(async (http, services) =>
        {
            Assert.True(services.GetRequiredService<INoeStreamPosition>().HeadSeq >= head);
            await LoginAsync(http);
            string homeAfterRestart = await http.GetStringAsync("/", Ct);
            Assert.Contains("_framework/blazor.web.js", homeAfterRestart, StringComparison.Ordinal);
            Assert.Contains("Solar Wind", homeAfterRestart);
            var threadPage = await http.GetStringAsync("/p/solar-wind/t/" + thread, Ct);
            Assert.Contains("_framework/blazor.web.js", threadPage, StringComparison.Ordinal);
            Assert.DoesNotContain("/sse/app", threadPage, StringComparison.Ordinal);
            var restartedReader = services.GetRequiredService<INoeProjectionReader>();
            var persistedChat = await restartedReader.GetChatPageAsync(new(projectId), new(thread), ct: Ct);
            Assert.NotNull(persistedChat);
            Assert.Equal("Review", persistedChat.Title);
            Assert.Contains(persistedChat.Blocks, b => b.ContentMarkdown.Contains(Prompt, StringComparison.Ordinal));
            Assert.Contains(persistedChat.Blocks, b => b.ContentMarkdown.Contains("Repository reviewed", StringComparison.Ordinal));
            var session = await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(new(thread), Ct);
            Assert.Equal(repo, session?.WorkingDirectory);
            Assert.NotNull(session?.LastRunId);

            var vault = services.GetRequiredService<IVaultService>();
            var actor = new Principal(PrincipalKind.System);
            var secrets = await vault.ListAsync(actor, SecretScope.Global, null, Ct);
            Assert.True(secrets.IsSuccess);
            var entry = Assert.Single(secrets.Value);
            Assert.Equal("test-webhook", entry.Name);
            var read = await vault.ReadAsync(actor, entry.Scope, entry.ScopeId, entry.SecretId,
                bytes => Assert.Equal(Secret, Encoding.UTF8.GetString(bytes)), Ct);
            Assert.True(read.IsSuccess);
            var webhook = services.GetRequiredService<IGitHubWebhookSecretSource>();
            Assert.Equal(Secret, Encoding.UTF8.GetString(Assert.Single(await webhook.GetSecretsAsync(Ct))));
            var frozen = await PostAsync(http, "/cmd/shares/create", new { threadId = thread });
            share = frozen.GetProperty("url").GetString()!;
            Assert.StartsWith("/s/", share);
        });

        await RunHostAsync(async (http, _) =>
        {
            await LoginAsync(http);
            var html = await http.GetStringAsync(share, Ct);
            Assert.Contains("Audit this repository for ***", html);
            Assert.Contains("Repository reviewed", html);
            Assert.DoesNotContain(Secret, html);
        });
    }

    private async Task StreamTurnAsync(HttpClient http, IServiceProvider services, ProjectId projectId, string thread)
    {
        var page = await http.GetStringAsync("/p/solar-wind/t/" + thread, Ct);
        Assert.Contains("_framework/blazor.web.js", page, StringComparison.Ordinal);
        Assert.DoesNotContain("/sse/app", page, StringComparison.Ordinal);

        var sent = await PostAsync(http, $"/cmd/threads/{thread}/messages", new { text = Prompt, clientCommandId = "send-once" });
        var command = new CommandId(sent.GetProperty("blockId").GetString()!);
        var admission = services.GetRequiredService<ICommandAdmissionService>();
        var receipt = await admission.GetReceiptAsync(command, Ct);
        Assert.NotNull(receipt);
        var reader = services.GetRequiredService<INoeProjectionReader>();
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        wait.CancelAfter(TimeSpan.FromSeconds(25));
        try
        {
            while (receipt?.ResultJson is null)
            {
                await Task.Delay(50, wait.Token);
                receipt = await admission.GetReceiptAsync(command, wait.Token);
            }
            var result = JsonSerializer.Deserialize<SessionBridgeResult>(receipt.ResultJson, NoeJsonConventions.Options)!;
            Assert.True(result.Status == SessionBridgeStatus.Accepted, result.ToString());
            Assert.NotNull(result.RunId);
            while (true)
            {
                var chat = await reader.GetChatPageAsync(projectId, new(thread), ct: wait.Token);
                if (chat is not null && chat.Blocks.Any(b => b.AuthorRole == "assistant"
                    && !b.IsStreaming
                    && b.ContentMarkdown.Contains("Repository reviewed", StringComparison.Ordinal)))
                {
                    return;
                }
                await Task.Delay(50, wait.Token);
            }
        }
        catch (OperationCanceledException) when (wait.IsCancellationRequested)
        {
            Assert.Fail(receipt?.ResultJson is null ? "The outbox did not complete the turn." : "Assistant output did not persist to the transcript.");
        }
    }

    [Fact]
    public Task TrustedCaddy_IssuesSecureCookie_AndAcceptsSameOriginPost() => RunHostAsync(async (http, _) =>
    {
        using var setup = await http.PostAsJsonAsync("/auth/setup", Owner, Ct);
        Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
        string cookie = Assert.Single(setup.Headers.GetValues("Set-Cookie"), c => c.StartsWith("__Host-noe_session=", StringComparison.Ordinal));
        Assert.Contains("; secure", cookie, StringComparison.OrdinalIgnoreCase);
        http.DefaultRequestHeaders.Add("Cookie", cookie.Split(';')[0]);
        Assert.True(await http.GetFromJsonAsync<bool>("/_test/https", Ct));
        var created = await PostAsync(http, "/cmd/projects", new { name = "Caddy" });
        Assert.Equal("caddy", created.GetProperty("projectSlug").GetString());
        http.DefaultRequestHeaders.Remove("Origin");
        http.DefaultRequestHeaders.Add("Origin", "https://wrong.example");
        using var denied = await http.PostAsJsonAsync("/cmd/projects", new { name = "Blocked" }, Ct);
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
    }, proxy: true);

    [Fact]
    public Task WithoutKey_VaultAndShareCommandsFailClosed() => RunHostAsync(async (http, _) =>
    {
        using var setup = await http.PostAsJsonAsync("/auth/setup", Owner, Ct);
        Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
        using var secret = await http.PostAsJsonAsync("/cmd/secrets", new { name = "EXAMPLE", value = Secret }, Ct);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, secret.StatusCode);
        var project = await PostAsync(http, "/cmd/projects", new { name = "Closed" });
        using var freeze = await http.PostAsJsonAsync("/cmd/shares/create", new { threadId = project.GetProperty("threadId").GetString() }, Ct);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, freeze.StatusCode);
        Assert.DoesNotContain("/s/", await freeze.Content.ReadAsStringAsync(Ct));
    }, vault: false);

    [Fact]
    public Task AuthenticationFailureIsVisibleInTheTranscriptWithoutExceptionDetails() => RunHostAsync(async (http, services) =>
    {
        using var setup = await http.PostAsJsonAsync("/auth/setup", Owner, Ct);
        Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
        await ConfigureWorkspaceProviderAsync(services);
        var project = await PostAsync(http, "/cmd/projects", new { name = "Failure" });
        string id = project.GetProperty("threadId").GetString()!;
        _provider.Fail = true;
        await PostAsync(http, $"/cmd/threads/{id}/messages", new { text = "Begin review" });
        Assert.Equal(SessionBridgeStatus.Failed, (await WaitForReceiptAsync(services, id, "turn")).Status);
        var reader = services.GetRequiredService<INoeProjectionReader>();
        var chat = await reader.GetChatPageAsync(new(project.GetProperty("projectId").GetString()!), new(id), ct: Ct);
        Assert.NotNull(chat);
        Assert.Single(chat.Blocks, block => block.ContentMarkdown.Contains("authentication failed", StringComparison.OrdinalIgnoreCase));
        Assert.DoesNotContain(chat.Blocks, block => block.IsStreaming || block.ContentMarkdown.Contains(Secret));
    }, vault: false);

    [Fact]
    public Task ActiveTurn_ReceivesSteerAndInterrupt_ThenIdleCompaction() => RunHostAsync(async (http, services) =>
    {
        using var setup = await http.PostAsJsonAsync("/auth/setup", Owner, Ct);
        Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
        await ConfigureWorkspaceProviderAsync(services);
        var project = await PostAsync(http, "/cmd/projects", new { name = "Controls" });
        string id = project.GetProperty("threadId").GetString()!;
        string route = $"/cmd/threads/{id}";
        _provider.Hold = true;
        try
        {
            await PostAsync(http, route + "/messages", new { text = "Begin review" });
            await _provider.Started.Task.WaitAsync(TimeSpan.FromSeconds(20), Ct);
            await PostAsync(http, route + "/steer", new { text = "Check the tests" });
            var steer = await WaitForReceiptAsync(services, id, "steer");
            Assert.Equal(SessionBridgeStatus.Accepted, steer.Status);
            Assert.NotNull(steer.RunId);
            await PostAsync(http, route + "/interrupt", new { });
            Assert.True(_provider.Stopped.Task.IsCompleted);
            var state = await services.GetRequiredService<CodeAltaSessionDispatcher>().GetStateAsync(new(id), Ct);
            Assert.Null(state!.Target!.RunId);
            var interrupt = await WaitForReceiptAsync(services, id, "interrupt");
            Assert.Equal(SessionBridgeStatus.Accepted, interrupt.Status);
            Assert.Equal(steer.RunId, interrupt.RunId);
            await _provider.Stopped.Task.WaitAsync(TimeSpan.FromSeconds(10), Ct);
            var stopped = await WaitForReceiptAsync(services, id, "turn");
            Assert.Equal(steer.RunId, stopped.RunId);
            _provider.Hold = false;
            await PostAsync(http, route + "/compact", new { });
            var compact = await WaitForReceiptAsync(services, id, "compact");
            Assert.Equal(SessionBridgeStatus.Accepted, compact.Status);
        }
        finally { _provider.Release.TrySetResult(); }
    }, vault: false);

    private async Task ConfigureWorkspaceProviderAsync(IServiceProvider services)
    {
        var viewer = await services.GetRequiredService<IIdentityStore>().ExecuteAsync(db =>
        {
            var owner = Assert.Single(db.ListUsers()).Account;
            var membership = Assert.Single(db.ListMemberships(owner.UserId));
            return new ViewerContext(owner.UserId, owner.DisplayName, owner.Handle, membership.WorkspaceId, membership.Role);
        }, Ct);
        await services.GetRequiredService<INoeTeamSubscriptionService>().UpsertSubscriptionAsync(viewer,
            new("offline", "openai-chat", "Offline", TeamSubscriptionKind.OpenAiCompatibleEndpoint,
                ApiBaseUrl: "http://127.0.0.1:1/v1", DefaultModelId: "fixture", EnabledModelIds: ["fixture"]), ct: Ct);
        using var lease = await services.GetRequiredService<CodeAltaTeamRuntimePool>().GetHostAsync(viewer.WorkspaceId, Ct);
        _provider.Register(lease.Host.ModelProviderRegistry);
    }

    private async Task<SessionBridgeResult> WaitForReceiptAsync(IServiceProvider services, string thread, string kind)
    {
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        wait.CancelAfter(TimeSpan.FromSeconds(15));
        using var connection = await services.GetRequiredService<SqliteReadConnectionPool>().OpenAsync(wait.Token);
        using var query = connection.CreateCommand();
        query.CommandText = "SELECT result_json FROM command_receipts WHERE thread_id=$thread AND kind=$kind";
        query.Parameters.AddWithValue("$thread", thread);
        query.Parameters.AddWithValue("$kind", kind);
        while (true)
        {
            if (query.ExecuteScalar() is string json)
                return JsonSerializer.Deserialize<SessionBridgeResult>(json, NoeJsonConventions.Options)!;
            await Task.Delay(50, wait.Token);
        }
    }

    private async Task LoginAsync(HttpClient http)
    {
        using var redirect = await http.GetAsync("/", Ct);
        Assert.StartsWith("/auth/login", redirect.Headers.Location?.OriginalString);
        using var login = await http.PostAsJsonAsync("/auth/login", Owner, Ct);
        Assert.Equal(HttpStatusCode.Redirect, login.StatusCode);
        Assert.Equal("/", login.Headers.Location?.OriginalString);
    }

    private async Task<JsonElement> PostAsync(HttpClient http, string path, object input)
    {
        using var response = await http.PostAsJsonAsync(path, input, Ct);
        string json = await response.Content.ReadAsStringAsync(Ct);
        Assert.True(response.IsSuccessStatusCode, $"{path} returned {response.StatusCode} {json}");
        return JsonSerializer.Deserialize<JsonElement>(json);
    }

    private sealed class OfflineProvider : IModelProviderTurnExecutor
    {
        public string? WorkingDirectory { get; private set; }
        public bool Hold { get; set; }
        public bool Fail { get; set; }
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Stopped { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Register(ModelProviderRegistry registry)
        {
            var descriptor = new ModelProviderDescriptor(new("offline"), "Offline") { DefaultModelId = "fixture" };
            registry.RegisterOrReplace(descriptor, () => new AgentModelProviderRuntime(descriptor, new()
            {
                ProtocolFamily = "offline", ProviderKey = "offline", DisplayName = "Offline",
                TransportKind = AgentTransportKind.OpenAIResponses,
            }, this));
        }

        public async Task<AgentTurnResponse> ExecuteTurnAsync(AgentTurnRequest request,
            Func<AgentTurnDelta, CancellationToken, ValueTask> onUpdate, CancellationToken cancellationToken = default)
        {
            WorkingDirectory = request.WorkingDirectory;
            if (Fail) throw new AgentProviderFailureException(Secret, new(AgentFailureKind.Auth));
            if (Hold)
            {
                Started.TrySetResult();
                try { await Release.Task.WaitAsync(cancellationToken); }
                finally { Stopped.TrySetResult(); }
            }
            await onUpdate(new() { Kind = AgentContentKind.Reasoning, ContentId = "reason", Text = "internal" }, cancellationToken);
            await onUpdate(new() { Kind = AgentContentKind.Assistant, ContentId = "reply", Text = "Repository " }, cancellationToken);
            await onUpdate(new() { Kind = AgentContentKind.Assistant, ContentId = "reply", Text = "reviewed" }, cancellationToken);
            return new()
            {
                AssistantMessage = new(AgentConversationRole.Assistant, [new AgentMessagePart.Text("Repository reviewed")]),
                ProviderActivities =
                [
                    new(AgentActivityKind.ToolCall, "tool", 0, AgentActivityPhase.Started, "local", null, null),
                    new(AgentActivityKind.ToolCall, "tool", 0, AgentActivityPhase.Completed, "local", null, null),
                ],
                Usage = new(new(125, 8192, 2), new(Model: "fixture", InputTokens: 123, OutputTokens: 2, CacheReadTokens: 23, Cost: 0.03)),
            };
        }
    }
}
