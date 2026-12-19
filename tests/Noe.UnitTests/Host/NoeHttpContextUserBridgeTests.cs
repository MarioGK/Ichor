using System.Net;
using System.Security.Claims;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Data.Writers;
using Noe.Host.Hosting;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Queues.Engine;
using Noe.Queues.Stream;
using Noe.Web;
using Noe.Web.Middleware;
using Noe.Web.Pty;
using Noe.Web.Realtime;
using MsOptions = Microsoft.Extensions.Options.Options;

namespace Noe.UnitTests.Host;

public sealed class NoeHttpContextUserBridgeTests
{
    private const string Passphrase = "correct horse battery staple";
    private static readonly Principal SystemActor = new(PrincipalKind.System);
    private static readonly Sha256Digest Ua = IdentityTokens.ComputeUserAgentDigest("NoeBridgeTest/1.0");
    private static readonly CancellationToken Ct = CancellationToken.None;

    private static async Task<(IdentitySessionService Service, UserAccount User, IssuedDeviceSession Issued)> CreateAuthenticatedSessionAsync()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var sessionOptions = new IdentitySessionOptions { PassphraseIterations = PassphraseVerifier.MinimumIterations };
        var store = new InMemoryIdentityStore();
        var service = new IdentitySessionService(store, MsOptions.Create(sessionOptions), time);

        NoeResult<UserAccount> created = await service.CreateUserAsync(SystemActor, "Alice", "alice", Passphrase.AsMemory(), Ct);
        Assert.True(created.IsSuccess, created.Error?.ToString());

        await store.ExecuteAsync(tx =>
        {
            var ws = new WorkspaceId("ws-primary");
            tx.PutWorkspace(new WorkspaceDescriptor(ws, "Primary", created.Value.UserId, "#3d9cff", time.GetUtcNow()));
            tx.PutMember(new WorkspaceMember(ws, created.Value.UserId, WorkspaceRole.Owner, created.Value.UserId, time.GetUtcNow()));
            return true;
        }, Ct);

        NoeResult<IssuedDeviceSession> opened = await service.OpenSessionWithTokenAsync(
            created.Value.UserId,
            Passphrase.AsMemory(),
            "desktop-shell",
            Ua,
            meshPeer: null,
            Ct);
        Assert.True(opened.IsSuccess, opened.Error?.ToString());

        return (service, created.Value, opened.Value);
    }

    private static ServiceCollection CreateBridgeServices(
        IdentitySessionService sessionService,
        bool allowAnonymousLoopbackDemo = false,
        Action<NoeWebOptions>? configureWeb = null,
        Action<PtyTicketOptions>? configurePty = null)
    {
        var guardOptions = new NoeHostGuardOptions
        {
            AllowAnonymousLoopbackDemo = allowAnonymousLoopbackDemo
        };
        guardOptions.AllowedHosts.Add("127.0.0.1:18400");
        guardOptions.AllowedHosts.Add("localhost:18400");

        var services = new ServiceCollection();
        services.AddSingleton<IDeviceSessionTokenService>(sessionService);
        services.AddSingleton<IIdentitySessionService>(sessionService);
        services.AddSingleton(MsOptions.Create(guardOptions));
        services.AddSingleton(new HostOriginCsrfGuard(guardOptions));

        var webOptions = new NoeWebOptions { AllowAnonymousLocalViewer = allowAnonymousLoopbackDemo };
        configureWeb?.Invoke(webOptions);
        services.AddSingleton(MsOptions.Create(webOptions));

        var ptyOptions = new PtyTicketOptions { AllowAnonymousLoopbackDemo = allowAnonymousLoopbackDemo };
        configurePty?.Invoke(ptyOptions);
        services.AddSingleton(ptyOptions);

        return services;
    }

    private static DefaultHttpContext CreateLoopbackContext(IServiceProvider services, string path, string? cookie = null)
    {
        var context = new DefaultHttpContext
        {
            RequestServices = services
        };
        context.Request.Method = "GET";
        context.Request.Path = path;
        context.Request.Scheme = "http";
        context.Request.Host = new HostString("127.0.0.1:18400");
        context.Request.Headers.UserAgent = "NoeBridgeTest/1.0";
        context.Connection.RemoteIpAddress = IPAddress.Loopback;
        if (cookie is not null)
        {
            context.Request.Headers.Cookie = cookie;
        }

        return context;
    }

    [Fact]
    public async Task UseNoeHttpContextUserBridge_ProjectsAuthenticatedSessionClaims_WithoutSecretsOrRoleEscalation()
    {
        (IdentitySessionService sessionService, UserAccount alice, IssuedDeviceSession issued) =
            await CreateAuthenticatedSessionAsync();

        await using ServiceProvider sp = CreateBridgeServices(
            sessionService,
            configureWeb: o =>
            {
                o.LocalWorkspaceId = "ws-primary";
                o.WorkspaceClaimType = "custom:ws";
            },
            configurePty: o =>
            {
                o.WorkspaceClaimType = "pty:ws";
                o.RoleClaimType = "pty:role";
            }).BuildServiceProvider();

        var app = new ApplicationBuilder(sp);
        app.UseNoeHostGuards(o => o.ResolveSurface = _ => NoeRequestSurface.Loopback);
        app.UseNoeHttpContextUserBridge();
        bool reached = false;
        app.Run(ctx =>
        {
            reached = true;
            return Task.CompletedTask;
        });

        RequestDelegate pipeline = app.Build();
        DefaultHttpContext context = CreateLoopbackContext(sp, "/hubs/noe", cookie: $"noe_session={issued.Token}");

        await pipeline(context);

        Assert.True(reached);
        ClaimsPrincipal user = context.User;
        Assert.NotNull(user.Identity);
        Assert.True(user.Identity.IsAuthenticated);
        Assert.Equal(NoeHttpContextUserBridge.AuthenticationType, user.Identity.AuthenticationType);

        Assert.Equal(alice.UserId.Value, user.FindFirstValue(ClaimTypes.NameIdentifier));
        Assert.Equal(alice.UserId.Value, user.FindFirstValue("sub"));
        Assert.Equal(alice.UserId.Value, user.FindFirstValue("noe:user_id"));
        Assert.Equal(issued.Session.SessionId.Value, user.FindFirstValue("noe:session_id"));

        Assert.Equal("ws-primary", user.FindFirstValue("noe:workspace"));
        Assert.Equal("ws-primary", user.FindFirstValue("noe:workspace_id"));
        Assert.Equal("ws-primary", user.FindFirstValue("custom:ws"));
        Assert.Equal("ws-primary", user.FindFirstValue("pty:ws"));

        // IdentitySessionService.ToPrincipal leaves WorkspaceRole null; bridge must NOT invent a role.
        Assert.Null(user.FindFirstValue(ClaimTypes.Role));
        Assert.Null(user.FindFirstValue("role"));
        Assert.Null(user.FindFirstValue("noe:role"));
        Assert.Null(user.FindFirstValue("pty:role"));

        // No raw tokens or user-agent digests leaked into claims.
        Assert.DoesNotContain(user.Claims, c => c.Value.Contains(issued.Token, StringComparison.Ordinal));
        Assert.DoesNotContain(user.Claims, c => c.Value.Contains(issued.Session.UserAgentDigest.Value, StringComparison.Ordinal));

        // Downstream NoeCircuitContext and DefaultPtyAccessAuthorizer work seamlessly.
        var circuit = new NoeCircuitContext(sp);
        var viewer = await circuit.CaptureAsync(context, Ct);
        Assert.NotNull(viewer);
        Assert.Equal(alice.UserId, viewer.UserId);
        Assert.Equal(new WorkspaceId("ws-primary"), viewer.WorkspaceId);

        var ptyAuthorizer = new DefaultPtyAccessAuthorizer(sp.GetRequiredService<PtyTicketOptions>());
        PtyAccessDecision decision = await ptyAuthorizer.AuthorizeAsync(
            new PtyAccessRequest(context, "sbx-1", "pty-1", RequestedReadOnly: false),
            Ct);
        Assert.True(decision.Allowed);
        Assert.Equal(alice.UserId, decision.UserId);
        Assert.Equal(new WorkspaceId("ws-primary"), decision.WorkspaceId);
        Assert.True(decision.ReadOnly); // Least privilege when role is absent.
    }

    [Fact]
    public async Task UseNoeHttpContextUserBridge_LeavesAlreadyAuthenticatedUserUntouched()
    {
        (IdentitySessionService sessionService, _, IssuedDeviceSession issued) =
            await CreateAuthenticatedSessionAsync();

        await using ServiceProvider sp = CreateBridgeServices(sessionService).BuildServiceProvider();

        var existingIdentity = new ClaimsIdentity(
            [new Claim(ClaimTypes.NameIdentifier, "existing-user")],
            authenticationType: "CustomScheme");
        var existingPrincipal = new ClaimsPrincipal(existingIdentity);

        var app = new ApplicationBuilder(sp);
        app.UseNoeHostGuards(o => o.ResolveSurface = _ => NoeRequestSurface.Loopback);
        app.UseNoeHttpContextUserBridge();
        app.Run(_ => Task.CompletedTask);

        RequestDelegate pipeline = app.Build();
        DefaultHttpContext context = CreateLoopbackContext(sp, "/p/demo", cookie: $"noe_session={issued.Token}");
        context.User = existingPrincipal;

        await pipeline(context);

        Assert.Same(existingPrincipal, context.User);
        Assert.Equal("existing-user", context.User.FindFirstValue(ClaimTypes.NameIdentifier));
    }

    [Fact]
    public async Task UseNoeHttpContextUserBridge_AnonymousLoopbackDemo_IsNeverElevated()
    {
        (IdentitySessionService sessionService, _, _) = await CreateAuthenticatedSessionAsync();

        await using ServiceProvider sp = CreateBridgeServices(
            sessionService,
            allowAnonymousLoopbackDemo: true).BuildServiceProvider();

        var app = new ApplicationBuilder(sp);
        app.UseNoeHostGuards(o => o.ResolveSurface = _ => NoeRequestSurface.Loopback);
        app.UseNoeHttpContextUserBridge();
        bool reached = false;
        app.Run(_ =>
        {
            reached = true;
            return Task.CompletedTask;
        });

        RequestDelegate pipeline = app.Build();
        DefaultHttpContext context = CreateLoopbackContext(sp, "/");

        await pipeline(context);

        Assert.True(reached);
        Assert.True(context.IsNoeAnonymousDemo());
        Assert.Null(context.GetNoePrincipal());
        Assert.False(context.User.Identity?.IsAuthenticated == true);
        Assert.Null(context.User.FindFirstValue(ClaimTypes.Role));
        Assert.Null(context.User.FindFirstValue("noe:role"));

        // Resolvers still handle explicit demo/local viewer mode with read-only PTY access.
        var circuit = new NoeCircuitContext(sp);
        var viewer = await circuit.CaptureAsync(context, Ct);
        Assert.NotNull(viewer);
        Assert.Equal(Noe.Web.Projections.SeededIds.UserMario, viewer.UserId);

        var ptyAuthorizer = new DefaultPtyAccessAuthorizer(sp.GetRequiredService<PtyTicketOptions>());
        PtyAccessDecision decision = await ptyAuthorizer.AuthorizeAsync(
            new PtyAccessRequest(context, "sbx-1", "pty-1", RequestedReadOnly: false),
            Ct);
        Assert.True(decision.Allowed);
        Assert.True(decision.ReadOnly);
    }

    [Fact]
    public void CreateClaimsPrincipal_WithRole_EmitsExpectedRoleClaims_AndNoRoleWhenNull()
    {
        var userId = new UserId("u-collab");
        var sessionId = new SessionId("sess-123");
        var workspaceId = new WorkspaceId("ws-42");

        var withRole = new Principal(
            PrincipalKind.User,
            UserId: userId,
            WorkspaceRole: WorkspaceRole.Collaborator,
            SessionId: sessionId);

        ClaimsPrincipal claimsPrincipal = NoeHttpContextUserBridge.CreateClaimsPrincipal(
            withRole,
            workspaceId: workspaceId,
            ptyRoleClaimType: "custom:role");

        Assert.True(claimsPrincipal.Identity?.IsAuthenticated);
        Assert.Equal(NoeHttpContextUserBridge.AuthenticationType, claimsPrincipal.Identity?.AuthenticationType);
        Assert.Equal("u-collab", claimsPrincipal.FindFirstValue(ClaimTypes.NameIdentifier));
        Assert.Equal("u-collab", claimsPrincipal.FindFirstValue("sub"));
        Assert.Equal("u-collab", claimsPrincipal.FindFirstValue("noe:user_id"));
        Assert.Equal("sess-123", claimsPrincipal.FindFirstValue("noe:session_id"));
        Assert.Equal("ws-42", claimsPrincipal.FindFirstValue("noe:workspace"));
        Assert.Equal("ws-42", claimsPrincipal.FindFirstValue("noe:workspace_id"));
        Assert.Equal("Collaborator", claimsPrincipal.FindFirstValue(ClaimTypes.Role));
        Assert.Equal("Collaborator", claimsPrincipal.FindFirstValue("role"));
        Assert.Equal("Collaborator", claimsPrincipal.FindFirstValue("noe:role"));
        Assert.Equal("Collaborator", claimsPrincipal.FindFirstValue("custom:role"));
        Assert.True(claimsPrincipal.IsInRole("Collaborator"));

        var withoutWorkspaceOrRole = new Principal(PrincipalKind.User, UserId: userId);
        ClaimsPrincipal minimal = NoeHttpContextUserBridge.CreateClaimsPrincipal(withoutWorkspaceOrRole);
        Assert.Null(minimal.FindFirstValue(ClaimTypes.Role));
        Assert.Null(minimal.FindFirstValue("noe:workspace"));
        Assert.Null(minimal.FindFirstValue("noe:session_id"));
    }

    [Fact]
    public async Task UseNoeHttpContextUserBridge_LeavesUnauthenticatedContextUntouched_WhenNoPrincipalOrDemo()
    {
        await using ServiceProvider sp = new ServiceCollection().BuildServiceProvider();
        var app = new ApplicationBuilder(sp);
        app.UseNoeHttpContextUserBridge();
        app.Run(_ => Task.CompletedTask);

        RequestDelegate pipeline = app.Build();
        var context = new DefaultHttpContext { RequestServices = sp };
        ClaimsPrincipal originalUser = context.User;

        await pipeline(context);

        Assert.Same(originalUser, context.User);
        Assert.False(context.User.Identity?.IsAuthenticated == true);
    }

    [Fact]
    public async Task AddNoeEventStream_ResolvesCleanlyWithSqliteWritersAndQueueEngine()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-bridge-di-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);

        try
        {
            var services = new ServiceCollection();
            services.AddNoeSqliteWriters(tempDir);
            services.AddNoeQueueEngine();
            services.AddNoeEventStream(new StreamEngineOptions { InMemoryRingCapacity = 128 });

            await using ServiceProvider sp = services.BuildServiceProvider();

            var concrete = sp.GetRequiredService<SqliteEventStream>();
            var iface = sp.GetRequiredService<IEventStream>();
            var projector = sp.GetRequiredService<UiOutboxProjector>();
            var queue = sp.GetRequiredService<INoeQueue>();

            Assert.Same(concrete, iface);
            Assert.NotNull(projector);
            Assert.NotNull(queue);

            // Prove keyed "noe-stream.db" read pool and write executor are wired end-to-end.
            var streamWriter = sp.GetRequiredService<IStreamWriteExecutor>();
            await streamWriter.ExecuteAsync(async (unit, ct) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = StreamSchemaSql.StreamDbSql;
                await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
                return 0;
            }, Ct);

            await concrete.InitializeAsync(Ct);
            Assert.Equal(0L, concrete.RetentionFloor);
            Assert.Equal(0, concrete.RingCount);
        }
        finally
        {
            if (Directory.Exists(tempDir))
            {
                Directory.Delete(tempDir, recursive: true);
            }
        }
    }
}
