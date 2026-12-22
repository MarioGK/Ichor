using System.Diagnostics;
using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NSubstitute;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Mesh;
using Noe.Policy.Service;
using Noe.Abstractions.Events;
using Noe.Contracts.Events;
using Noe.Registry.Mcp;
using Noe.Registry.Skills;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Identity.Multiplayer;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Data.Writers;
using Noe.Data.Journals;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Queues.Stream;
using Noe.Secrets.Service;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;
using Noe.Web.Pty;
using Noe.Web.Push;
using Noe.Web.Streaming;
using Noe.Web.Tests.Streaming;

namespace Noe.Web.Tests.Live;

public sealed class LiveWorkspaceTests : IDisposable
{
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-live-");
    private readonly WorkspaceId _workspace = new("ws-integration");
    private readonly UserId _user = new("usr-integration");
    private string Database => Path.Combine(_directory.FullName, "noe.db");
    private string StreamDb => Path.Combine(_directory.FullName, "noe-stream.db");
    private static readonly object PrincipalKey = typeof(NoeHostGuards)
        .GetField("PrincipalKey", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;

    private async Task<AppTestHost> StartAsync(Action<IServiceCollection>? configure = null, string? webRoot = null)
    {
        await using (var stream = new SqliteConnection($"Data Source={StreamDb};Pooling=False"))
        {
            await stream.OpenAsync();
            await StreamSchemaSql.InitializeStreamDbAsync(stream);
        }
        var host = await AppTestHost.StartAsync(s =>
        {
            s.RemoveAll<IEventStream>();
            s.AddNoeSqliteWriters(_directory.FullName);
            s.AddNoeEventStream();
            s.Configure<NoeWebStreamingOptions>(o => o.ResolveSurface = _ => NoeRequestSurface.Loopback);
            var policy = Substitute.For<IPolicyEngine>();
            policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
                .Returns(ValueTask.FromResult(new Decision(true, "test")));
            s.AddSingleton(policy);
            s.AddNoeVaultService();
            s.AddNoeProductionShareSnapshots(_directory.FullName);
            s.AddNoeLiveProjections(Database);
            s.AddNoeLocalWebPty();
            s.AddNoeWebPush();
            configure?.Invoke(s);
        }, context =>
        {
            bool viewer = context.Request.Headers.ContainsKey("X-Test-Viewer");
            var user = context.Request.Headers.ContainsKey("X-Test-Other") ? new UserId("usr-other") : _user;
            context.Items[PrincipalKey] = new Principal(PrincipalKind.User, user, viewer ? WorkspaceRole.Viewer : WorkspaceRole.Owner,
                new SessionId("ses-integration"), context.Request.Headers.ContainsKey("X-No-StepUp") ? null : DateTimeOffset.UtcNow.AddMinutes(-1), WorkspaceId: _workspace, IsInstanceAdmin: !viewer);
        }, demo: false, mapBrowserEndpoints: true, webRoot: webRoot);
        await host.Services.GetRequiredService<SqliteEventStream>().InitializeAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        return host;
    }

    private static async Task<JsonElement> Post(AppTestHost host, string url, object body)
    {
        using var response = await host.PostJsonAsync(url, JsonSerializer.Serialize(body));
        string content = await response.Content.ReadAsStringAsync();
        Assert.True(response.IsSuccessStatusCode, $"{url} {response.StatusCode} {content}");
        return JsonSerializer.Deserialize<JsonElement>(content.Length == 0 ? "{}" : content);
    }

    private static string Str(JsonElement element, string key) => element.GetProperty(key).GetString()!;
    private static async Task<string> Project(AppTestHost host, string? repoPath = null)
    {
        var result = await Post(host, "/cmd/projects", new { name = "Solar wind", repoPath, clientCommandId = "project" });
        Assert.True(result.GetProperty("ok").GetBoolean());
        Assert.Equal("/p/solar-wind", Str(result, "redirectUrl"));
        return Str(result, "threadId");
    }

    [Fact]
    public async Task ProjectThreadTranscriptSurviveRestartAndReplayWithoutRedispatch()
    {
        string thread;
        string bot;
        var message = new { text = "Persistent first message", clientCommandId = "send-1" };
        await using (var host = await StartAsync())
        {
            bot = await Project(host);
            var created = await Post(host, "/cmd/projects/solar-wind/threads", new { title = "Research", clientCommandId = "thread" });
            thread = Str(created, "threadId");
            Assert.Equal("/p/solar-wind/t/" + thread, Str(created, "redirectUrl"));
            await Post(host, $"/cmd/threads/{thread}/messages", message);
        }
        await using var reopened = await StartAsync();
        Assert.Equal(bot, await Project(reopened));
        await Post(reopened, $"/cmd/threads/{thread}/messages", message);
        var reader = reopened.Services.GetRequiredService<INoeProjectionReader>();
        var project = Assert.Single((await reader.GetSidebarAsync(_workspace)).Projects);
        var chat = await reader.GetChatPageAsync(project.ProjectId, new(thread));
        Assert.NotNull(chat);
        Assert.Equal(2, chat.Blocks.Count);
        Assert.Equal(message.text, chat.Blocks[0].ContentMarkdown);
        Assert.Contains("provider", chat.Blocks[1].ContentMarkdown);
        var tail = await reader.GetChatPageAsync(project.ProjectId, new(thread), limit: 1);
        Assert.True(tail!.HasMoreHistory);
        var earlier = await reader.GetChatPageAsync(project.ProjectId, new(thread), tail.Blocks[0].Seq);
        Assert.Equal(message.text, Assert.Single(earlier!.Blocks).ContentMarkdown);
        Assert.Empty((await reader.GetSidebarAsync(new("other"))).Projects);
        Assert.Contains("Persistent first", await reopened.Client.GetStringAsync("/api/search?q=persistent"));
        using var conflict = await reopened.PostJsonAsync($"/cmd/threads/{thread}/messages", """{"text":"other","clientCommandId":"send-1"}""");
        Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
    }

    [Fact]
    public async Task TakeoverWaitsForInterruptEvenBeforeFirstDeltaAndFencesLateOutput()
    {
        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.IsConfigured.Returns(true);
        var called = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var interrupt = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        dispatcher.ControlThreadAsync(Arg.Any<LiveControlActor>(), Arg.Any<string>(), Arg.Is("interrupt"), Arg.Is<string?>(x => x == null), Arg.Any<CancellationToken>()).Returns(_ =>
        {
            called.TrySetResult();
            return interrupt.Task;
        });
        await using var host = await StartAsync(s => s.AddSingleton(dispatcher));
        var id = await Project(host);
        var recorder = host.Services.GetRequiredService<INoeLiveTranscriptRecorder>();
        var takeover = Post(host, $"/cmd/threads/{id}/takeover", new { });
        await called.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(takeover.IsCompleted);
        await recorder.AppendAssistantDeltaAsync(id, "superseded", "partial");
        interrupt.SetResult(true);
        await takeover;
        await recorder.AppendAssistantDeltaAsync(id, "superseded", "late");
        await recorder.CompleteAssistantMessageAsync(id, "superseded", "late final");
        await recorder.CompleteAssistantMessageAsync(id, "other", "late output");
        var reader = host.Services.GetRequiredService<INoeProjectionReader>();
        var project = Assert.Single((await reader.GetSidebarAsync(_workspace)).Projects);
        var chat = await reader.GetChatPageAsync(project.ProjectId, new(id));
        var partial = Assert.Single(chat!.Blocks);
        Assert.False(partial.IsStreaming);
        Assert.Equal("partial", partial.ContentMarkdown);
        Assert.Equal(ThreadStatus.Idle, chat.Status);
        await Post(host, $"/cmd/threads/{id}/handback", new { });
        await recorder.CompleteAssistantMessageAsync(id, "next", "new turn");
        Assert.Equal("new turn", (await reader.GetChatPageAsync(project.ProjectId, new(id)))!.Blocks.Last().ContentMarkdown);
    }

    [Fact]
    public async Task PendingDispatchRestartsWithOriginalIdsAndVerifiedAttachmentsExactlyOnceAfterAdmission()
    {
        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.IsConfigured.Returns(true);
        dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(false), new LiveChatDispatchResult(true));
        var cas = new AttachmentCasStore(new JournalStorageOptions { DataDirectory = _directory.FullName });
        void Configure(IServiceCollection services)
        {
            services.AddSingleton(cas);
            services.AddSingleton(dispatcher);
        }
        string thread, block;
        await using (var host = await StartAsync(Configure))
        {
            thread = await Project(host);
            using var form = new MultipartFormDataContent();
            form.Add(new ByteArrayContent("uploaded bytes"u8.ToArray()), "file", "notes.txt");
            form.Add(new StringContent(thread), "threadId");
            using var response = await host.Client.PostAsync("/api/uploads", form);
            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            var receipt = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
            await Post(host, $"/cmd/threads/{thread}/queue", new { text = "with file", clientCommandId = "draft", attachments = new[] { receipt } });
            var promoted = await Post(host, $"/cmd/threads/{thread}/queue/draft/promote", new { clientCommandId = "send-1" });
            block = Str(promoted, "blockId");
            await Post(host, $"/cmd/threads/{thread}/messages", new { text = "private", mode = "aside" });
        }
        await using (var recovered = await StartAsync(Configure))
        {
            var calls = dispatcher.ReceivedCalls().Where(c => c.GetMethodInfo().Name == nameof(dispatcher.DispatchUserMessageAsync)).ToArray();
            Assert.Equal(2, calls.Length);
            foreach (var call in calls)
            {
                var turn = Assert.IsType<LiveChatTurnRequest>(call.GetArguments()[0]);
                Assert.Equal(thread, turn.ThreadId);
                Assert.Equal("send-1", turn.ClientCommandId);
                Assert.Equal(block, turn.MessageId);
                var file = Assert.Single(turn.Attachments!);
                Assert.Equal("notes.txt", file.Name);
                Assert.Equal("uploaded bytes", await File.ReadAllTextAsync(file.Path));
                Assert.Equal(Sha256Digest.Compute("uploaded bytes").Value, file.Digest);
            }
        }
        await using var again = await StartAsync(Configure);
        await dispatcher.Received(2).DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task DraftsRehydrateOnlyForAuthorAndDiscardIsDurable()
    {
        string thread;
        await using (var host = await StartAsync())
        {
            thread = await Project(host);
            await Post(host, $"/cmd/threads/{thread}/messages", new { text = "private unsent draft", mode = "queue", clientCommandId = "q1" });
        }
        await using var reopened = await StartAsync();
        List<(string Author, string Markdown)> ReadQueued()
        {
            using var db = new SqliteConnection($"Data Source={Database};Pooling=False");
            db.Open();
            using var cmd = db.CreateCommand();
            cmd.CommandText = "SELECT author_id, markdown FROM app_messages WHERE thread_id=$t AND status='queued'";
            cmd.Parameters.AddWithValue("$t", thread);
            using var r = cmd.ExecuteReader();
            List<(string, string)> rows = [];
            while (r.Read()) rows.Add((r.GetString(0), r.GetString(1)));
            return rows;
        }
        var draft = Assert.Single(ReadQueued());
        Assert.Equal(_user.Value, draft.Author);
        Assert.Equal("private unsent draft", draft.Markdown);

        string discard = $"/cmd/threads/{thread}/queue/q1/discard";
        using (var otherDiscard = new HttpRequestMessage(HttpMethod.Post, discard) { Content = new StringContent("{}", Encoding.UTF8, "application/json") })
        {
            otherDiscard.Headers.Add("X-Test-Other", "1");
            using var otherResp = await reopened.Client.SendAsync(otherDiscard);
            Assert.True(otherResp.IsSuccessStatusCode);
            Assert.Equal("absent", Str(JsonSerializer.Deserialize<JsonElement>(await otherResp.Content.ReadAsStringAsync()), "status"));
        }
        Assert.Single(ReadQueued());

        Assert.Equal("discarded", Str(await Post(reopened, discard, new { }), "status"));
        Assert.Equal("absent", Str(await Post(reopened, discard, new { }), "status"));
        Assert.Empty(ReadQueued());
    }

    [Fact]
    public async Task TriageUpdatesFindingStatusAndReturnsAcceptedJson()
    {
        await using var host = await AppTestHost.StartAsync();
        using var response = await host.PostJsonAsync(
            "/cmd/findings/fnd-sse-flush-timeout/triage",
            """{"status":"irrelevant"}""",
            ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        var body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
        Assert.Equal("fnd-sse-flush-timeout", Str(body, "findingId"));
        Assert.Equal("irrelevant", Str(body, "status"));
    }

    private static string WebRoot()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !Directory.Exists(Path.Combine(root.FullName, "src", "Noe.Web", "wwwroot"))) root = root.Parent;
        Assert.NotNull(root);
        return Path.Combine(root.FullName, "src", "Noe.Web", "wwwroot");
    }

    [Fact]
    public async Task SandboxSnapshotsEmbedOnlyLatinFontsAndSupportHead()
    {
        await using var host = await AppTestHost.StartAsync(webRoot: WebRoot());
        string html = await host.Client.GetStringAsync("/s/demo");
        Assert.Equal(2, html.Split("data:font/woff2;base64,").Length - 1);
        Assert.DoesNotContain("/fonts/", html);
        Assert.DoesNotContain("<script", html, StringComparison.OrdinalIgnoreCase);
        Assert.True(Encoding.UTF8.GetByteCount(html) < 1024 * 1024);
        foreach (var path in new[] { "/s/demo", "/favicon.ico" })
        {
            using var response = await host.Client.SendAsync(new HttpRequestMessage(HttpMethod.Head, path));
            Assert.True(response.IsSuccessStatusCode);
            Assert.Empty(await response.Content.ReadAsByteArrayAsync());
        }
    }

    [Fact]
    public async Task AuditProjectionCombinesSourcesWithoutDisclosingRawDetails()
    {
        await using var host = await StartAsync();
        var reader = host.Services.GetRequiredService<INoeProjectionReader>();
        await using var db = new SqliteConnection($"Data Source={Database};Pooling=False");
        await MultiplayerSchemaInitializer.InitializeAsync(db);
        await using var seed = db.CreateCommand();
        seed.CommandText = """
            INSERT INTO app_audit_log(workspace_id,actor_name,action,target,detail,created_at_ms)
            VALUES ('ws-integration','test','app.action','app-target','private-app-details',1000),
                   ('ws-other','test','other.app.action','other-target','private-details',4000);
            INSERT INTO audit_log(audit_id,workspace_id,actor_user_id,run_as_user_id,run_as_policy,
                authority_term,action,target_kind,target_id,details_digest,created_at_ms)
            VALUES ('primary','ws-integration','usr-test','usr-bot','bot_default',
                       7,'grant.used','project','proj-test','private-digest',2000),
                   ('foreign','ws-other','usr-other',NULL,'actor',
                       9,'other.authority.action','project','proj-other','private-digest',3000);
            INSERT INTO audit_log_meta(audit_id,project_id,summary)
            VALUES ('primary','proj-test','private-authority-details'),
                   ('foreign','proj-other','private-other-details');
            """;
        await seed.ExecuteNonQueryAsync();

        var entries = await reader.GetAuditEntriesAsync(_workspace, 2);
        Assert.Equal(["grant.used", "app.action"], entries.Select(e => e.Action));
        Assert.Equal(7L, entries[0].AuthorityTerm.Value);
        Assert.Equal("usr-bot", entries[0].RunAs);
        Assert.Equal("project:proj-test", entries[0].TargetRef);
        Assert.All(entries, entry => Assert.Equal("Recorded", entry.Outcome));
        Assert.Equal("grant.used", Assert.Single(await reader.GetAuditEntriesAsync(_workspace, 1)).Action);
    }

    [Fact]
    public async Task SandboxInventoryVerifiesOwnershipAndShowsIdentifierReadinessAndBudget()
    {
        var now = DateTimeOffset.UtcNow;
        SandboxInfo Sandbox(string id, string? owner) => new(
            new(id), new(id), "default", SandboxPoolType.Default, "local", new SandboxShape(2, 4), 16,
            SandboxState.Running, 1, default, default, false, 0, false, null, 8080, now, now,
            Metadata: owner is null ? null : new Dictionary<string, string> { ["workspace_id"] = owner });

        var owned = Sandbox("ownedsandbox", _workspace.Value);
        var foreign = Sandbox("foreignsandbox", "ws-other");
        var unbound = Sandbox("unboundsandbox", null);
        var provider = Substitute.For<ISandboxProvider>();
        provider.ListByMetadataAsync(Arg.Any<IReadOnlyDictionary<string, string>>(), Arg.Any<CancellationToken>())
            .Returns((IReadOnlyList<SandboxInfo>)[owned, foreign, unbound]);
        provider.GetReadinessAsync(owned.ExternalId, Arg.Any<CancellationToken>())
            .Returns(new GuestReadiness(owned.ExternalId, GuestReadinessStage.ExecutionReady, true, true, true, true, now));

        await using var host = await StartAsync(services =>
        {
            services.AddSingleton(provider);
            services.AddSingleton(new Agent37ProviderOptions(MonthlyBudgetUsd: 73m));
        });

        var reader = host.Services.GetRequiredService<INoeProjectionReader>();
        var page = await reader.GetSandboxesPageAsync(_workspace);
        var sandbox = Assert.Single(page.Sandboxes, s => s.ExternalId.Value != "local");
        Assert.Equal(owned.ExternalId.Value, sandbox.Name);
        Assert.Equal(GuestReadinessStage.ExecutionReady, sandbox.Readiness);
        Assert.Equal(73m, page.MonthlyBudgetUsd);
        await provider.Received(1).ListByMetadataAsync(
            Arg.Is<IReadOnlyDictionary<string, string>>(m => m.Count == 1 && m["workspace_id"] == _workspace.Value),
            Arg.Any<CancellationToken>());
        await provider.DidNotReceive().GetReadinessAsync(foreign.ExternalId, Arg.Any<CancellationToken>());
        await provider.DidNotReceive().GetReadinessAsync(unbound.ExternalId, Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task RecorderPersistsPartialAndFinalTextAndPublishesOrderedFrames()
    {
        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.IsConfigured.Returns(true);
        dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>()).Returns(new LiveChatDispatchResult(true));
        await using var host = await StartAsync(s => s.AddSingleton(dispatcher));
        string id = await Project(host);
        await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => Post(host, $"/cmd/threads/{id}/messages", new { text = "run", clientCommandId = "once" })));
        await dispatcher.Received(1).DispatchUserMessageAsync(Arg.Is<LiveChatTurnRequest>(t => t.ThreadId == id), Arg.Any<CancellationToken>());
        var recorder = host.Services.GetRequiredService<INoeLiveTranscriptRecorder>();
        var reader = host.Services.GetRequiredService<INoeProjectionReader>();
        var project = Assert.Single((await reader.GetSidebarAsync(_workspace)).Projects);
        await recorder.AppendAssistantDeltaAsync(id, "provider/id", "Hello ");
        var partial = await reader.GetChatPageAsync(project.ProjectId, new(id));
        Assert.True(partial!.Blocks.Last().IsStreaming);
        Assert.Equal("Hello ", partial.Blocks.Last().ContentMarkdown);
        await recorder.AppendAssistantDeltaAsync(id, "provider/id", "world");
        await recorder.CompleteAssistantMessageAsync(id, "provider/id");
        await recorder.CompleteAssistantMessageAsync(id, "provider/id", "duplicate");
        await recorder.RecordUsageAsync(id, "test", 40, 10, 12, 0.02m);
        Assert.Equal("Hello world", (await reader.GetChatPageAsync(project.ProjectId, new(id)))!.Blocks.Last().ContentMarkdown);
        var stats = await reader.GetAnalyticsPageAsync(_workspace, DateTimeOffset.UtcNow.AddHours(-1), DateTimeOffset.UtcNow);
        Assert.Equal(40, stats.TotalInputTokens);
        Assert.Equal(0.02m, stats.TotalEstimatedCostUsd);
        using var db = new SqliteConnection($"Data Source={StreamDb};Pooling=False");
        db.Open();
        using var command = db.CreateCommand();
        command.CommandText = "SELECT kind FROM stream_events ORDER BY stream_seq";
        using var rows = command.ExecuteReader();
        List<string> kinds = [];
        while (rows.Read()) kinds.Add(rows.GetString(0));
        Assert.Contains("message.append", kinds);
        Assert.Contains("thread.status", kinds);
        Assert.Contains("token.delta", kinds);
        Assert.True(kinds.IndexOf("block.final") > kinds.IndexOf("token.delta"));
        Assert.True(kinds.IndexOf("turn.completed") > kinds.IndexOf("block.final"));
    }

    [Fact]
    public async Task RequestsRequireCurrentRevisionAndDocumentsReopenAfterRestart()
    {
        string id;
        await using (var host = await StartAsync())
        {
            id = await Project(host);
            var request = await Post(host, "/cmd/needs-you", new { threadId = id, kind = "approval", title = "Ship?" });
            var url = "/cmd/needs-you/" + Str(request, "requestId");
            await Post(host, url + "/claim", new { revision = 1 });
            using var stale = await host.PostJsonAsync(url + "/approve", """{"revision":1}""");
            Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
            Assert.Equal("answered", Str(await Post(host, url + "/approve", new { expectedRevision = 2 }), "state"));
            await Post(host, "/cmd/drive/solar-wind/save", new { path = "notes.md", content = "first", expectedVersion = 0 });
            var proposal = await Post(host, "/cmd/drive/solar-wind/proposals", new { path = "notes.md", content = "approved version", expectedVersion = 1 });
            Assert.False(string.IsNullOrWhiteSpace(Str(proposal, "proposalId")));
            await Post(host, "/cmd/drive/solar-wind/proposals/" + Str(proposal, "proposalId") + "/approve", new { });
            using var old = await host.PostJsonAsync("/cmd/drive/solar-wind/save", """{"path":"notes.md","content":"oops","expectedVersion":1}""");
            Assert.Equal(HttpStatusCode.Conflict, old.StatusCode);
            var page = await Post(host, "/cmd/library/solar-wind/create", new { title = "Diary", content = "entry" });
            await Post(host, "/cmd/library/solar-wind/" + Str(page, "pageId") + "/pin", new { });
            await Post(host, "/cmd/policy/freeze", new { });
            await Post(host, "/cmd/onboarding/step-1", new { nodeName = "real-node", theme = "light", authorityMode = "mode-b" });
        }
        await using var reopened = await StartAsync();
        var reader = reopened.Services.GetRequiredService<SqliteNoeProjectionReader>();
        Assert.Equal(0, (await reader.GetShellAsync(_workspace)).OpenNeedsYouCount);
        var detail = reader.GetSidePaneDetail(new ThreadId(id));
        var doc = Assert.Single(detail.DriveDocs);
        Assert.Equal(2, doc.Version);
        Assert.Equal("approved version", doc.PreviewMarkdown);
        Assert.Equal("Diary", Assert.Single(detail.LibraryPages).Title);
        Assert.Contains("notes.md", await reopened.Client.GetStringAsync("/api/search?q=approved"));
        var settings = await reader.GetSettingsPageAsync(_workspace);
        Assert.Equal("light", settings.DefaultTheme);
        Assert.Equal(AuthorityMode.Quorum, settings.AuthorityMode);
        var project = Assert.Single((await reader.GetSidebarAsync(_workspace)).Projects);
        var policy = reopened.Services.GetRequiredService<IAdminPolicyStore>();
        Assert.True((await policy.GetOverrideAsync(project.ProjectId, default)).AutoMergeFrozen);
        await Post(reopened, "/cmd/policy/unfreeze", new { });
        Assert.False((await policy.GetOverrideAsync(project.ProjectId, default)).AutoMergeFrozen);
        var readiness = reader.GetOnboardingReadiness();
        Assert.True(readiness.Sqlite);
        Assert.False(readiness.Agent37 || readiness.GitHub || readiness.NetBird || readiness.Vault);
    }

    [Fact]
    public async Task WorkspaceSettingsDetailsUseExplicitWorkspaceWithoutHttpContext()
    {
        await using var host = await StartAsync();
        await Post(host, "/cmd/policy/freeze", new { });
        var reader = host.Services.GetRequiredService<SqliteNoeProjectionReader>();
        var viewer = new Noe.Contracts.Ui.ViewerContext(_user, "Owner", "owner", _workspace, WorkspaceRole.Owner);

        Assert.Empty(reader.GetWorkspaceDetail().PolicyRules);
        Assert.Contains("frozen = true", (await reader.GetWorkspaceDetailAsync(viewer)).PolicyRules);
        Assert.Empty((await reader.GetWorkspaceDetailAsync(viewer with { WorkspaceId = new("ws-other") })).PolicyRules);
    }

    [Fact]
    public async Task VaultMetadataAndImmutableRedactedShareAreReal()
    {
        await using var host = await StartAsync(webRoot: WebRoot());
        string id = await Project(host);
        await Post(host, "/cmd/secrets/set", new { name = "LIVE_KEY", value = "sensitive-123456789" });
        var vaultService = host.Services.GetRequiredService<IVaultService>();
        var vaultActor = new Principal(PrincipalKind.User, _user, WorkspaceRole.Owner, new SessionId("ses-integration"),
            DateTimeOffset.UtcNow.AddMinutes(-1), WorkspaceId: _workspace, IsInstanceAdmin: true);
        var secrets = await vaultService.ListAsync(vaultActor, SecretScope.Global, null, default);
        Assert.True(secrets.IsSuccess);
        Assert.Contains(secrets.Value, s => s.Name == "LIVE_KEY");
        var settingsReader = host.Services.GetRequiredService<SqliteNoeProjectionReader>();
        var owner = new Noe.Contracts.Ui.ViewerContext(_user, "Owner", "owner", _workspace, WorkspaceRole.Owner);
        Assert.Contains((await settingsReader.GetWorkspaceDetailAsync(owner, principal: vaultActor)).Secrets,
            s => s.Name == "LIVE_KEY");
        Assert.Empty((await settingsReader.GetWorkspaceDetailAsync(owner with { WorkspaceId = new("ws-other") },
            principal: vaultActor)).Secrets);
        var vault = await host.Client.GetStringAsync("/settings/vault");
        Assert.DoesNotContain("sensitive-123456789", vault);
        string url = $"/cmd/threads/{id}/messages";
        await Post(host, url, new { text = "public words sensitive-123456789" });
        await Post(host, url, new { text = "internal draft", mode = "aside" });
        var share = await Post(host, "/cmd/shares/create", new { threadId = id });
        await Post(host, url, new { text = "later message" });
        string html = await host.Client.GetStringAsync(Str(share, "url"));
        Assert.Contains("public words", html);
        Assert.Equal(2, html.Split("data:font/woff2;base64,").Length - 1);
        Assert.DoesNotContain("/fonts/", html);
        using var head = await host.Client.SendAsync(new HttpRequestMessage(HttpMethod.Head, Str(share, "url")));
        Assert.Equal(HttpStatusCode.OK, head.StatusCode);
        Assert.Empty(await head.Content.ReadAsByteArrayAsync());
        Assert.DoesNotContain("internal draft", html);
        Assert.DoesNotContain("later message", html);
        Assert.DoesNotContain("sensitive-123456789", html);
        Assert.DoesNotContain("internal draft", await host.Client.GetStringAsync("/api/search?q=internal"));
        await Post(host, "/cmd/shares/revoke", new { snapshotId = Str(share, "snapshotId") });
        Assert.Equal(HttpStatusCode.NotFound, (await host.Client.GetAsync(Str(share, "url"))).StatusCode);
    }

    [Fact]
    public async Task VaultRotationDeletionAndOnboardingUseStepUpAndKeepValuesOutOfWorkspaceState()
    {
        await using var host = await StartAsync();
        const string secret = "onboarding-value-1234567";
        await Post(host, "/cmd/onboarding/step-3", new { agent37ApiKey = secret });
        Assert.DoesNotContain(secret, await host.Client.GetStringAsync("/onboarding"));
        Assert.DoesNotContain(secret, Encoding.UTF8.GetString(File.ReadAllBytes(Database)));
        var service = host.Services.GetRequiredService<IVaultService>();
        var actor = new Principal(PrincipalKind.User, _user, WorkspaceRole.Owner, new SessionId("ses-integration"),
            DateTimeOffset.UtcNow.AddMinutes(-1), WorkspaceId: _workspace, IsInstanceAdmin: true);
        var item = Assert.Single((await service.ListAsync(actor, SecretScope.Global, null, default)).Value);
        Assert.Equal("AGENT37_MANAGEMENT_TOKEN", item.Name);
        string path = "/cmd/secrets/" + item.SecretId.Value + "/delete";
        host.Client.DefaultRequestHeaders.Add("X-No-StepUp", "1");
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync(path, "{}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync("/cmd/secrets/rotate", "{}")).StatusCode);
        host.Client.DefaultRequestHeaders.Remove("X-No-StepUp");
        await Post(host, "/cmd/secrets/rotate", new { });
        await Post(host, path, new { });
        Assert.Empty((await service.ListAsync(actor, SecretScope.Global, null, default)).Value);
    }

    [Fact]
    public async Task LocalSkillsPinTheRegistryDigestAndRejectPathsOutsideTheProject()
    {
        await using var host = await StartAsync(s => s.AddNoeSkills());
        var repo = _directory.CreateSubdirectory("skills-repo");
        var directory = repo.CreateSubdirectory(".noe/skills/build");
        await File.WriteAllTextAsync(Path.Combine(directory.FullName, "SKILL.md"), "Build steps");
        await File.WriteAllTextAsync(Path.Combine(directory.FullName, "extra.txt"), "Extra");
        await Project(host, repo.FullName);
        var result = await Post(host, "/cmd/skills/add", new { name = "solar-build", reference = ".noe/skills/build" });
        var registry = host.Services.GetRequiredService<ISkillRegistry>();
        var manifest = await registry.GetAsync(new(Str(result, "skillId")), default);
        var expected = await SkillBundleHasher.Default.ComputeDirectoryDigestAsync(directory.FullName);
        Assert.Equal(expected.Value.Digest, manifest!.Digest);
        var bad = await host.PostJsonAsync("/cmd/skills/add", """{"name":"outside","reference":"../elsewhere"}""");
        Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
    }

    [Fact]
    public async Task RealGitAndTicketScopedShell()
    {
        if (!OperatingSystem.IsLinux()) return;
        string repo = _directory.CreateSubdirectory("git repo").FullName;
        void Git(params string[] args)
        {
            var start = new ProcessStartInfo("git") { WorkingDirectory = repo, UseShellExecute = false };
            foreach (var arg in args) start.ArgumentList.Add(arg);
            using var process = Process.Start(start)!;
            process.WaitForExit();
            Assert.Equal(0, process.ExitCode);
        }
        Git("init", "-q");
        File.WriteAllText(Path.Combine(repo, "test.txt"), "before\n");
        Git("add", "test.txt");
        Git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "first");
        File.WriteAllText(Path.Combine(repo, "test.txt"), "after\n");
        await using var host = await StartAsync();
        string id = await Project(host, repo);
        var pane = host.Services.GetRequiredService<SqliteNoeProjectionReader>().GetSidePaneDetail(new(id));
        var file = Assert.Single(pane.DiffFiles);
        Assert.Equal("test.txt", file.Path);
        Assert.Equal(1, file.Additions);
        Assert.Equal(1, file.Deletions);
        var ticket = await Post(host, "/api/pty/ticket", new { sandboxId = "local", ptyId = id });
        var tickets = host.Services.GetRequiredService<PtyTicketService>();
        var result = await tickets.TryRedeemAsync(Str(ticket, "ticket"), "local", id);
        Assert.True(result.Succeeded);
        Assert.False(result.Record!.ReadOnly);
        Assert.False((await tickets.TryRedeemAsync(Str(ticket, "ticket"), "local", id)).Succeeded);
        var bridge = host.Services.GetRequiredService<IPtySessionBridge>();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        await using var session = await bridge.AttachAsync(new(_user, _workspace, "local", id, false, InitialCols: 110, InitialRows: 34), timeout.Token);
        await session.WriteInputAsync("stty size; printf 'line1\\nline2\\n'\n"u8.ToArray(), timeout.Token);
        StringBuilder output = new();
        bool resized = false;
        await foreach (var bytes in session.Output.WithCancellation(timeout.Token))
        {
            output.Append(Encoding.UTF8.GetString(bytes.Span));
            if (!resized && output.ToString().Contains("line1\r\nline2\r\n", StringComparison.Ordinal))
            {
                resized = true;
                await session.ResizeAsync(101, 30, timeout.Token);
                await session.WriteInputAsync("pwd; stty size; exit\n"u8.ToArray(), timeout.Token);
            }
        }
        string text = output.ToString();
        Assert.Contains(repo, text);
        Assert.Contains("line1\r\nline2\r\n", text);
        if (Directory.Exists("/dev/pts") && !text.Contains("Inappropriate ioctl"))
        {
            Assert.Contains("34 110", text);
            Assert.Contains("30 101", text);
        }
        await using var ro = await bridge.AttachAsync(new(_user, _workspace, "local", id, true), timeout.Token);
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => ro.WriteInputAsync("exit\n"u8.ToArray()).AsTask());
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => bridge.AttachAsync(new(_user, new("other"), "local", id, false)).AsTask());
    }

    [Fact]
    public async Task LivePagesAndQueueDoNotUseSeedFixtures()
    {
        await new Noe.Data.NoeDbInitializer().InitializeAsync(Database, Path.Combine(_directory.FullName, "backups"));
        await using var host = await StartAsync(s => s.AddNoeSkills());
        string id = await Project(host);
        await Post(host, $"/cmd/threads/{id}/messages", new { text = "later", mode = "queue", clientCommandId = "q1" });
        Assert.DoesNotContain("later", await host.Client.GetStringAsync("/api/search?q=later"));
        await Post(host, $"/cmd/threads/{id}/queue/q1/promote", new { clientCommandId = "q1" });
        await Post(host, $"/cmd/threads/{id}/takeover", new { });
        await Post(host, $"/cmd/threads/{id}/handback", new { });
        await Post(host, $"/cmd/threads/{id}/settle", new { });
        foreach (string path in (string[])["/", "/p/solar-wind", "/onboarding", "/settings", "/settings/vault", "/settings/policy",
            "/settings/mcp", "/settings/skills", "/settings/members", "/audit", "/analytics", "/sandboxes", "/recoverability", "/events"])
        {
            string html = await host.Client.GetStringAsync(path);
            Assert.DoesNotContain("karaziaki-lab", html);
            Assert.DoesNotContain("sbx-us-01", html);
            Assert.DoesNotContain("ses-desktop-01", html);
            Assert.DoesNotContain("vk-2026-q4-01", html);
            Assert.DoesNotContain("hdl-default-pr-flow", html);
            Assert.DoesNotContain("MarioGK/Noe", html);
            Assert.DoesNotContain("/sse/app", html);
        }
        host.Client.DefaultRequestHeaders.Add("X-Test-Viewer", "1");
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync("/cmd/projects", """{"name":"forbidden"}""")).StatusCode);
        var ticket = await Post(host, "/cmd/pty/tickets", new { sandboxId = "local", ptyId = id });
        Assert.True(ticket.GetProperty("readOnly").GetBoolean());
    }

    [Fact]
    public async Task SetupChecksActualServicesAndSavesTheFirstProjectOnlyOnce()
    {
        var github = Substitute.For<IGitHubAppClient>();
        github.ListFailedDeliveriesAsync(Arg.Any<DateTimeOffset>(), Arg.Any<CancellationToken>())
            .Returns(Task.FromResult<IReadOnlyList<GitHubFailedDelivery>>([]));
        github.GetBranchProtectionAsync("acme/solar", "main", Arg.Any<CancellationToken>())
            .Returns(Task.FromResult(new GitHubBranchProtection("acme/solar", "main", true, true, false, [], 1)));
        await using var host = await StartAsync(s => s.AddSingleton(github));
        await Post(host, "/cmd/onboarding/step-2", new { privateUiHost = "ui.example.org", publicWebhookHost = "hooks.example.org" });
        var manifest = await Post(host, "/cmd/onboarding/github/manifest", new { });
        Assert.Equal("https://hooks.example.org/hooks/github", Str(manifest.GetProperty("hook_attributes"), "url"));
        var first = new { repository = "acme/solar", accentColor = "#dd6600" };
        await Post(host, "/cmd/onboarding/step-5", first);
        await Post(host, "/cmd/onboarding/step-5", first);
        var protection = await Post(host, "/cmd/onboarding/github/verify", new { });
        Assert.True(protection.GetProperty("protected").GetBoolean());
        var report = await Post(host, "/cmd/onboarding/readiness", new { });
        Assert.False(report.GetProperty("chatConfigured").GetBoolean());
        Assert.True(report.GetProperty("onboarding").GetProperty("gitHub").GetBoolean());
        Assert.False(report.GetProperty("onboarding").GetProperty("agent37").GetBoolean());
        var reader = host.Services.GetRequiredService<INoeProjectionReader>();
        Assert.Equal("solar", Assert.Single((await reader.GetSidebarAsync(_workspace)).Projects).Slug);
        string onboardingHtml = await host.Client.GetStringAsync("/onboarding");
        Assert.DoesNotContain("hooks.example.com", onboardingHtml);
        Assert.DoesNotContain("/sse/app", onboardingHtml);
    }

    [Fact]
    public async Task IdentityMembershipInvitesAndDeviceRevocationUseTheIdentityStore()
    {
        await using var host = await StartAsync(s => s.AddNoeIdentitySessions());
        var store = host.Services.GetRequiredService<IIdentityStore>();
        var now = DateTimeOffset.UtcNow;
        var other = new UserId("usr-other");
        var second = new SessionId("ses-second");
        await store.ExecuteAsync(tx =>
        {
            tx.PutWorkspace(new(_workspace, "Test workspace", _user, "#112233", now));
            foreach (var id in new[] { _user, other })
            {
                tx.PutUser(new(new(id, id.Value, id.Value, "#112233", now), null, id == _user));
                tx.PutMember(new(_workspace, id, id == _user ? WorkspaceRole.Owner : WorkspaceRole.Viewer, null, now));
            }
            foreach (var id in new[] { new SessionId("ses-integration"), second })
                tx.PutSession(new(new(id, _user, "device-" + id.Value, now, now, now.AddHours(1), Sha256Digest.New(), StepUpVerifiedAt: now),
                    Sha256Digest.New(), now.AddHours(2)));
            return true;
        }, default);
        var invite = await Post(host, "/cmd/members/invite", new { role = "viewer", target = "test@example.org" });
        var members = await host.Client.GetStringAsync("/settings/members");
        Assert.DoesNotContain(Str(invite, "token"), members);
        await Post(host, "/cmd/workspace/invites/" + Str(invite, "inviteId") + "/revoke", new { });
        await Post(host, "/cmd/members/usr-other/role", new { role = "collaborator" });
        Assert.Equal(WorkspaceRole.Collaborator, await store.ExecuteAsync(tx => tx.FindMember(_workspace, other)!.Role, default));
        await Post(host, "/cmd/members/usr-other/remove", new { });
        Assert.NotNull(await store.ExecuteAsync(tx => tx.FindMember(_workspace, other)!.RemovedAt, default));
        Assert.Equal("device-ses-second", (await store.ExecuteAsync(tx => tx.FindSession(second)!.Session.DeviceId, default)));
        await Post(host, "/cmd/sessions/ses-second/revoke", new { });
        Assert.NotNull(await store.ExecuteAsync(tx => tx.FindSession(second)!.Session.RevokedAt, default));
    }

    [Fact]
    public async Task RegistriesAndManualEventsUseServicesAndDoNotPublishDryRuns()
    {
        var bus = Substitute.For<IEventBus>();
        bus.RouteAsync(Arg.Any<NoeEventEnvelope>(), Arg.Any<CancellationToken>()).Returns(ValueTask.FromResult(EventRouting.Context));
        bus.PublishAsync(Arg.Any<NoeEventEnvelope>(), Arg.Any<CancellationToken>()).Returns(call =>
            ValueTask.FromResult(new EventRoutingResult(call.ArgAt<NoeEventEnvelope>(0).EventId, EventRouting.React, [])));
        await using var host = await StartAsync(s =>
        {
            s.AddSingleton(bus);
            s.AddNoeMcpRegistry();
            s.AddNoeSkills();
        });
        await Project(host);
        await Post(host, "/cmd/mcp/add", new { name = "solar-tools", transport = "http", endpoint = "https://example.org/mcp" });
        var installed = await Post(host, "/cmd/skills/add", new { name = "solar-skill", digest = Sha256Digest.Compute("content").Value });
        var mcp = host.Services.GetRequiredService<IMcpRegistry>();
        var server = Assert.Single(await mcp.ListAsync(default));
        Assert.Equal("solar-tools", server.Name);
        var skill = new SkillId(Str(installed, "skillId"));
        Assert.Equal("solar-skill", (await host.Services.GetRequiredService<ISkillRegistry>().GetAsync(skill, default))!.Name);
        Assert.Equal(HttpStatusCode.NotImplemented, (await host.PostJsonAsync("/cmd/skills/sync", "{}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotImplemented, (await host.PostJsonAsync($"/cmd/mcp/{server.ServerId.Value}/sync", "{}")).StatusCode);
        await Post(host, $"/cmd/mcp/{server.ServerId.Value}/remove", new { });
        await Post(host, $"/cmd/skills/{skill.Value}/remove", new { });
        Assert.Empty(await mcp.ListAsync(default));
        Assert.Null(await host.Services.GetRequiredService<ISkillRegistry>().GetAsync(skill, default));
        await Post(host, "/cmd/events/dry-run", new { eventType = "custom.check" });
        await bus.DidNotReceive().PublishAsync(Arg.Any<NoeEventEnvelope>(), Arg.Any<CancellationToken>());
        await Post(host, "/cmd/events/emit", new { emitEventType = "custom.issued", emitPayload = "{}" });
        await bus.Received(1).PublishAsync(Arg.Is<NoeEventEnvelope>(r => r.EventType == "custom.issued"), Arg.Any<CancellationToken>());
        Assert.Contains("custom.issued", await host.Client.GetStringAsync("/api/events"));
        await Post(host, "/cmd/policy/freeze", new { });
        Assert.True((await host.Services.GetRequiredService<INoeProjectionReader>().GetSettingsPageAsync(_workspace)).AutoMergeFrozen);
        Assert.Contains("sqlite", await host.Client.GetStringAsync("/api/doctor"));
    }

    public void Dispose() => _directory.Delete(true);
}
