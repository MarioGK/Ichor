using System.Net;
using System.Net.Http.Headers;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NSubstitute;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Data.Journals;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Secrets.Service;
using Noe.Web.Pages.Host;
using Noe.Web.Projections;
using Noe.Web.Sse;
using Noe.Web.Streaming;

namespace Noe.Web.Tests.Streaming;

/// <summary>Regression tests for the web authorization and command-pipeline findings (FX-WEB-AUTH / R-REU05SEC).</summary>
public sealed class WebAuthSecurityTests
{
    private const string BotThread = "thr-noe-bot";
    private const string Messages = "/cmd/threads/thr-noe-bot/messages";

    private static void SignIn(HttpContext context, DeviceSession? session = null)
    {
        context.User = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim(ClaimTypes.NameIdentifier, SeededIds.UserMario.Value),
            new Claim(ClaimTypes.Role, nameof(WorkspaceRole.Owner)),
            new Claim("noe:workspace", SeededIds.Workspace.Value),
        ], "test"));
        if (session is not null)
            context.Items["noe.viewer"] = session;
    }

    private static DeviceSession SteppedUpSession(SessionId id)
    {
        DateTimeOffset now = DateTimeOffset.UtcNow;
        return new DeviceSession(id, SeededIds.UserMario, "test-device", now, now, now.AddHours(1), Sha256Digest.Compute("test"), StepUpVerifiedAt: now);
    }

    private static Action<IServiceCollection> Authority(WorkspaceRole role = WorkspaceRole.Owner, Action<IServiceCollection>? more = null) => s =>
    {
        s.AddSingleton(StreamingAndPagesEndpointTests.MembershipAuthority(role));
        more?.Invoke(s);
    };

    private static IPolicyEngine AllowAll()
    {
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(Allowed: true, Reason: "test")));
        return policy;
    }

    private static async Task<string> BodyAsync(HttpResponseMessage response) => await response.Content.ReadAsStringAsync();

    // ---- H1: role claims never grant authority outside the demo ------------------------------------------------

    [Fact]
    public async Task H1_ClaimsOnly_WithoutAnAuthority_FailClosed_EvenForAnOwnerClaim()
    {
        await using var host = await AppTestHost.StartAsync(prepare: c => SignIn(c), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");

        using var command = await host.PostJsonAsync(Messages, """{"text":"from a claim"}""");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, command.StatusCode);
        Assert.Contains("identity_unavailable", await BodyAsync(command), StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await host.PostJsonAsync("/cmd/settings/theme", """{"theme":"light"}""")).StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await host.Client.GetAsync("/")).StatusCode);

        // No replay for an unverified viewer either.
        using var sse = await host.Client.GetAsync("/sse/app?cid=" + NoeConnectionIds.New() + "&rev=0", HttpCompletionOption.ResponseHeadersRead);
        Assert.Equal(HttpStatusCode.Unauthorized, sse.StatusCode);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    [Fact]
    public async Task H1_UnavailableAuthority_Is503_AndARemovedMemberIs403()
    {
        var sessions = Substitute.For<IIdentitySessionService>();
        NoeResult<IReadOnlyList<WorkspaceMember>> result = NoeResult<IReadOnlyList<WorkspaceMember>>.Failure(NoeErrorCode.AuthorityUnavailable, "down");
        sessions.ListMembersAsync(Arg.Any<Principal>(), SeededIds.Workspace, Arg.Any<CancellationToken>())
            .Returns(_ => ValueTask.FromResult(result));
        await using var host = await AppTestHost.StartAsync(s => s.AddSingleton(sessions), c => SignIn(c), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await host.PostJsonAsync(Messages, """{"text":"x"}""")).StatusCode);

        result = NoeResult<IReadOnlyList<WorkspaceMember>>.Success([]);
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync(Messages, """{"text":"x"}""")).StatusCode);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    // ---- H3: an unclassified listener is public for live shares -------------------------------------------------

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task H3_LiveShare_IsOnlyServedOnAnExplicitlyPrivateSurface(bool classified)
    {
        using var keys = new StaticShareSigningKeyProvider();
        var store = new InMemoryShareSnapshotStore();
        var source = Substitute.For<IShareSnapshotSourceProvider>();
        source.LoadAsync(Arg.Any<Principal>(), Arg.Any<ShareSnapshotRequest>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult<ShareSnapshotSourceDocument?>(new() { Title = "Frozen excerpt", SourceRef = BotThread }));
        var shares = new ShareSnapshotService(new(), store, new InMemoryShareSnapshotContentStore(), source,
            keys, new ShareSnapshotFreezer(allowUnredactedForTesting: true), new InMemoryShareSnapshotAuditSink());
        await using var host = await AppTestHost.StartAsync(Authority(more: s =>
        {
            s.AddSingleton<IShareSnapshotService>(shares);
            s.AddSingleton<IShareSnapshotStore>(store);
            if (classified)
                s.Configure<NoeWebStreamingOptions>(o => o.ResolveSurface = _ => NoeRequestSurface.Private);
        }), c => SignIn(c), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");

        using var created = await host.PostJsonAsync("/cmd/share/create?threadId=" + BotThread, "{}");
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        using var json = JsonDocument.Parse(await BodyAsync(created));
        string url = json.RootElement.GetProperty("url").GetString()!;

        // The test server is loopback: without an explicit classification that must not make the share private.
        using var shared = await host.Client.GetAsync(url);
        Assert.Equal(classified ? HttpStatusCode.OK : HttpStatusCode.NotFound, shared.StatusCode);
    }

    // ---- H5: secret request fulfillment ---------------------------------------------------------------------------

    private sealed record VaultHost(AppTestHost Host, VaultService Vault, Principal Admin, RequestId Request) : IAsyncDisposable
    {
        public ValueTask DisposeAsync() => Host.DisposeAsync();
    }

    private static async Task<VaultHost> StartVaultHostAsync(IMultiplayerService? multiplayer)
    {
        var session = SessionId.New();
        DeviceSession device = SteppedUpSession(session);
        var admin = new Principal(PrincipalKind.User, SeededIds.UserMario, WorkspaceRole.Owner, session, device.StepUpVerifiedAt,
            WorkspaceId: SeededIds.Workspace, IsInstanceAdmin: true);
        var host = await AppTestHost.StartAsync(Authority(more: s =>
        {
            s.AddSingleton(AllowAll());
            s.AddNoeVaultService();
            if (multiplayer is not null)
                s.AddSingleton(multiplayer);
        }), c => SignIn(c, device), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        var vault = host.Services.GetRequiredService<VaultService>();
        var request = RequestId.New();
        var target = new SecretRequestTarget(request, 3, SeededIds.UserMario, session, SeededIds.ProjectNoe,
            "test", SeededIds.ThreadNoeBot, RunId.New(), PeerId.New(), DateTimeOffset.UtcNow.AddMinutes(5));
        Assert.True((await vault.CreateSecretRequestBindingAsync(admin, target, CancellationToken.None)).IsSuccess);
        return new VaultHost(host, vault, admin, request);
    }

    [Fact]
    public async Task H5_SecretFulfillment_ChecksMultiplayerBeforeBinding()
    {
        await using var vaultHost = await StartVaultHostAsync(multiplayer: null);
        using var reply = await vaultHost.Host.PostJsonAsync("/cmd/secrets/request-fulfill?requestId=" + vaultHost.Request.Value,
            """{"secretValue":"never-bound","expectedVersion":3}""");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, reply.StatusCode);
        Assert.Contains("multiplayer_unavailable", await BodyAsync(reply), StringComparison.Ordinal);

        // The single-use binding is still available: nothing was bound by the failed command.
        var bound = await vaultHost.Vault.BindSecretRequestAsync(vaultHost.Admin, vaultHost.Request, 3, "direct"u8.ToArray(), CancellationToken.None);
        Assert.True(bound.IsSuccess);
        Assert.Equal(0, vaultHost.Host.Events.HeadSeq);
    }

    [Fact]
    public async Task H5_FailedAnswer_IsNeverReportedAnswered_AndTheRetryReusesTheBinding()
    {
        var multiplayer = Substitute.For<IMultiplayerService>();
        var references = new List<string>();
        int attempts = 0;
        multiplayer.AnswerAsync(Arg.Any<Principal>(), Arg.Any<RequestId>(), 3, Arg.Any<string>(), Arg.Any<CancellationToken>())
            .Returns(call =>
            {
                references.Add(call.ArgAt<string>(3));
                return ValueTask.FromResult(++attempts == 1
                    ? NoeResult<NeedsYouClaimResult>.Failure(NoeErrorCode.AuthorityUnavailable, "store offline")
                    : NoeResult<NeedsYouClaimResult>.Success(new(call.ArgAt<RequestId>(1), NeedsYouState.Answered, 4, SeededIds.UserMario, null, null)));
            });
        await using var vaultHost = await StartVaultHostAsync(multiplayer);
        AppTestHost host = vaultHost.Host;
        string url = "/cmd/secrets/request-fulfill?requestId=" + vaultHost.Request.Value;
        const string Body = """{"secretValue":"the-secret","expectedVersion":3}""";

        using var failed = await host.PostJsonAsync(url, Body);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, failed.StatusCode);
        string failure = await BodyAsync(failed);
        Assert.Contains("answer_failed", failure, StringComparison.Ordinal);
        Assert.Contains("\"retryable\":true", failure, StringComparison.Ordinal);
        Assert.DoesNotContain("answered", failure, StringComparison.Ordinal);
        Assert.DoesNotContain("store offline", failure, StringComparison.Ordinal);
        Assert.Equal(0, host.Events.HeadSeq);

        // A different value cannot silently replace what is already bound.
        Assert.Equal(HttpStatusCode.Conflict, (await host.PostJsonAsync(url, """{"secretValue":"other","expectedVersion":3}""")).StatusCode);

        using var retried = await host.PostJsonAsync(url, Body);
        Assert.Equal(HttpStatusCode.Accepted, retried.StatusCode);
        Assert.Contains("answered", await BodyAsync(retried), StringComparison.Ordinal);
        Assert.Equal(2, references.Count);
        Assert.Equal(references[0], references[1]);
        Assert.StartsWith("secret_ref:", references[0], StringComparison.Ordinal);
        StreamEntry answered = Assert.Single(host.Events.Snapshot());
        Assert.Equal(NoeStreamKinds.NeedsYou, answered.Kind);
        Assert.Contains("answered", answered.PayloadJson, StringComparison.Ordinal);
        Assert.DoesNotContain("the-secret", answered.PayloadJson, StringComparison.Ordinal);
        Assert.DoesNotContain("secret_ref:", answered.PayloadJson, StringComparison.Ordinal);
    }

    [Fact]
    public async Task M7_SecretDelete_ValidatesAnExplicitScope_AndAnUnknownIdIsNotFound()
    {
        await using var vaultHost = await StartVaultHostAsync(Substitute.For<IMultiplayerService>());
        AppTestHost host = vaultHost.Host;
        string id = SecretId.New().Value;
        Assert.Equal(HttpStatusCode.BadRequest,
            (await host.PostJsonAsync($"/cmd/secrets/{id}/delete", """{"scope":"project","scopeId":"prj-not-in-this-workspace"}""")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await host.PostJsonAsync($"/cmd/secrets/{id}/delete", "{}")).StatusCode);
    }

    // ---- H9: idempotency ------------------------------------------------------------------------------------------

    /// <summary>An event stream that can be made to fail appends (and has no head position).</summary>
    private sealed class FlakyEventStream(InMemoryNoeEventStream inner) : IEventStream
    {
        public volatile bool Fail;

        public long RetentionFloor => inner.RetentionFloor;

        public void Append(IStreamWriteUnit unit, StreamAppend append)
        {
            if (Fail)
                throw new IOException("stream offline");
            inner.Append(unit, append);
        }

        public ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct) =>
            Fail ? ValueTask.FromException<long>(new IOException("stream offline")) : inner.AppendAsync(append, ct);

        public IAsyncEnumerable<StreamBatch> SubscribeAsync(StreamSubscription subscription, long afterSeq, CancellationToken ct) =>
            inner.SubscribeAsync(subscription, afterSeq, ct);
    }

    private static Action<IServiceCollection> Flaky() => s =>
    {
        s.AddSingleton(sp => new FlakyEventStream(sp.GetRequiredService<InMemoryNoeEventStream>()));
        s.RemoveAll<IEventStream>();
        s.AddSingleton<IEventStream>(sp => sp.GetRequiredService<FlakyEventStream>());
        s.Configure<NoeWebStreamingOptions>(o => o.DemoBotReplies = false);
    };

    [Fact]
    public async Task H9_CommittedMessage_KeepsItsReservation_WhenPublicationFails()
    {
        await using var host = await AppTestHost.StartAsync(Flaky());
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        var stream = host.Services.GetRequiredService<FlakyEventStream>();
        const string Body = """{"text":"Committed exactly once","clientCommandId":"publish-fails"}""";

        stream.Fail = true;
        using var first = await host.PostJsonAsync(Messages, Body);
        Assert.Equal(HttpStatusCode.Accepted, first.StatusCode);
        stream.Fail = false;
        using var retry = await host.PostJsonAsync(Messages, Body);
        Assert.Equal(HttpStatusCode.Accepted, retry.StatusCode);
        Assert.Equal(await BodyAsync(first), await BodyAsync(retry));

        string page = await host.Client.GetStringAsync("/p/noe");
        Assert.Equal(1, Regex.Count(page, "Committed exactly once"));
        Assert.Equal(0, host.Events.HeadSeq); // the retry replayed; it did not append or publish again
    }

    [Fact]
    public async Task H9_ReusedKey_WithAnotherPayload_IsAConflict_AndFieldOrderIsNot()
    {
        await using var host = await AppTestHost.StartAsync(Flaky());
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using var first = await host.PostJsonAsync(Messages, """{"text":"First payload","clientCommandId":"same-key"}""");
        Assert.Equal(HttpStatusCode.Accepted, first.StatusCode);
        using var reordered = await host.PostJsonAsync(Messages, """{"clientCommandId":"same-key","text":"First payload"}""");
        Assert.Equal(HttpStatusCode.Accepted, reordered.StatusCode);
        Assert.Equal(await BodyAsync(first), await BodyAsync(reordered));
        using var other = await host.PostJsonAsync(Messages, """{"text":"Second payload","clientCommandId":"same-key"}""");
        Assert.Equal(HttpStatusCode.Conflict, other.StatusCode);
        Assert.Contains("idempotency_key_reused", await BodyAsync(other), StringComparison.Ordinal);

        string page = await host.Client.GetStringAsync("/p/noe");
        Assert.Equal(1, Regex.Count(page, "First payload"));
        Assert.DoesNotContain("Second payload", page, StringComparison.Ordinal);
        Assert.Equal(1, host.Events.HeadSeq);
    }

    [Fact]
    public async Task H9_IdempotencyKey_KeepsPathCasing()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        host.Client.DefaultRequestHeaders.Add("Idempotency-Key", "case-key");
        Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync("/cmd/needs-you/req-noe-auth-freeze/claim", "{}")).StatusCode);
        // Request ids are case-sensitive: another casing is another resource, not a replay of the first claim.
        Assert.Equal(HttpStatusCode.NotFound, (await host.PostJsonAsync("/cmd/needs-you/REQ-NOE-AUTH-FREEZE/claim", "{}")).StatusCode);
    }

    [Fact]
    public async Task H9_ReplayedRetries_KeepDatastarPatches_AndTheThemeCookie()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        host.Client.DefaultRequestHeaders.Add("Datastar-Request", "true");

        for (int attempt = 0; attempt < 2; attempt++)
        {
            using var theme = await host.PostJsonAsync("/cmd/settings/theme", """{"theme":"light"}""", ("Idempotency-Key", "theme-key"));
            Assert.Equal(HttpStatusCode.OK, theme.StatusCode);
            Assert.Equal("text/event-stream", theme.Content.Headers.ContentType?.MediaType);
            Assert.Contains("datastar-patch-signals", await BodyAsync(theme), StringComparison.Ordinal);
            Assert.Contains(theme.Headers.GetValues("Set-Cookie"), c => c.StartsWith("noe_theme=light", StringComparison.Ordinal));
        }

        for (int attempt = 0; attempt < 2; attempt++)
        {
            using var claim = await host.PostJsonAsync("/cmd/needs-you/req-noe-auth-freeze/claim", "{}", ("Idempotency-Key", "claim-key"));
            Assert.Equal(HttpStatusCode.OK, claim.StatusCode);
            Assert.Equal("text/event-stream", claim.Content.Headers.ContentType?.MediaType);
            Assert.Contains("#needs-you-drawer", await BodyAsync(claim), StringComparison.Ordinal);
        }

        Assert.Equal(1, host.Events.HeadSeq);
    }

    // ---- M16: Needs-you kind/action matrix and atomic state checks ------------------------------------------------

    [Theory]
    [InlineData("req-noe-auth-freeze", "approve")] // a Decision is answered, never approved
    [InlineData("req-noe-protected-path", "answer")] // an Approval is approved, never answered free-form
    public async Task M16_ActionsMustMatchTheRequestKind(string request, string action)
    {
        await using var host = await AppTestHost.StartAsync();
        using var response = await host.PostJsonAsync($"/cmd/needs-you/{request}/{action}", """{"answer":"Yes"}""", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Contains("action_not_allowed_for_kind", await BodyAsync(response), StringComparison.Ordinal);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    [Fact]
    public async Task M16_ResolvedRequests_RejectEveryFurtherAction()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        const string Request = "/cmd/needs-you/req-noe-auth-freeze/";
        Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync(Request + "answer", """{"answer":"Ship it"}""")).StatusCode);
        foreach (string action in new[] { "answer", "claim", "release", "dismiss" })
        {
            using var again = await host.PostJsonAsync(Request + action, """{"answer":"Changed my mind"}""");
            Assert.Equal(HttpStatusCode.Conflict, again.StatusCode);
            Assert.Contains("already_resolved", await BodyAsync(again), StringComparison.Ordinal);
        }
        Assert.Equal(1, host.Events.HeadSeq);
    }

    [Fact]
    public async Task M16_ConcurrentAnswers_ResolveExactlyOnce_AndStaleRevisionsConflict()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        var replies = await Task.WhenAll(Enumerable.Range(0, 8).Select(i =>
            host.PostJsonAsync("/cmd/needs-you/req-noe-auth-freeze/answer", $$"""{"answer":"Answer {{i}}"}""")));
        Assert.Single(replies, r => r.StatusCode == HttpStatusCode.Accepted);
        Assert.All(replies.Where(r => r.StatusCode != HttpStatusCode.Accepted), r => Assert.Equal(HttpStatusCode.Conflict, r.StatusCode));

        var reader = host.Services.GetRequiredService<INoeProjectionReader>();
        var gate = (await reader.GetSidebarAsync(SeededIds.Workspace)).NeedsYou.Single(n => n.RequestId.Value == "req-terra-schema-gate");
        using var stale = await host.PostJsonAsync("/cmd/needs-you/req-terra-schema-gate/claim", $$"""{"expectedRevision":{{gate.Revision + 1000}}}""");
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        Assert.Contains("stale_revision", await BodyAsync(stale), StringComparison.Ordinal);
        using var current = await host.PostJsonAsync("/cmd/needs-you/req-terra-schema-gate/claim", $$"""{"expectedRevision":{{gate.Revision}}}""");
        Assert.Equal(HttpStatusCode.Accepted, current.StatusCode);
    }

    // ---- Medium / low findings --------------------------------------------------------------------------------------

    [Fact]
    public async Task M6_Collaborators_MayStoreSecrets_ButNotRotateTheVault()
    {
        var vault = Substitute.For<IVaultService>();
        vault.WriteAsync(Arg.Any<Principal>(), Arg.Any<SecretScope>(), Arg.Any<string?>(), Arg.Any<string>(), Arg.Any<ReadOnlyMemory<byte>>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<SecretMetadata>.Success(
                new(SecretId.New(), SecretScope.Global, null, "K", 1, VaultKeyId.New(), DateTimeOffset.UtcNow))));
        await using var host = await AppTestHost.StartAsync(Authority(WorkspaceRole.Collaborator, s => s.AddSingleton(vault)),
            c => SignIn(c, SteppedUpSession(SessionId.New())), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync("/cmd/secrets/set", """{"name":"K","value":"v"}""")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync("/cmd/secrets/rotate", "{}")).StatusCode);
        await vault.Received(1).WriteAsync(Arg.Is<Principal>(p => p.WorkspaceRole == WorkspaceRole.Collaborator && p.WorkspaceId == SeededIds.Workspace),
            SecretScope.Global, null, "K", Arg.Any<ReadOnlyMemory<byte>>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task M9_TakeoverAndCompact_AreSimulatedOnlyInTheDemo()
    {
        await using var host = await AppTestHost.StartAsync(Authority(), c => SignIn(c), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        foreach (string action in new[] { "takeover", "handback", "compact" })
            Assert.Equal(HttpStatusCode.ServiceUnavailable, (await host.PostJsonAsync($"/cmd/threads/{BotThread}/{action}", "{}")).StatusCode);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    [Fact]
    public async Task M12_Interrupt_IsSupportedInTheDemo_AndExplicitlyUnavailableElsewhere()
    {
        await using (var demo = await AppTestHost.StartAsync())
        {
            using var reply = await demo.PostJsonAsync(Messages, """{"mode":"interrupt","text":"Stop and do this instead"}""", ("X-Noe-Csrf", "1"));
            Assert.Equal(HttpStatusCode.Accepted, reply.StatusCode);
            Assert.Contains("\"interrupted\":", await BodyAsync(reply), StringComparison.Ordinal);
        }

        await using var host = await AppTestHost.StartAsync(Authority(), c => SignIn(c), demo: false);
        using var unavailable = await host.PostJsonAsync(Messages, """{"mode":"interrupt","text":"Stop"}""", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.ServiceUnavailable, unavailable.StatusCode);
        Assert.Contains("interrupt_unavailable", await BodyAsync(unavailable), StringComparison.Ordinal);
    }

    [Fact]
    public async Task M13_QueuedDrafts_CanBeDiscarded()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync(Messages, """{"mode":"queued","text":"Later","clientCommandId":"q-1"}""")).StatusCode);
        using var discarded = await host.PostJsonAsync($"/cmd/threads/{BotThread}/queue/q-1/discard", "{}");
        Assert.Equal(HttpStatusCode.Accepted, discarded.StatusCode);
        Assert.Contains("discarded", await BodyAsync(discarded), StringComparison.Ordinal);
        using var promote = await host.PostJsonAsync(Messages, """{"mode":"send","promoteFromCommandId":"q-1","clientCommandId":"q-1"}""");
        Assert.Equal(HttpStatusCode.Conflict, promote.StatusCode);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    [Fact]
    public async Task M14_RevisionIsOmitted_WhenTheStreamHasNoPosition()
    {
        static JsonElement Signals(string html)
        {
            Match match = Regex.Match(html, "<body data-signals=\"([^\"]*)\"");
            Assert.True(match.Success);
            return JsonDocument.Parse(WebUtility.HtmlDecode(match.Groups[1].Value)).RootElement.Clone();
        }

        await using (var known = await AppTestHost.StartAsync())
            Assert.True(Signals(await known.Client.GetStringAsync("/p/noe")).TryGetProperty("_rev", out _));

        await using var unknown = await AppTestHost.StartAsync(Flaky());
        Assert.False(Signals(await unknown.Client.GetStringAsync("/p/noe")).TryGetProperty("_rev", out _));
    }

    [Fact]
    public async Task M15_PaneHistory_TargetsThePaneTranscriptOfThatThread()
    {
        await using var host = await AppTestHost.StartAsync();
        string pane = await host.Client.GetStringAsync("/frag/threads/thr-noe-settled-01/history?limit=1&target=pane");
        Assert.Contains("data: selector #pane [role=\"feed\"][data-thread-id=\"thr-noe-settled-01\"]", pane, StringComparison.Ordinal);
        Assert.DoesNotContain("data: selector #messages", pane, StringComparison.Ordinal);
    }

    private sealed class ManualTime(DateTimeOffset now) : TimeProvider
    {
        private DateTimeOffset _now = now;

        public override DateTimeOffset GetUtcNow() => _now;

        public void Advance(TimeSpan by) => _now += by;
    }

    [Fact]
    public async Task M13_QueuedDrafts_ExpireAndAreBoundedPerThread()
    {
        var time = new ManualTime(DateTimeOffset.UtcNow);
        await using var host = await AppTestHost.StartAsync(s =>
        {
            s.RemoveAll<TimeProvider>();
            s.AddSingleton<TimeProvider>(time);
        });
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");

        using var queued = await host.PostJsonAsync(Messages, """{"mode":"queued","text":"Stale draft","clientCommandId":"q-ttl"}""");
        Assert.Equal(HttpStatusCode.Accepted, queued.StatusCode);
        Assert.Contains("expiresAt", await BodyAsync(queued), StringComparison.Ordinal);
        time.Advance(NoeDemoState.QueuedDraftTtl + TimeSpan.FromMinutes(1));
        Assert.Equal(HttpStatusCode.Conflict,
            (await host.PostJsonAsync(Messages, """{"mode":"send","promoteFromCommandId":"q-ttl","clientCommandId":"q-ttl"}""")).StatusCode);

        for (int i = 0; i < NoeDemoState.MaxQueuedDraftsPerThread; i++)
            Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync(Messages, $$"""{"mode":"queued","text":"Draft {{i}}","clientCommandId":"q-{{i}}"}""")).StatusCode);
        using var full = await host.PostJsonAsync(Messages, """{"mode":"queued","text":"One too many","clientCommandId":"q-over"}""");
        Assert.Equal(HttpStatusCode.TooManyRequests, full.StatusCode);
        Assert.Contains("queue_full", await BodyAsync(full), StringComparison.Ordinal);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    [Fact]
    public async Task M8_UploadReceipts_ArePersistedNextToTheCas_OwnerOnly()
    {
        string directory = Path.Combine(AppContext.BaseDirectory, Guid.NewGuid().ToString("N"));
        Task<AppTestHost> StartAsync() => AppTestHost.StartAsync(
            Authority(more: s => s.AddSingleton(new AttachmentCasStore(new JournalStorageOptions { DataDirectory = directory }))),
            c => SignIn(c), demo: false);
        try
        {
            string digest;
            await using (var first = await StartAsync())
            {
                first.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
                using var form = new MultipartFormDataContent();
                form.Add(new ByteArrayContent("persisted attachment"u8.ToArray()), "file", "notes.txt");
                form.Add(new StringContent(BotThread), "threadId");
                using var uploaded = await first.Client.PostAsync("/api/uploads", form);
                Assert.Equal(HttpStatusCode.Created, uploaded.StatusCode);
                using var receipt = JsonDocument.Parse(await BodyAsync(uploaded));
                digest = receipt.RootElement.GetProperty("sha256").GetString()!;
            }

            // A restarted host (a fresh in-memory state) still honours the receipt it persisted.
            await using var second = await StartAsync();
            second.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
            string payload = $$"""{"attachments":[{"name":"notes.txt","sha256":"{{digest}}"}]}""";
            Assert.Equal(HttpStatusCode.BadRequest, (await second.PostJsonAsync(Messages, payload.Replace("notes.txt", "other.txt", StringComparison.Ordinal))).StatusCode);
            Assert.Equal(HttpStatusCode.Accepted, (await second.PostJsonAsync(Messages, payload)).StatusCode);

            string receipts = Path.Combine(second.Services.GetRequiredService<AttachmentCasStore>().CasRootPath, ".receipts");
            string file = Assert.Single(Directory.GetFiles(receipts));
            Assert.DoesNotContain(digest, Path.GetFileName(file), StringComparison.Ordinal);
            if (!OperatingSystem.IsWindows())
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(file));
        }
        finally
        {
            if (Directory.Exists(directory))
                Directory.Delete(directory, recursive: true);
        }
    }

    [Theory]
    [InlineData("/cmd/recoverability/reconcile?tile=backups-drills")]
    [InlineData("/cmd/ledger/reconcile?tile=unknown")]
    public async Task M17_Reconcile_RejectsTilesWithoutAReconcileOperation(string url)
    {
        await using var host = await AppTestHost.StartAsync();
        using var response = await host.PostJsonAsync(url, "{}", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Contains("unsupported_tile", await BodyAsync(response), StringComparison.Ordinal);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    [Fact]
    public async Task M18_FatMorph_RendersWithTheVerifiedRole()
    {
        foreach (var (role, owner) in new[] { (WorkspaceRole.Owner, true), (WorkspaceRole.Viewer, false) })
        {
            await using var host = await AppTestHost.StartAsync(Authority(role), demo: false);
            var tabs = host.Services.GetRequiredService<NoeTabRouteRegistry>();
            Assert.True(NoeAppRoute.TryParse("/p/noe", null, out NoeAppRoute route));
            tabs.Record(SeededIds.UserMario, "tab-role", route, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot);
            var http = new DefaultHttpContext { RequestServices = host.Services };
            http.Connection.RemoteIpAddress = IPAddress.Loopback;
            SignIn(http);
            var context = new FatMorphContext(http, "tab-role", new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All),
                TopicSet.All, FatMorphReason.LagExceeded, 1, 5, 1);

            string frame = Encoding.UTF8.GetString(await host.Services.GetRequiredService<NoeFatMorphProvider>().RenderAsync(context, 5, CancellationToken.None));

            // Only an owner may release a request another member claimed (req-noe-protected-path is Elena's).
            Assert.Equal(owner, frame.Contains("/cmd/needs-you/req-noe-protected-path/release", StringComparison.Ordinal));
        }
    }

    [Fact]
    public async Task L19_DemoAcknowledgesOnlyKnownOperations()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.NotFound, (await host.PostJsonAsync("/cmd/definitely/not/a/command", "{}")).StatusCode);
        using var known = await host.PostJsonAsync("/cmd/skills/sync", "{}");
        Assert.Equal(HttpStatusCode.Accepted, known.StatusCode);
        Assert.Contains("simulated", await BodyAsync(known), StringComparison.Ordinal);
    }

    [Fact]
    public async Task L20_VaultRotation_RejectsLegacyNamedSecretPayloads()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using var legacy = await host.PostJsonAsync("/cmd/secrets/rotate", """{"name":"API_KEY","value":"new"}""");
        Assert.Equal(HttpStatusCode.BadRequest, legacy.StatusCode);
        Assert.Contains("unsupported_fields", await BodyAsync(legacy), StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync("/cmd/secrets/rotate", "{}")).StatusCode);
    }
}
