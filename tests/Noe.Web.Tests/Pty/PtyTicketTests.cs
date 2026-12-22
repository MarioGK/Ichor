using System.Buffers.Text;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Runtime.CompilerServices;
using System.Security.Claims;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Pty;
using NSubstitute;

namespace Noe.Web.Tests.Pty;

public sealed class PtyTicketTests
{
    private static readonly DateTimeOffset BaseTime = new(2026, 12, 18, 17, 0, 0, TimeSpan.Zero);
    private static readonly UserId UserAlice = new("user-alice");
    private static readonly UserId UserBob = new("user-bob");
    private static readonly WorkspaceId WorkspaceMain = new("ws-main");

    // -------------------------------------------------------------------------
    // Unit tests: SHA-256-only storage, redaction, TTL, cap, validation, race, mismatch burn
    // -------------------------------------------------------------------------

    [Fact]
    public async Task TicketService_StoresOnlySha256Hash_AndRedactsPlaintextFromToStringAndLogs()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var store = new InMemoryPtyTicketStore();
        var options = new PtyTicketOptions();
        var logger = new CapturingLogger<PtyTicketService>();
        var service = new PtyTicketService(store, options, clock, logger);

        PtyTicketIssueResult issued = await service.IssueAsync(
            UserAlice, WorkspaceMain, "sb-01.main", "pty_01", readOnly: false);

        Assert.True(issued.Succeeded);
        Assert.NotNull(issued.Ticket);

        string plaintext = issued.Ticket!.Ticket;
        Assert.Equal(43, plaintext.Length);
        Assert.DoesNotContain('+', plaintext);
        Assert.DoesNotContain('/', plaintext);
        Assert.DoesNotContain('=', plaintext);
        Assert.Equal(32, Base64Url.DecodeFromChars(plaintext).Length);
        Assert.Equal("/ws/pty/sb-01.main/pty_01", issued.Ticket.WsPath);
        Assert.DoesNotContain(plaintext, issued.Ticket.WsPath, StringComparison.Ordinal);

        // Store holds ONLY the 64-char SHA-256 hex digest, never the plaintext ticket.
        IReadOnlyCollection<PtyTicketRecord> records = store.SnapshotRecords();
        PtyTicketRecord stored = Assert.Single(records);
        Assert.Equal(64, stored.TicketHash.Value.Length);
        Assert.Equal(issued.Ticket.TicketHash, stored.TicketHash);
        Assert.NotEqual(plaintext, stored.TicketHash.Value);
        Assert.DoesNotContain(plaintext, stored.ToString(), StringComparison.Ordinal);
        Assert.Equal(UserAlice, stored.UserId);
        Assert.Equal(WorkspaceMain, stored.WorkspaceId);
        Assert.Equal("sb-01.main", stored.SandboxId);
        Assert.Equal("pty_01", stored.PtyId);
        Assert.False(stored.ReadOnly);
        Assert.Equal(BaseTime, stored.IssuedAtUtc);
        Assert.Equal(BaseTime + TimeSpan.FromSeconds(30), stored.ExpiresAtUtc);

        // Plaintext ticket must never leak via ToString() on any model.
        Assert.DoesNotContain(plaintext, issued.Ticket.ToString(), StringComparison.Ordinal);
        Assert.Contains("[REDACTED]", issued.Ticket.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(plaintext, issued.ToString(), StringComparison.Ordinal);

        var response = new PtyTicketIssueResponse(
            plaintext,
            issued.Ticket.ExpiresAtUtc,
            issued.Ticket.ReadOnly,
            issued.Ticket.WsPath);
        Assert.DoesNotContain(plaintext, response.ToString(), StringComparison.Ordinal);
        Assert.Contains("[REDACTED]", response.ToString(), StringComparison.Ordinal);

        // Redeem and verify logs never contain plaintext ticket.
        PtyTicketRedeemResult redeemed = await service.TryRedeemAsync(plaintext, "sb-01.main", "pty_01");
        Assert.True(redeemed.Succeeded);
        Assert.All(logger.Messages, msg => Assert.DoesNotContain(plaintext, msg, StringComparison.Ordinal));
    }

    [Fact]
    public async Task TicketService_ExpiresTicketsAtExactTtlBoundary_UsingFakeTimeProvider()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var store = new InMemoryPtyTicketStore();
        var service = new PtyTicketService(store, new PtyTicketOptions { TicketTtl = TimeSpan.FromSeconds(30) }, clock);

        PtyTicketIssueResult t1 = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-1", "pty-1", readOnly: false);
        PtyTicketIssueResult t2 = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-1", "pty-2", readOnly: false);
        Assert.True(t1.Succeeded);
        Assert.True(t2.Succeeded);

        // At +29s, t1 is still valid.
        clock.Advance(TimeSpan.FromSeconds(29));
        PtyTicketRedeemResult r1 = await service.TryRedeemAsync(t1.Ticket!.Ticket, "sb-1", "pty-1");
        Assert.True(r1.Succeeded);

        // At +30s (exact expiry boundary), t2 is expired and removed.
        clock.Advance(TimeSpan.FromSeconds(1));
        PtyTicketRedeemResult r2 = await service.TryRedeemAsync(t2.Ticket!.Ticket, "sb-1", "pty-2");
        Assert.False(r2.Succeeded);
        Assert.Equal(PtyTicketRedeemStatus.Expired, r2.Status);
        Assert.Equal(0, store.ActiveCount);
    }

    [Fact]
    public async Task TicketService_EnforcesMaxActiveTicketsPerUser_AndPrunesExpiredLazily()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var store = new InMemoryPtyTicketStore();
        var options = new PtyTicketOptions
        {
            TicketTtl = TimeSpan.FromSeconds(30),
            MaxActiveTicketsPerUser = 32,
        };
        var service = new PtyTicketService(store, options, clock);

        for (int i = 0; i < 32; i++)
        {
            PtyTicketIssueResult ok = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-cap", $"pty-{i}", readOnly: false);
            Assert.True(ok.Succeeded, $"Ticket {i} should succeed");
        }

        // 33rd ticket for Alice is rejected.
        PtyTicketIssueResult capped = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-cap", "pty-32", readOnly: false);
        Assert.False(capped.Succeeded);
        Assert.Equal(PtyTicketIssueStatus.TooManyActiveTickets, capped.Status);

        // Another user (Bob) is unaffected by Alice's cap.
        PtyTicketIssueResult bobOk = await service.IssueAsync(UserBob, WorkspaceMain, "sb-cap", "pty-0", readOnly: false);
        Assert.True(bobOk.Succeeded);

        // Advance past TTL: expired tickets are pruned lazily on next issue (no background timers).
        clock.Advance(TimeSpan.FromSeconds(31));
        PtyTicketIssueResult afterExpiry = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-cap", "pty-new", readOnly: false);
        Assert.True(afterExpiry.Succeeded);
    }

    [Theory]
    [InlineData("")]
    [InlineData(" ")]
    [InlineData(".")]
    [InlineData("..")]
    [InlineData("sb..1")]
    [InlineData("../escape")]
    [InlineData("sb/nested")]
    [InlineData("sb\\nested")]
    [InlineData("sb with space")]
    [InlineData("sb\t1")]
    [InlineData("sb\n1")]
    [InlineData("sb\0null")]
    [InlineData("sb?query=1")]
    [InlineData("sb#frag")]
    [InlineData("sb%20encoded")]
    [InlineData("sändbox")]
    public async Task TicketService_RejectsInvalidSandboxAndPtyIds(string badId)
    {
        var service = new PtyTicketService(new InMemoryPtyTicketStore(), new PtyTicketOptions(), new FakeTimeProvider(BaseTime));

        PtyTicketIssueResult badSandbox = await service.IssueAsync(UserAlice, WorkspaceMain, badId, "pty-1", readOnly: false);
        Assert.False(badSandbox.Succeeded);
        Assert.Equal(PtyTicketIssueStatus.InvalidTarget, badSandbox.Status);

        PtyTicketIssueResult badPty = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-1", badId, readOnly: false);
        Assert.False(badPty.Succeeded);
        Assert.Equal(PtyTicketIssueStatus.InvalidTarget, badPty.Status);
    }

    [Fact]
    public async Task TicketService_RejectsOverlongIds_AndAcceptsBoundary128Chars()
    {
        var service = new PtyTicketService(new InMemoryPtyTicketStore(), new PtyTicketOptions(), new FakeTimeProvider(BaseTime));

        string maxValid = new('a', 128);
        string tooLong = new('a', 129);

        PtyTicketIssueResult ok = await service.IssueAsync(UserAlice, WorkspaceMain, maxValid, maxValid, readOnly: false);
        Assert.True(ok.Succeeded);

        PtyTicketIssueResult failSandbox = await service.IssueAsync(UserAlice, WorkspaceMain, tooLong, "pty-1", readOnly: false);
        Assert.False(failSandbox.Succeeded);
        Assert.Equal(PtyTicketIssueStatus.InvalidTarget, failSandbox.Status);

        PtyTicketIssueResult failPty = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-1", tooLong, readOnly: false);
        Assert.False(failPty.Succeeded);
        Assert.Equal(PtyTicketIssueStatus.InvalidTarget, failPty.Status);
    }

    [Fact]
    public async Task TicketService_RejectsMalformedAndNonCanonicalBase64Url_WithoutThrowing()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var service = new PtyTicketService(new InMemoryPtyTicketStore(), new PtyTicketOptions(), clock);

        PtyTicketIssueResult issued = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-1", "pty-1", readOnly: false);
        Assert.True(issued.Succeeded);
        string validTicket = issued.Ticket!.Ticket;

        // Flip one of the 2 unused trailing bits of the 43rd base64url character to create a non-canonical spelling.
        const string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        int lastIdx = alphabet.IndexOf(validTicket[^1]);
        char nonCanonicalLast = alphabet[lastIdx | 0b01];
        string nonCanonicalTicket = validTicket[..^1] + nonCanonicalLast;

        string?[] malformedInputs =
        [
            null,
            "",
            "   ",
            "short",
            validTicket + "=",                       // padded
            validTicket.Replace('-', '+'),           // standard base64 char
            validTicket[..^1] + "/",                 // standard base64 char
            nonCanonicalTicket,                      // non-canonical trailing bits
            new string('A', 42),                     // wrong length
            new string('A', 44),                     // wrong length
            new string('A', 512),                    // exceeds MaxTicketLength
            "invalid\r\nheader-injection-attempt-1234567",
            "🔥🔥🔥not-ascii-base64url-ticket-value-12345",
        ];

        foreach (string? candidate in malformedInputs)
        {
            if (candidate == validTicket)
            {
                continue;
            }

            PtyTicketRedeemResult result = await service.TryRedeemAsync(candidate, "sb-1", "pty-1");
            Assert.False(result.Succeeded);
            Assert.Equal(PtyTicketRedeemStatus.Malformed, result.Status);
        }

        // Valid ticket was untouched by malformed attempts and still redeems once.
        PtyTicketRedeemResult ok = await service.TryRedeemAsync(validTicket, "sb-1", "pty-1");
        Assert.True(ok.Succeeded);
    }

    [Fact]
    public async Task TicketService_32WayConcurrentRedeemRace_AllowsExactlyOneWinner()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var store = new InMemoryPtyTicketStore();
        var service = new PtyTicketService(store, new PtyTicketOptions(), clock);

        PtyTicketIssueResult issued = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-race", "pty-race", readOnly: false);
        Assert.True(issued.Succeeded);
        string ticket = issued.Ticket!.Ticket;

        const int contenders = 32;
        using var startGate = new ManualResetEventSlim(false);
        Task<PtyTicketRedeemResult>[] tasks = new Task<PtyTicketRedeemResult>[contenders];

        for (int i = 0; i < contenders; i++)
        {
            tasks[i] = Task.Run(async () =>
            {
                startGate.Wait();
                return await service.TryRedeemAsync(ticket, "sb-race", "pty-race");
            });
        }

        startGate.Set();
        PtyTicketRedeemResult[] results = await Task.WhenAll(tasks);

        int winners = results.Count(r => r.Succeeded);
        int losers = results.Count(r => !r.Succeeded);
        Assert.Equal(1, winners);
        Assert.Equal(contenders - 1, losers);
        Assert.Equal(0, store.ActiveCount);
    }

    [Fact]
    public async Task TicketService_BurnsTicketOnSandboxOrPtyMismatch()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var store = new InMemoryPtyTicketStore();
        var service = new PtyTicketService(store, new PtyTicketOptions(), clock);

        // Wrong sandboxId burns ticket.
        PtyTicketIssueResult t1 = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-A", "pty-A", readOnly: false);
        PtyTicketRedeemResult wrongSandbox = await service.TryRedeemAsync(t1.Ticket!.Ticket, "sb-B", "pty-A");
        Assert.False(wrongSandbox.Succeeded);
        Assert.Equal(PtyTicketRedeemStatus.TargetMismatch, wrongSandbox.Status);

        PtyTicketRedeemResult retryCorrect1 = await service.TryRedeemAsync(t1.Ticket.Ticket, "sb-A", "pty-A");
        Assert.False(retryCorrect1.Succeeded);
        Assert.Equal(PtyTicketRedeemStatus.NotFound, retryCorrect1.Status);

        // Wrong ptyId burns ticket.
        PtyTicketIssueResult t2 = await service.IssueAsync(UserAlice, WorkspaceMain, "sb-A", "pty-A", readOnly: false);
        PtyTicketRedeemResult wrongPty = await service.TryRedeemAsync(t2.Ticket!.Ticket, "sb-A", "pty-B");
        Assert.False(wrongPty.Succeeded);
        Assert.Equal(PtyTicketRedeemStatus.TargetMismatch, wrongPty.Status);

        PtyTicketRedeemResult retryCorrect2 = await service.TryRedeemAsync(t2.Ticket.Ticket, "sb-A", "pty-A");
        Assert.False(retryCorrect2.Succeeded);
        Assert.Equal(PtyTicketRedeemStatus.NotFound, retryCorrect2.Status);
        Assert.Equal(0, store.ActiveCount);
    }

    // -------------------------------------------------------------------------
    // Unit tests: Authorization seam (DefaultPtyAccessAuthorizer)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task DefaultPtyAccessAuthorizer_DeniesUnauthenticatedByDefault_AndEnforcesViewerAndDemoReadOnly()
    {
        var defaultOptions = new PtyTicketOptions();
        var authorizer = new DefaultPtyAccessAuthorizer(defaultOptions);

        // 1. Unauthenticated denied by default (even on loopback).
        var anonLoopback = new DefaultHttpContext();
        anonLoopback.Connection.RemoteIpAddress = IPAddress.Loopback;
        anonLoopback.Request.Host = new HostString("127.0.0.1", 5000);
        PtyAccessDecision anonDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(anonLoopback, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.False(anonDecision.Allowed);
        Assert.Equal(StatusCodes.Status401Unauthorized, anonDecision.FailureStatusCode);

        // 2. Authenticated Collaborator requesting interactive -> ReadOnly = false.
        var collabCtx = CreateAuthenticatedContext("user-collab", "ws-1", "Collaborator");
        PtyAccessDecision collabDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(collabCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.True(collabDecision.Allowed);
        Assert.False(collabDecision.ReadOnly);
        Assert.Equal(new UserId("user-collab"), collabDecision.UserId);
        Assert.Equal(new WorkspaceId("ws-1"), collabDecision.WorkspaceId);

        // 3. Authenticated Owner requesting readOnly = true -> ReadOnly = true.
        var ownerCtx = CreateAuthenticatedContext("user-owner", "ws-1", "Owner");
        PtyAccessDecision ownerRoDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(ownerCtx, "sb-1", "pty-1", RequestedReadOnly: true));
        Assert.True(ownerRoDecision.Allowed);
        Assert.True(ownerRoDecision.ReadOnly);

        // 4. Authenticated Viewer requesting readOnly = false -> FORCED ReadOnly = true.
        var viewerCtx = CreateAuthenticatedContext("user-viewer", "ws-1", "Viewer");
        PtyAccessDecision viewerDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(viewerCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.True(viewerDecision.Allowed);
        Assert.True(viewerDecision.ReadOnly);

        // 5. Authenticated principal with missing role -> fail-safe ReadOnly = true.
        var noRoleCtx = CreateAuthenticatedContext("user-norole", "ws-1", role: null);
        PtyAccessDecision noRoleDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(noRoleCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.True(noRoleDecision.Allowed);
        Assert.True(noRoleDecision.ReadOnly);

        // 6. Explicit loopback demo mode -> allowed on loopback, FORCED ReadOnly = true, denied on non-loopback.
        var demoAuthorizer = new DefaultPtyAccessAuthorizer(new PtyTicketOptions
        {
            AllowAnonymousLoopbackDemo = true,
        });

        PtyAccessDecision demoAllowed = await demoAuthorizer.AuthorizeAsync(
            new PtyAccessRequest(anonLoopback, "sb-demo", "pty-demo", RequestedReadOnly: false));
        Assert.True(demoAllowed.Allowed);
        Assert.True(demoAllowed.ReadOnly);

        var anonRemote = new DefaultHttpContext();
        anonRemote.Connection.RemoteIpAddress = IPAddress.Parse("203.0.113.10");
        anonRemote.Request.Host = new HostString("127.0.0.1", 5000);
        PtyAccessDecision remoteDenied = await demoAuthorizer.AuthorizeAsync(
            new PtyAccessRequest(anonRemote, "sb-demo", "pty-demo", RequestedReadOnly: false));
        // 7. IPv4-mapped IPv6 loopback (::ffff:127.0.0.1) is accepted for demo mode; non-loopback IPv4-mapped is denied.
        var ipv4MappedLoopback = new DefaultHttpContext();
        ipv4MappedLoopback.Connection.RemoteIpAddress = IPAddress.Parse("::ffff:127.0.0.1");
        ipv4MappedLoopback.Request.Host = new HostString("[::ffff:127.0.0.1]:5000");
        PtyAccessDecision mappedAllowed = await demoAuthorizer.AuthorizeAsync(
            new PtyAccessRequest(ipv4MappedLoopback, "sb-demo", "pty-demo", RequestedReadOnly: false));
        Assert.True(mappedAllowed.Allowed);
        Assert.True(mappedAllowed.ReadOnly);

        var ipv4MappedRemote = new DefaultHttpContext();
        ipv4MappedRemote.Connection.RemoteIpAddress = IPAddress.Parse("::ffff:203.0.113.10");
        ipv4MappedRemote.Request.Host = new HostString("127.0.0.1", 5000);
        PtyAccessDecision mappedRemoteDenied = await demoAuthorizer.AuthorizeAsync(
            new PtyAccessRequest(ipv4MappedRemote, "sb-demo", "pty-demo", RequestedReadOnly: false));
        Assert.False(mappedRemoteDenied.Allowed);
        Assert.Equal(StatusCodes.Status401Unauthorized, mappedRemoteDenied.FailureStatusCode);

        // 8. HttpContext marked by NoeHostGuardsMiddleware as IsNoeAnonymousDemo is honored on loopback (always read-only).
        var guardOptions = new NoeHostGuardOptions { AllowAnonymousLoopbackDemo = true };
        guardOptions.AllowedHosts.Add("localhost:5000");
        var guardMiddleware = new NoeHostGuardsMiddleware(
            _ => Task.CompletedTask,
            new HostOriginCsrfGuard(guardOptions),
            new NoeHostGuardsMiddlewareOptions { ResolveSurface = _ => NoeRequestSurface.Loopback });

        var guardDemoCtx = new DefaultHttpContext();
        guardDemoCtx.Request.Method = "GET";
        guardDemoCtx.Request.Path = "/";
        guardDemoCtx.Request.Scheme = "http";
        guardDemoCtx.Connection.RemoteIpAddress = IPAddress.Parse("::ffff:127.0.0.1");
        guardDemoCtx.Request.Host = new HostString("localhost", 5000);
        await guardMiddleware.InvokeAsync(guardDemoCtx);
        Assert.True(guardDemoCtx.IsNoeAnonymousDemo());

        PtyAccessDecision guardDemoDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(guardDemoCtx, "sb-demo", "pty-demo", RequestedReadOnly: false));
        Assert.True(guardDemoDecision.Allowed);
        Assert.True(guardDemoDecision.ReadOnly);
    }

    [Fact]
    public async Task DefaultPtyAccessAuthorizer_FailsClosedOnInvalidWorkspaceInHostPrincipal_AndResolvesRoleFromIdentityService()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var identityStore = new InMemoryIdentityStore();
        var identityOptions = new IdentitySessionOptions { PassphraseIterations = PassphraseVerifier.MinimumIterations };
        var identityService = new IdentitySessionService(identityStore, Options.Create(identityOptions), clock);

        var systemActor = new Principal(PrincipalKind.System);
        var passphrase = "correct horse battery staple".AsMemory();
        var ua = IdentityTokens.ComputeUserAgentDigest("PtyTest/1.0");

        UserAccount alice = (await identityService.CreateUserAsync(systemActor, "Alice", "alice", passphrase, CancellationToken.None)).Value;
        IssuedDeviceSession aliceSession = (await identityService.OpenSessionWithTokenAsync(alice.UserId, passphrase, "dev-a", ua, null, CancellationToken.None)).Value;
        Principal aliceActor = IdentitySessionService.ToPrincipal(aliceSession.Session);

        WorkspaceDescriptor ws = (await identityService.CreateWorkspaceAsync(aliceActor, "Main", "#14b8a6", CancellationToken.None)).Value;
        IssuedInvite bobInvite = (await identityService.CreateInviteAsync(aliceActor, ws.WorkspaceId, WorkspaceRole.Viewer, TimeSpan.FromHours(1), CancellationToken.None)).Value;
        UserAccount bob = (await identityService.AcceptInviteAsync(bobInvite.Token, "Bob", "bob", passphrase, CancellationToken.None)).Value;
        IssuedDeviceSession bobSession = (await identityService.OpenSessionWithTokenAsync(bob.UserId, passphrase, "dev-b", ua, null, CancellationToken.None)).Value;

        var guardOptions = new NoeHostGuardOptions();
        guardOptions.AllowedHosts.Add("127.0.0.1:5000");
        var guardMiddleware = new NoeHostGuardsMiddleware(
            _ => Task.CompletedTask,
            new HostOriginCsrfGuard(guardOptions),
            new NoeHostGuardsMiddlewareOptions { ResolveSurface = _ => NoeRequestSurface.Loopback },
            sessions: identityService);

        async Task<DefaultHttpContext> RunHostGuardAsync(string sessionToken, string? workspaceClaim)
        {
            var ctx = new DefaultHttpContext();
            ctx.Request.Method = "GET";
            ctx.Request.Path = "/";
            ctx.Request.Scheme = "http";
            ctx.Request.Host = new HostString("127.0.0.1", 5000);
            ctx.Request.Headers.UserAgent = "PtyTest/1.0";
            ctx.Request.Headers.Cookie = $"noe_session={sessionToken}";
            ctx.Connection.RemoteIpAddress = IPAddress.Loopback;
            await guardMiddleware.InvokeAsync(ctx);
            Assert.NotNull(ctx.GetNoePrincipal());
            if (workspaceClaim is not null)
            {
                ctx.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("noe:workspace", workspaceClaim)], "NoeSession"));
            }

            return ctx;
        }

        var authorizer = new DefaultPtyAccessAuthorizer(new PtyTicketOptions(), identityService);

        // Invalid workspace claim on host principal MUST fail closed (not fall back to "local").
        DefaultHttpContext badWsCtx = await RunHostGuardAsync(aliceSession.Token, "   ../bad workspace!  ");
        PtyAccessDecision badWsDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(badWsCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.False(badWsDecision.Allowed);
        Assert.Equal(StatusCodes.Status401Unauthorized, badWsDecision.FailureStatusCode);

        // Host principal with WorkspaceRole = null resolves Collaborator membership -> ReadOnly = false.
        DefaultHttpContext aliceCtx = await RunHostGuardAsync(aliceSession.Token, ws.WorkspaceId.Value);
        PtyAccessDecision aliceDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(aliceCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.True(aliceDecision.Allowed);
        Assert.False(aliceDecision.ReadOnly);
        Assert.Equal(ws.WorkspaceId, aliceDecision.WorkspaceId);

        // Viewer membership -> forced ReadOnly = true.
        DefaultHttpContext bobCtx = await RunHostGuardAsync(bobSession.Token, ws.WorkspaceId.Value);
        PtyAccessDecision bobDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(bobCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.True(bobDecision.Allowed);
        Assert.True(bobDecision.ReadOnly);

        // Non-member with no role claim -> denied 403 (ClaimsPrincipal path).
        UserAccount charlie = (await identityService.CreateUserAsync(systemActor, "Charlie", "charlie", passphrase, CancellationToken.None)).Value;
        var outsiderClaimsCtx = CreateAuthenticatedContext(charlie.UserId.Value, ws.WorkspaceId.Value, role: null);
        PtyAccessDecision outsiderDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(outsiderClaimsCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.False(outsiderDecision.Allowed);
        Assert.Equal(StatusCodes.Status403Forbidden, outsiderDecision.FailureStatusCode);

        // Non-member with no role claim -> denied 403 (hostPrincipal path).
        IssuedDeviceSession charlieSession = (await identityService.OpenSessionWithTokenAsync(charlie.UserId, passphrase, "dev-c", ua, null, CancellationToken.None)).Value;
        DefaultHttpContext outsiderHostCtx = await RunHostGuardAsync(charlieSession.Token, ws.WorkspaceId.Value);
        PtyAccessDecision outsiderHostDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(outsiderHostCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.False(outsiderHostDecision.Allowed);
        Assert.Equal(StatusCodes.Status403Forbidden, outsiderHostDecision.FailureStatusCode);

        // Removed member with no role claim -> denied 403.
        NoeResult<WorkspaceMember> removed = await identityService.RemoveMemberAsync(systemActor, ws.WorkspaceId, bob.UserId, CancellationToken.None);
        Assert.True(removed.IsSuccess);
        DefaultHttpContext removedBobCtx = await RunHostGuardAsync(bobSession.Token, ws.WorkspaceId.Value);
        PtyAccessDecision removedBobDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(removedBobCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.False(removedBobDecision.Allowed);
        Assert.Equal(StatusCodes.Status403Forbidden, removedBobDecision.FailureStatusCode);

        // Undefined WorkspaceRole enum on hostPrincipal -> denied 403 (never treated as read-write).
        object principalKey = typeof(NoeHostGuards)
            .GetField("PrincipalKey", System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic)!
            .GetValue(null)!;
        var badRoleCtx = new DefaultHttpContext();
        badRoleCtx.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("noe:workspace", ws.WorkspaceId.Value)], "NoeSession"));
        badRoleCtx.Items[principalKey] = new Principal(
            PrincipalKind.User,
            UserId: alice.UserId,
            WorkspaceRole: (WorkspaceRole)99);
        PtyAccessDecision badRoleDecision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(badRoleCtx, "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.False(badRoleDecision.Allowed);
        Assert.Equal(StatusCodes.Status403Forbidden, badRoleDecision.FailureStatusCode);
    }

    [Fact]
    public async Task DefaultPtyAccessAuthorizer_DeniesWhenIdentityMembershipLookupFails_AndKeepsViewerFallbackOnlyWhenServiceNull()
    {
        var wsId = new WorkspaceId("ws-fail-closed");
        var userId = new UserId("user-lookup-fail");
        object principalKey = typeof(NoeHostGuards)
            .GetField("PrincipalKey", System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic)!
            .GetValue(null)!;

        DefaultHttpContext CreateHostPrincipalContext()
        {
            var ctx = new DefaultHttpContext();
            ctx.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("noe:workspace", wsId.Value)], "NoeSession"));
            ctx.Items[principalKey] = new Principal(PrincipalKind.User, UserId: userId, WorkspaceRole: null);
            return ctx;
        }

        DefaultHttpContext CreateClaimsContext() =>
            CreateAuthenticatedContext(userId.Value, wsId.Value, role: null);

        (NoeErrorCode Code, int ExpectedStatus)[] cases =
        [
            (NoeErrorCode.NotFound, StatusCodes.Status403Forbidden),
            (NoeErrorCode.PolicyDenied, StatusCodes.Status403Forbidden),
            (NoeErrorCode.AuthorityUnavailable, StatusCodes.Status503ServiceUnavailable),
        ];

        foreach ((NoeErrorCode errorCode, int expectedStatus) in cases)
        {
            var identitySessions = Substitute.For<IIdentitySessionService>();
            identitySessions
                .ListMembersAsync(Arg.Any<Principal>(), wsId, Arg.Any<CancellationToken>())
                .Returns(NoeResult<IReadOnlyList<WorkspaceMember>>.Failure(errorCode, $"simulated {errorCode}"));

            var authorizer = new DefaultPtyAccessAuthorizer(new PtyTicketOptions(), identitySessions);

            PtyAccessDecision hostDecision = await authorizer.AuthorizeAsync(
                new PtyAccessRequest(CreateHostPrincipalContext(), "sb-1", "pty-1", RequestedReadOnly: false));
            Assert.False(hostDecision.Allowed);
            Assert.Equal(expectedStatus, hostDecision.FailureStatusCode);

            PtyAccessDecision claimsDecision = await authorizer.AuthorizeAsync(
                new PtyAccessRequest(CreateClaimsContext(), "sb-1", "pty-1", RequestedReadOnly: false));
            Assert.False(claimsDecision.Allowed);
            Assert.Equal(expectedStatus, claimsDecision.FailureStatusCode);
        }

        // Unexpected null value on success also fails closed with 503.
        var nullValueSessions = Substitute.For<IIdentitySessionService>();
        nullValueSessions
            .ListMembersAsync(Arg.Any<Principal>(), wsId, Arg.Any<CancellationToken>())
            .Returns(NoeResult<IReadOnlyList<WorkspaceMember>>.Success(null!));
        var nullValueAuthorizer = new DefaultPtyAccessAuthorizer(new PtyTicketOptions(), nullValueSessions);
        PtyAccessDecision nullValueDecision = await nullValueAuthorizer.AuthorizeAsync(
            new PtyAccessRequest(CreateHostPrincipalContext(), "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.False(nullValueDecision.Allowed);
        Assert.Equal(StatusCodes.Status503ServiceUnavailable, nullValueDecision.FailureStatusCode);

        // When IIdentitySessionService is not configured (null), keep least-privilege Viewer (read-only) fallback.
        var fallbackAuthorizer = new DefaultPtyAccessAuthorizer(new PtyTicketOptions(), identitySessions: null);
        PtyAccessDecision hostFallback = await fallbackAuthorizer.AuthorizeAsync(
            new PtyAccessRequest(CreateHostPrincipalContext(), "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.True(hostFallback.Allowed);
        Assert.True(hostFallback.ReadOnly);

        PtyAccessDecision claimsFallback = await fallbackAuthorizer.AuthorizeAsync(
            new PtyAccessRequest(CreateClaimsContext(), "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.True(claimsFallback.Allowed);
        Assert.True(claimsFallback.ReadOnly);
    }

    // -------------------------------------------------------------------------
    // Unit tests: DemoReadOnlyPtySessionBridge, UnavailablePtySessionBridge & DI
    // -------------------------------------------------------------------------

    [Fact]
    public async Task DemoReadOnlyPtySessionBridge_EmitsDeterministicAnsiBanner_BlocksInputWithSingleNotice_AndValidatesResize()
    {
        var bridge = new DemoReadOnlyPtySessionBridge();
        var req = new PtyAttachRequest(UserAlice, WorkspaceMain, "sb-demo-1", "pty-main", ReadOnly: true);

        await using IPtySession session = await bridge.AttachAsync(req);

        using var readCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await using IAsyncEnumerator<ReadOnlyMemory<byte>> output = session.Output.GetAsyncEnumerator(readCts.Token);

        Assert.True(await output.MoveNextAsync());
        string banner = Encoding.UTF8.GetString(output.Current.Span);
        Assert.Contains("\x1b[", banner, StringComparison.Ordinal);
        Assert.Contains("sb-demo-1", banner, StringComparison.Ordinal);
        Assert.Contains("pty-main", banner, StringComparison.Ordinal);
        Assert.Contains("read-only", banner, StringComparison.OrdinalIgnoreCase);

        // Multiple input writes must never execute anything and must emit at most ONE [read-only] notice.
        await session.WriteInputAsync(Encoding.UTF8.GetBytes("rm -rf /\n"));
        await session.WriteInputAsync(Encoding.UTF8.GetBytes("whoami\n"));
        await session.WriteInputAsync(Encoding.UTF8.GetBytes("id\n"));

        Assert.True(await output.MoveNextAsync());
        string notice = Encoding.UTF8.GetString(output.Current.Span);
        Assert.Contains("[read-only]", notice, StringComparison.Ordinal);

        // Valid resize bounds accepted; out-of-range dimensions rejected.
        await session.ResizeAsync(1, 1);
        await session.ResizeAsync(1000, 500);
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => session.ResizeAsync(0, 24).AsTask());
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => session.ResizeAsync(1001, 24).AsTask());
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => session.ResizeAsync(80, 0).AsTask());
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => session.ResizeAsync(80, 501).AsTask());

        // Disposing completes output cleanly with no second notice.
        await session.DisposeAsync();
        Assert.False(await output.MoveNextAsync());
    }

    [Fact]
    public async Task ServiceCollectionExtensions_DefaultsToUnavailableBridge_AndDemoReplacesWithDemoBridge()
    {
        var prodServices = new ServiceCollection();
        prodServices.AddNoeWebPty();
        await using ServiceProvider prodProvider = prodServices.BuildServiceProvider();

        IPtySessionBridge prodBridge = prodProvider.GetRequiredService<IPtySessionBridge>();
        Assert.IsType<UnavailablePtySessionBridge>(prodBridge);
        await Assert.ThrowsAsync<PtySessionUnavailableException>(() =>
            prodBridge.AttachAsync(new PtyAttachRequest(UserAlice, WorkspaceMain, "sb-1", "pty-1", ReadOnly: false)).AsTask());

        var demoServices = new ServiceCollection();
        demoServices.AddNoeWebPty();
        demoServices.AddNoeDemoWebPty();
        await using ServiceProvider demoProvider = demoServices.BuildServiceProvider();

        IPtySessionBridge demoBridge = demoProvider.GetRequiredService<IPtySessionBridge>();
        Assert.IsType<DemoReadOnlyPtySessionBridge>(demoBridge);

        PtyTicketOptions demoOptions = demoProvider.GetRequiredService<PtyTicketOptions>();
        Assert.True(demoOptions.AllowAnonymousLoopbackDemo);
        Assert.True(demoOptions.ForceReadOnly);

        // Even an Owner caller is forced to ReadOnly = true in demo mode.
        IPtyAccessAuthorizer demoAuth = demoProvider.GetRequiredService<IPtyAccessAuthorizer>();
        PtyAccessDecision ownerDemoDecision = await demoAuth.AuthorizeAsync(
            new PtyAccessRequest(CreateAuthenticatedContext("user-owner", "ws-1", "Owner"), "sb-1", "pty-1", RequestedReadOnly: false));
        Assert.True(ownerDemoDecision.Allowed);
        Assert.True(ownerDemoDecision.ReadOnly);
    }

    // -------------------------------------------------------------------------
    // End-to-end real loopback Kestrel HTTP + WebSocket tests (127.0.0.1:0)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task TicketEndpoint_SetsNoStoreHeader_EnforcesAuthAndViewerReadOnly_AndRejectsInvalidIds()
    {
        var fakeBridge = new FakePtySessionBridge();
        await using var host = await PtyLoopbackHost.StartAsync(fakeBridge);

        // Unauthenticated -> 401 + Cache-Control: no-store
        using HttpResponseMessage unauthResp = await host.HttpClient.PostAsJsonAsync(
            PtyEndpoints.IssueTicketRoute,
            new { sandboxId = "sb-1", ptyId = "pty-1", readOnly = false });
        Assert.Equal(HttpStatusCode.Unauthorized, unauthResp.StatusCode);
        Assert.Contains("no-store", unauthResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        // Authenticated Collaborator -> 200 + Cache-Control: no-store + readOnly = false
        using var collabReq = CreateAuthedTicketRequest("user-collab", "ws-1", "Collaborator", "sb-1", "pty-1", readOnly: false);
        using HttpResponseMessage collabResp = await host.HttpClient.SendAsync(collabReq);
        Assert.Equal(HttpStatusCode.OK, collabResp.StatusCode);
        Assert.Contains("no-store", collabResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        PtyTicketIssueResponse? collabBody = await collabResp.Content.ReadFromJsonAsync<PtyTicketIssueResponse>();
        Assert.NotNull(collabBody);
        Assert.Equal(43, collabBody!.Ticket.Length);
        Assert.False(collabBody.ReadOnly);
        Assert.Equal("/ws/pty/sb-1/pty-1", collabBody.WsPath);
        Assert.Equal(host.Clock.GetUtcNow() + TimeSpan.FromSeconds(30), collabBody.ExpiresAtUtc);

        // Authenticated Viewer requesting readOnly=false -> forced readOnly=true
        using var viewerReq = CreateAuthedTicketRequest("user-viewer", "ws-1", "Viewer", "sb-1", "pty-1", readOnly: false);
        using HttpResponseMessage viewerResp = await host.HttpClient.SendAsync(viewerReq);
        Assert.Equal(HttpStatusCode.OK, viewerResp.StatusCode);
        Assert.Contains("no-store", viewerResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);
        PtyTicketIssueResponse? viewerBody = await viewerResp.Content.ReadFromJsonAsync<PtyTicketIssueResponse>();
        Assert.NotNull(viewerBody);
        Assert.True(viewerBody!.ReadOnly);

        // Invalid sandboxId -> 400 + Cache-Control: no-store
        using var badIdReq = CreateAuthedTicketRequest("user-collab", "ws-1", "Collaborator", "../evil", "pty-1", readOnly: false);
        using HttpResponseMessage badIdResp = await host.HttpClient.SendAsync(badIdReq);
        Assert.Equal(HttpStatusCode.BadRequest, badIdResp.StatusCode);
        Assert.Contains("no-store", badIdResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task WebSocketEndpoint_RejectsNonWebSocketWith400_AndMissingOrBadOriginWith403()
    {
        var fakeBridge = new FakePtySessionBridge();
        await using var host = await PtyLoopbackHost.StartAsync(fakeBridge);

        // 1. Plain HTTP GET (non-WS) -> 400 Bad Request
        using HttpResponseMessage nonWs = await host.HttpClient.GetAsync("/ws/pty/sb-1/pty-1?ticket=abc");
        Assert.Equal(HttpStatusCode.BadRequest, nonWs.StatusCode);
        Assert.Contains("no-store", nonWs.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        // Issue a valid ticket so Origin failures prove Origin is checked before ticket redemption/upgrade.
        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-1", "pty-1", readOnly: false);
        Uri wsUri = host.BuildWsUri("sb-1", "pty-1", issued.Ticket);

        // 2. Missing Origin -> 403 Forbidden
        WebSocketException missingOriginEx = await Assert.ThrowsAsync<WebSocketException>(async () =>
        {
            using var ws = new ClientWebSocket();
            await ws.ConnectAsync(wsUri, CancellationToken.None);
        });
        Assert.Contains("403", missingOriginEx.Message, StringComparison.Ordinal);

        // 3. Cross-origin Origin -> 403 Forbidden
        string[] badOrigins =
        [
            "http://evil.example",
            "https://evil.example",
            $"https://127.0.0.1:{host.Port}",        // scheme mismatch
            $"http://127.0.0.1:{host.Port + 1}",     // port mismatch
            "null",                                  // opaque origin
        ];

        foreach (string badOrigin in badOrigins)
        {
            WebSocketException badOriginEx = await Assert.ThrowsAsync<WebSocketException>(async () =>
            {
                using var ws = new ClientWebSocket();
                ws.Options.SetRequestHeader("Origin", badOrigin);
                await ws.ConnectAsync(wsUri, CancellationToken.None);
            });
            Assert.Contains("403", badOriginEx.Message, StringComparison.Ordinal);
        }

        // Ticket was NOT consumed by rejected Origin handshakes (still works with valid same-origin).
        using var goodWs = new ClientWebSocket();
        goodWs.Options.SetRequestHeader("Origin", host.Origin);
        await goodWs.ConnectAsync(wsUri, CancellationToken.None);
        Assert.Equal(WebSocketState.Open, goodWs.State);
        await goodWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
    }

    [Fact]
    public async Task WebSocketEndpoint_ValidAttach_PumpsOutputInputResize_AndDisposesOnClose()
    {
        var fakeSession = new FakePtySession();
        var fakeBridge = new FakePtySessionBridge(_ => fakeSession);
        await using var host = await PtyLoopbackHost.StartAsync(fakeBridge);

        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-live", "pty-0", readOnly: false);

        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Origin", host.Origin);
        await ws.ConnectAsync(host.BuildWsUri("sb-live", "pty-0", issued.Ticket), CancellationToken.None);

        // Server pushes PTY output -> client receives binary frame (matching noe-terminal.js binaryType="arraybuffer").
        fakeSession.EnqueueOutput("\x1b[32mhello from pty\x1b[0m\r\n");
        (WebSocketMessageType msgType, byte[] payload) = await ReceiveFullMessageAsync(ws);
        Assert.Equal(WebSocketMessageType.Binary, msgType);
        Assert.Equal("\x1b[32mhello from pty\x1b[0m\r\n", Encoding.UTF8.GetString(payload));

        // Client sends resize JSON matching noe-terminal.js -> calls ResizeAsync, NOT WriteInputAsync.
        await SendTextAsync(ws, """{"type":"resize","cols":120,"rows":40}""");
        (int cols, int rows) = await fakeSession.WaitForResizeAsync(TimeSpan.FromSeconds(5));
        Assert.Equal((120, 40), (cols, rows));
        Assert.Empty(fakeSession.ReceivedInputs);

        // Out-of-range resize and ping control frames are safely ignored (not forwarded to stdin).
        await SendTextAsync(ws, """{"type":"resize","cols":5000,"rows":10}""");
        await SendTextAsync(ws, """{"type":"ping"}""");

        // Client sends text input (as noe-terminal.js does) -> forwarded to WriteInputAsync.
        await SendTextAsync(ws, "ls -la\n");
        string input1 = await fakeSession.WaitForInputAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("ls -la\n", input1);

        // Client sends binary input -> forwarded to WriteInputAsync.
        await ws.SendAsync(Encoding.UTF8.GetBytes("\x03"), WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
        string input2 = await fakeSession.WaitForInputAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("\x03", input2);

        // Close WebSocket -> session.DisposeAsync() MUST be invoked.
        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        await fakeSession.DisposedTask.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(1, fakeSession.DisposeCount);

        // Reusing the same ticket is rejected pre-upgrade with HTTP 401 and does not attach again.
        WebSocketException replayEx = await Assert.ThrowsAsync<WebSocketException>(async () =>
        {
            using var replayWs = new ClientWebSocket();
            replayWs.Options.SetRequestHeader("Origin", host.Origin);
            await replayWs.ConnectAsync(host.BuildWsUri("sb-live", "pty-0", issued.Ticket), CancellationToken.None);
        });
        Assert.Contains("401", replayEx.Message, StringComparison.Ordinal);
        Assert.Equal(1, fakeBridge.AttachCount);
    }

    [Fact]
    public async Task WebSocketEndpoint_ForwardsInitialColsAndRowsFromQuery()
    {
        PtyAttachRequest? captured = null;
        var fakeBridge = new FakePtySessionBridge(req =>
        {
            captured = req;
            return new FakePtySession();
        });
        await using var host = await PtyLoopbackHost.StartAsync(fakeBridge);

        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-size", "pty-size", readOnly: false);
        var sizedUri = new Uri($"{host.BuildWsUri("sb-size", "pty-size", issued.Ticket)}&cols=132&rows=42");

        using (var ws = new ClientWebSocket())
        {
            ws.Options.SetRequestHeader("Origin", host.Origin);
            await ws.ConnectAsync(sizedUri, CancellationToken.None);
            await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
        }

        Assert.NotNull(captured);
        Assert.Equal(132, captured!.InitialCols);
        Assert.Equal(42, captured.InitialRows);

        // Out-of-range query values fall back to default 80x24.
        PtyTicketIssueResponse issued2 = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-size", "pty-size", readOnly: false);
        var invalidUri = new Uri($"{host.BuildWsUri("sb-size", "pty-size", issued2.Ticket)}&cols=9999&rows=1");

        using (var ws2 = new ClientWebSocket())
        {
            ws2.Options.SetRequestHeader("Origin", host.Origin);
            await ws2.ConnectAsync(invalidUri, CancellationToken.None);
            await ws2.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
        }

        Assert.Equal(80, captured.InitialCols);
        Assert.Equal(24, captured.InitialRows);
    }

    [Fact]
    public void LocalHostPty_NormalizeLineEndings_ConvertsBareLfWithoutDoublingCrLf()
    {
        bool prevCr = false;
        byte[] chunk1 = LocalHostPtySessionBridge.NormalizeLineEndings("alpha\nbeta\r\ngamma\r"u8, ref prevCr);
        Assert.Equal("alpha\r\nbeta\r\ngamma\r", Encoding.UTF8.GetString(chunk1));
        Assert.True(prevCr);

        byte[] chunk2 = LocalHostPtySessionBridge.NormalizeLineEndings("\ndelta\n"u8, ref prevCr);
        Assert.Equal("\ndelta\r\n", Encoding.UTF8.GetString(chunk2));
        Assert.False(prevCr);
    }

    [Fact]
    public async Task WebSocketEndpoint_BlocksWriteInputAndResizeWhenReadOnly()
    {
        var fakeSession = new FakePtySession();
        var fakeBridge = new FakePtySessionBridge(_ => fakeSession);
        await using var host = await PtyLoopbackHost.StartAsync(fakeBridge);

        // Viewer gets forced ReadOnly = true ticket.
        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-viewer", "ws-1", "Viewer", "sb-ro", "pty-ro", readOnly: false);
        Assert.True(issued.ReadOnly);

        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Origin", host.Origin);
        await ws.ConnectAsync(host.BuildWsUri("sb-ro", "pty-ro", issued.Ticket), CancellationToken.None);

        // Send text input, binary input, and resize frames — ALL must be blocked for read-only viewers.
        await SendTextAsync(ws, "echo pwned\n");
        await ws.SendAsync(Encoding.UTF8.GetBytes("binary-input"), WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
        await SendTextAsync(ws, """{"type":"resize","cols":100,"rows":30}""");
        await SendTextAsync(ws, """{"type":"ping"}""");

        // Output still flows to the read-only viewer.
        fakeSession.EnqueueOutput("readonly-output-ok");
        (WebSocketMessageType msgType, byte[] payload) = await ReceiveFullMessageAsync(ws);
        Assert.Equal(WebSocketMessageType.Binary, msgType);
        Assert.Equal("readonly-output-ok", Encoding.UTF8.GetString(payload));

        // Close cleanly so the input pump drains all preceding frames before teardown.
        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
        await fakeSession.DisposedTask.WaitAsync(TimeSpan.FromSeconds(5));

        // Zero input writes and zero resizes reached the PTY session.
        Assert.Empty(fakeSession.ReceivedInputs);
        Assert.Empty(fakeSession.ReceivedResizes);
    }

    [Fact]
    public async Task WebSocketEndpoint_RejectsOversizedInboundFrame_WithMessageTooBig_AndDisposesSession()
    {
        var fakeSession = new FakePtySession();
        var fakeBridge = new FakePtySessionBridge(_ => fakeSession);
        await using var host = await PtyLoopbackHost.StartAsync(
            fakeBridge,
            configureOptions: o => o.MaxInboundMessageBytes = 1024);

        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-big", "pty-big", readOnly: false);

        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Origin", host.Origin);
        await ws.ConnectAsync(host.BuildWsUri("sb-big", "pty-big", issued.Ticket), CancellationToken.None);

        // Send a 2048-byte message (> 1024-byte limit).
        byte[] oversized = new byte[2048];
        Array.Fill(oversized, (byte)'x');
        await ws.SendAsync(oversized, WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);

        WebSocketReceiveResult closeFrame = await ReceiveCloseFrameAsync(ws);
        Assert.Equal(WebSocketMessageType.Close, closeFrame.MessageType);
        Assert.Equal(WebSocketCloseStatus.MessageTooBig, closeFrame.CloseStatus);

        Assert.Empty(fakeSession.ReceivedInputs);
        await fakeSession.DisposedTask.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(1, fakeSession.DisposeCount);
    }

    [Fact]
    public async Task WebSocketEndpoint_RejectsMalformedTicket_PreUpgradeWith401_Never500()
    {
        var fakeBridge = new FakePtySessionBridge();
        await using var host = await PtyLoopbackHost.StartAsync(fakeBridge);

        WebSocketException ex = await Assert.ThrowsAsync<WebSocketException>(async () =>
        {
            using var ws = new ClientWebSocket();
            ws.Options.SetRequestHeader("Origin", host.Origin);
            await ws.ConnectAsync(host.BuildWsUri("sb-1", "pty-1", "not+valid+base64url==="), CancellationToken.None);
        });

        Assert.Contains("401", ex.Message, StringComparison.Ordinal);
        Assert.Equal(0, fakeBridge.AttachCount);
    }

    [Fact]
    public async Task WebSocketEndpoint_ExcessiveZeroByteContinuationFragments_RejectedWithMessageTooBig()
    {
        var fakeSession = new FakePtySession();
        var fakeBridge = new FakePtySessionBridge(_ => fakeSession);
        await using var host = await PtyLoopbackHost.StartAsync(fakeBridge);

        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-frag-spin", "pty-spin", readOnly: false);

        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Origin", host.Origin);
        await ws.ConnectAsync(host.BuildWsUri("sb-frag-spin", "pty-spin", issued.Ticket), CancellationToken.None);

        // Send more than MaxFragmentsPerMessage (64) 0-byte continuation frames without EndOfMessage.
        for (int i = 0; i <= PtyEndpoints.MaxFragmentsPerMessage; i++)
        {
            if (ws.State != WebSocketState.Open)
            {
                break;
            }

            try
            {
                await ws.SendAsync(ReadOnlyMemory<byte>.Empty, WebSocketMessageType.Text, endOfMessage: false, CancellationToken.None);
            }
            catch (WebSocketException)
            {
                break;
            }
        }

        WebSocketReceiveResult closeFrame = await ReceiveCloseFrameAsync(ws);
        Assert.Equal(WebSocketMessageType.Close, closeFrame.MessageType);
        Assert.Equal(WebSocketCloseStatus.MessageTooBig, closeFrame.CloseStatus);
        Assert.Empty(fakeSession.ReceivedInputs);
        await fakeSession.DisposedTask.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task WebSocketEndpoint_DemoLoopbackMode_StreamsAnsiBannerReadOnlyEndToEnd()
    {
        await using var host = await PtyLoopbackHost.StartAsync(
            bridge: new DemoReadOnlyPtySessionBridge(),
            configureOptions: o => o.AllowAnonymousLoopbackDemo = true);

        // Anonymous loopback POST succeeds with forced readOnly = true.
        using HttpResponseMessage ticketResp = await host.HttpClient.PostAsJsonAsync(
            PtyEndpoints.IssueTicketRoute,
            new { sandboxId = "sb-demo", ptyId = "pty-demo", readOnly = false });
        Assert.Equal(HttpStatusCode.OK, ticketResp.StatusCode);
        Assert.Contains("no-store", ticketResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        PtyTicketIssueResponse? issued = await ticketResp.Content.ReadFromJsonAsync<PtyTicketIssueResponse>();
        Assert.NotNull(issued);
        Assert.True(issued!.ReadOnly);

        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Origin", host.Origin);
        await ws.ConnectAsync(host.BuildWsUri("sb-demo", "pty-demo", issued.Ticket), CancellationToken.None);

        (WebSocketMessageType msgType, byte[] payload) = await ReceiveFullMessageAsync(ws);
        Assert.Equal(WebSocketMessageType.Binary, msgType);
        string banner = Encoding.UTF8.GetString(payload);
        Assert.Contains("sb-demo", banner, StringComparison.Ordinal);
        Assert.Contains("pty-demo", banner, StringComparison.Ordinal);
        Assert.Contains("Demo Terminal", banner, StringComparison.Ordinal);

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
    }

    [Fact]
    public async Task WebSocketEndpoint_AllowedOrigins_PermitsConfiguredOrigin_AndRejectsUnlisted()
    {
        var fakeSession = new FakePtySession();
        var fakeBridge = new FakePtySessionBridge(_ => fakeSession);
        await using var host = await PtyLoopbackHost.StartAsync(
            fakeBridge,
            configureOptions: o => o.AllowedOrigins.Add("https://console.noe.example"));

        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-orig", "pty-orig", readOnly: false);

        // Unlisted cross-origin still rejected with 403.
        WebSocketException ex = await Assert.ThrowsAsync<WebSocketException>(async () =>
        {
            using var badWs = new ClientWebSocket();
            badWs.Options.SetRequestHeader("Origin", "https://other.noe.example");
            await badWs.ConnectAsync(host.BuildWsUri("sb-orig", "pty-orig", issued.Ticket), CancellationToken.None);
        });
        Assert.Contains("403", ex.Message, StringComparison.Ordinal);

        // Explicitly allowed origin succeeds.
        using var okWs = new ClientWebSocket();
        okWs.Options.SetRequestHeader("Origin", "https://console.noe.example");
        await okWs.ConnectAsync(host.BuildWsUri("sb-orig", "pty-orig", issued.Ticket), CancellationToken.None);
        Assert.Equal(WebSocketState.Open, okWs.State);
        await okWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
        await fakeSession.DisposedTask.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task WebSocketEndpoint_FragmentedOversizedFrame_RejectedWithMessageTooBig_AndDisposesSession()
    {
        var fakeSession = new FakePtySession();
        var fakeBridge = new FakePtySessionBridge(_ => fakeSession);
        await using var host = await PtyLoopbackHost.StartAsync(
            fakeBridge,
            configureOptions: o => o.MaxInboundMessageBytes = 1024);

        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-frag", "pty-frag", readOnly: false);

        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Origin", host.Origin);
        await ws.ConnectAsync(host.BuildWsUri("sb-frag", "pty-frag", issued.Ticket), CancellationToken.None);

        byte[] chunk = new byte[400];
        Array.Fill(chunk, (byte)'a');
        await ws.SendAsync(chunk, WebSocketMessageType.Text, endOfMessage: false, CancellationToken.None);
        await ws.SendAsync(chunk, WebSocketMessageType.Text, endOfMessage: false, CancellationToken.None);
        await ws.SendAsync(chunk, WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);

        WebSocketReceiveResult closeFrame = await ReceiveCloseFrameAsync(ws);
        Assert.Equal(WebSocketMessageType.Close, closeFrame.MessageType);
        Assert.Equal(WebSocketCloseStatus.MessageTooBig, closeFrame.CloseStatus);
        Assert.Empty(fakeSession.ReceivedInputs);
        await fakeSession.DisposedTask.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task WebSocketEndpoint_NaturalPtyExit_ClosesWithNormalClosure1000_AndDisposesSession()
    {
        var fakeSession = new FakePtySession();
        var fakeBridge = new FakePtySessionBridge(_ => fakeSession);
        await using var host = await PtyLoopbackHost.StartAsync(fakeBridge);

        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-exit", "pty-exit", readOnly: false);

        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Origin", host.Origin);
        await ws.ConnectAsync(host.BuildWsUri("sb-exit", "pty-exit", issued.Ticket), CancellationToken.None);

        fakeSession.EnqueueOutput("goodbye\r\n");
        fakeSession.CompleteOutput();

        (WebSocketMessageType msgType, byte[] payload) = await ReceiveFullMessageAsync(ws);
        Assert.Equal(WebSocketMessageType.Binary, msgType);
        Assert.Equal("goodbye\r\n", Encoding.UTF8.GetString(payload));

        WebSocketReceiveResult closeFrame = await ReceiveCloseFrameAsync(ws);
        Assert.Equal(WebSocketMessageType.Close, closeFrame.MessageType);
        Assert.Equal(WebSocketCloseStatus.NormalClosure, closeFrame.CloseStatus);
        await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "Acknowledged", CancellationToken.None);
        Assert.Equal(WebSocketState.Closed, ws.State);
        await fakeSession.DisposedTask.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task WebSocketEndpoint_UnavailableBridge_ClosesWithEndpointUnavailable()
    {
        await using var host = await PtyLoopbackHost.StartAsync(new UnavailablePtySessionBridge());

        PtyTicketIssueResponse issued = await host.IssueTicketAsync("user-collab", "ws-1", "Collaborator", "sb-unavail", "pty-unavail", readOnly: false);

        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Origin", host.Origin);
        await ws.ConnectAsync(host.BuildWsUri("sb-unavail", "pty-unavail", issued.Ticket), CancellationToken.None);

        WebSocketReceiveResult closeFrame = await ReceiveCloseFrameAsync(ws);
        Assert.Equal(WebSocketMessageType.Close, closeFrame.MessageType);
        Assert.Equal(PtyWebSocketCloseCodes.EndpointUnavailable, closeFrame.CloseStatus);
    }

    // -------------------------------------------------------------------------
    // Helpers & Fakes
    // -------------------------------------------------------------------------

    private static DefaultHttpContext CreateAuthenticatedContext(string userId, string workspaceId, string? role)
    {
        var claims = new List<Claim>
        {
            new("noe:user_id", userId),
            new("noe:workspace", workspaceId),
        };
        if (role is not null)
        {
            claims.Add(new Claim("noe:role", role));
        }

        var identity = new ClaimsIdentity(claims, authenticationType: "Test");
        return new DefaultHttpContext { User = new ClaimsPrincipal(identity) };
    }

    private static HttpRequestMessage CreateAuthedTicketRequest(
        string userId,
        string workspaceId,
        string role,
        string sandboxId,
        string ptyId,
        bool readOnly)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, PtyEndpoints.IssueTicketRoute)
        {
            Content = JsonContent.Create(new { sandboxId, ptyId, readOnly }),
        };
        req.Headers.Add("X-Test-User", userId);
        req.Headers.Add("X-Test-Workspace", workspaceId);
        req.Headers.Add("X-Test-Role", role);
        return req;
    }

    private static Task SendTextAsync(ClientWebSocket ws, string text) =>
        ws.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);

    private static async Task<(WebSocketMessageType Type, byte[] Payload)> ReceiveFullMessageAsync(ClientWebSocket ws)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var ms = new MemoryStream();
        byte[] buffer = new byte[4096];
        WebSocketMessageType type;
        while (true)
        {
            WebSocketReceiveResult result = await ws.ReceiveAsync(buffer, cts.Token);
            type = result.MessageType;
            if (result.Count > 0)
            {
                ms.Write(buffer, 0, result.Count);
            }

            if (result.EndOfMessage || result.MessageType == WebSocketMessageType.Close)
            {
                return (type, ms.ToArray());
            }
        }
    }

    private static async Task<WebSocketReceiveResult> ReceiveCloseFrameAsync(ClientWebSocket ws)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        byte[] buffer = new byte[256];
        while (true)
        {
            WebSocketReceiveResult result = await ws.ReceiveAsync(buffer, cts.Token);
            if (result.MessageType == WebSocketMessageType.Close)
            {
                return result;
            }
        }
    }

    private sealed class PtyLoopbackHost : IAsyncDisposable
    {
        private readonly WebApplication _app;

        private PtyLoopbackHost(WebApplication app, HttpClient httpClient, FakeTimeProvider clock, int port)
        {
            _app = app;
            HttpClient = httpClient;
            Clock = clock;
            Port = port;
            Origin = $"http://127.0.0.1:{port}";
        }

        public HttpClient HttpClient { get; }
        public FakeTimeProvider Clock { get; }
        public int Port { get; }
        public string Origin { get; }

        public Uri BuildWsUri(string sandboxId, string ptyId, string ticket) =>
            new($"ws://127.0.0.1:{Port}/ws/pty/{Uri.EscapeDataString(sandboxId)}/{Uri.EscapeDataString(ptyId)}?ticket={Uri.EscapeDataString(ticket)}");

        public async Task<PtyTicketIssueResponse> IssueTicketAsync(
            string userId,
            string workspaceId,
            string role,
            string sandboxId,
            string ptyId,
            bool readOnly)
        {
            using var req = CreateAuthedTicketRequest(userId, workspaceId, role, sandboxId, ptyId, readOnly);
            using HttpResponseMessage resp = await HttpClient.SendAsync(req);
            resp.EnsureSuccessStatusCode();
            return (await resp.Content.ReadFromJsonAsync<PtyTicketIssueResponse>())!;
        }

        public static async Task<PtyLoopbackHost> StartAsync(
            IPtySessionBridge bridge,
            Action<PtyTicketOptions>? configureOptions = null)
        {
            var clock = new FakeTimeProvider(BaseTime);
            WebApplicationBuilder builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");

            builder.Services.AddSingleton<TimeProvider>(clock);
            builder.Services.AddSingleton(bridge);
            builder.Services.AddNoeWebPty(configureOptions);
            builder.Services
                .AddAuthentication("TestHeader")
                .AddScheme<AuthenticationSchemeOptions, HeaderTestAuthHandler>("TestHeader", _ => { });

            WebApplication app = builder.Build();
            app.UseAuthentication();
            app.UseWebSockets();
            app.MapNoePtyEndpoints();

            await app.StartAsync();

            IServerAddressesFeature addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!;
            Uri boundUri = new(addresses.Addresses.Single());
            var httpClient = new HttpClient { BaseAddress = boundUri };

            return new PtyLoopbackHost(app, httpClient, clock, boundUri.Port);
        }

        public async ValueTask DisposeAsync()
        {
            HttpClient.Dispose();
            await _app.StopAsync();
            await _app.DisposeAsync();
        }
    }

    private sealed class HeaderTestAuthHandler(
        IOptionsMonitor<AuthenticationSchemeOptions> options,
        ILoggerFactory logger,
        UrlEncoder encoder)
        : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        protected override Task<AuthenticateResult> HandleAuthenticateAsync()
        {
            if (!Request.Headers.TryGetValue("X-Test-User", out var userValues)
                || string.IsNullOrWhiteSpace(userValues.ToString()))
            {
                return Task.FromResult(AuthenticateResult.NoResult());
            }

            var claims = new List<Claim> { new("noe:user_id", userValues.ToString()) };
            if (Request.Headers.TryGetValue("X-Test-Workspace", out var wsValues)
                && !string.IsNullOrWhiteSpace(wsValues.ToString()))
            {
                claims.Add(new Claim("noe:workspace", wsValues.ToString()));
            }

            if (Request.Headers.TryGetValue("X-Test-Role", out var roleValues)
                && !string.IsNullOrWhiteSpace(roleValues.ToString()))
            {
                claims.Add(new Claim("noe:role", roleValues.ToString()));
            }

            var identity = new ClaimsIdentity(claims, Scheme.Name);
            var principal = new ClaimsPrincipal(identity);
            return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(principal, Scheme.Name)));
        }
    }

    private sealed class FakePtySessionBridge(Func<PtyAttachRequest, IPtySession>? factory = null) : IPtySessionBridge
    {
        private int _attachCount;

        public int AttachCount => Volatile.Read(ref _attachCount);

        public ValueTask<IPtySession> AttachAsync(PtyAttachRequest request, CancellationToken ct = default)
        {
            Interlocked.Increment(ref _attachCount);
            IPtySession session = factory is not null ? factory(request) : new FakePtySession();
            return ValueTask.FromResult(session);
        }
    }

    private sealed class FakePtySession : IPtySession
    {
        private readonly Channel<ReadOnlyMemory<byte>> _output = Channel.CreateUnbounded<ReadOnlyMemory<byte>>();
        private readonly Channel<string> _inputs = Channel.CreateUnbounded<string>();
        private readonly Channel<(int Cols, int Rows)> _resizes = Channel.CreateUnbounded<(int, int)>();
        private readonly TaskCompletionSource _disposedTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _disposeCount;

        public ConcurrentQueue<string> ReceivedInputs { get; } = new();
        public ConcurrentQueue<(int Cols, int Rows)> ReceivedResizes { get; } = new();
        public int DisposeCount => Volatile.Read(ref _disposeCount);
        public Task DisposedTask => _disposedTcs.Task;

        public IAsyncEnumerable<ReadOnlyMemory<byte>> Output => ReadOutputAsync(CancellationToken.None);

        public void EnqueueOutput(string text) => _output.Writer.TryWrite(Encoding.UTF8.GetBytes(text));

        public void CompleteOutput() => _output.Writer.TryComplete();

        public async Task<string> WaitForInputAsync(TimeSpan timeout)
        {
            using var cts = new CancellationTokenSource(timeout);
            return await _inputs.Reader.ReadAsync(cts.Token);
        }

        public async Task<(int Cols, int Rows)> WaitForResizeAsync(TimeSpan timeout)
        {
            using var cts = new CancellationTokenSource(timeout);
            return await _resizes.Reader.ReadAsync(cts.Token);
        }

        public ValueTask WriteInputAsync(ReadOnlyMemory<byte> data, CancellationToken ct = default)
        {
            string text = Encoding.UTF8.GetString(data.Span);
            ReceivedInputs.Enqueue(text);
            _inputs.Writer.TryWrite(text);
            return ValueTask.CompletedTask;
        }

        public ValueTask ResizeAsync(int cols, int rows, CancellationToken ct = default)
        {
            PtyTerminalLimits.ThrowIfInvalid(cols, rows);
            ReceivedResizes.Enqueue((cols, rows));
            _resizes.Writer.TryWrite((cols, rows));
            return ValueTask.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            Interlocked.Increment(ref _disposeCount);
            _output.Writer.TryComplete();
            _disposedTcs.TrySetResult();
            return ValueTask.CompletedTask;
        }

        private async IAsyncEnumerable<ReadOnlyMemory<byte>> ReadOutputAsync([EnumeratorCancellation] CancellationToken ct)
        {
            while (await _output.Reader.WaitToReadAsync(ct).ConfigureAwait(false))
            {
                while (_output.Reader.TryRead(out ReadOnlyMemory<byte> chunk))
                {
                    yield return chunk;
                }
            }
        }
    }

    private sealed class CapturingLogger<T> : ILogger<T>
    {
        public ConcurrentQueue<string> Messages { get; } = new();

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            Microsoft.Extensions.Logging.EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            Messages.Enqueue(formatter(state, exception));
        }
    }

    private sealed class FakeTimeProvider(DateTimeOffset initialUtc) : TimeProvider
    {
        private DateTimeOffset _utcNow = initialUtc;

        public override DateTimeOffset GetUtcNow() => _utcNow;

        public void Advance(TimeSpan delta) => _utcNow += delta;
    }
}
