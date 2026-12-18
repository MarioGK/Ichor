using System.Net;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Middleware;
using NSubstitute;

namespace Noe.Web.Tests;

public sealed class NoeHostGuardsMiddlewareTests
{
    [Fact]
    public async Task InvokeAsync_TreatsIPv4MappedLoopbackAsLoopbackForAnonymousDemo()
    {
        var options = new NoeHostGuardOptions { AllowAnonymousLoopbackDemo = true };
        options.AddLoopbackHosts(18400);

        HttpContext? reached = null;
        var middleware = new NoeHostGuardsMiddleware(
            ctx =>
            {
                reached = ctx;
                return Task.CompletedTask;
            },
            new HostOriginCsrfGuard(options),
            new NoeHostGuardsMiddlewareOptions { ResolveSurface = _ => NoeRequestSurface.Loopback });

        var mappedLoopback = CreateContext(IPAddress.Parse("::ffff:127.0.0.1"));
        await middleware.InvokeAsync(mappedLoopback);

        Assert.Same(mappedLoopback, reached);
        Assert.True(mappedLoopback.IsNoeAnonymousDemo());

        reached = null;
        var nonLoopback = CreateContext(IPAddress.Parse("::ffff:10.0.0.5"));
        await middleware.InvokeAsync(nonLoopback);

        Assert.Null(reached);
        Assert.Equal(StatusCodes.Status401Unauthorized, nonLoopback.Response.StatusCode);
    }

    [Fact]
    public async Task InvokeAsync_SkipsMeshResolutionForIPv4MappedLoopback_AndNormalizesNonLoopback()
    {
        var options = new NoeHostGuardOptions();
        options.AddLoopbackHosts(18400);

        var sessions = Substitute.For<IDeviceSessionTokenService>();
        sessions.AuthenticateSessionTokenAsync(
                Arg.Any<string>(),
                Arg.Any<Sha256Digest>(),
                Arg.Any<PeerId?>(),
                Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<DeviceSession>.Failure(NoeErrorCode.PolicyDenied, "invalid")));

        var mesh = Substitute.For<IMeshProvider>();
        mesh.ResolvePeerByAddressAsync(Arg.Any<IPAddress>(), Arg.Any<CancellationToken>())
            .Returns(Task.FromResult<MeshPeerIdentity?>(null));

        var middleware = new NoeHostGuardsMiddleware(
            _ => Task.CompletedTask,
            new HostOriginCsrfGuard(options),
            new NoeHostGuardsMiddlewareOptions
            {
                ResolveSurface = _ => NoeRequestSurface.Loopback,
                ResolveMeshPeer = true,
            },
            sessions,
            mesh);

        var mappedLoopback = CreateContext(IPAddress.Parse("::ffff:127.0.0.1"), cookie: "noe_session=dummy-token");
        await middleware.InvokeAsync(mappedLoopback);
        await mesh.DidNotReceive().ResolvePeerByAddressAsync(Arg.Any<IPAddress>(), Arg.Any<CancellationToken>());

        var mappedMesh = CreateContext(IPAddress.Parse("::ffff:10.0.0.5"), cookie: "noe_session=dummy-token");
        await middleware.InvokeAsync(mappedMesh);
        await mesh.Received(1).ResolvePeerByAddressAsync(IPAddress.Parse("10.0.0.5"), Arg.Any<CancellationToken>());
    }

    // ---- FX-T15A: the session principal is bound to a workspace by the identity store -----------------------------

    private const string UserAgent = "Mozilla/5.0 (X11; Linux) NoeTest/1.0";
    private const string Passphrase = "correct horse battery staple";
    private static readonly Principal SystemActor = new(PrincipalKind.System);

    private sealed class Identity
    {
        public InMemoryIdentityStore Store { get; } = new();

        public IdentitySessionService Service { get; }

        public Identity() => Service = new IdentitySessionService(Store,
            Options.Create(new IdentitySessionOptions { PassphraseIterations = PassphraseVerifier.MinimumIterations }), TimeProvider.System);

        public async Task<(IssuedDeviceSession Issued, Principal Actor)> SignInAsync(string handle)
        {
            var user = (await Service.CreateUserAsync(SystemActor, handle.ToUpperInvariant(), handle, Passphrase.AsMemory(), default)).Value!;
            var issued = (await Service.OpenSessionWithTokenAsync(user.UserId, Passphrase.AsMemory(), "device-" + handle,
                IdentityTokens.ComputeUserAgentDigest(UserAgent), null, default)).Value!;
            return (issued, IdentitySessionService.ToPrincipal(issued.Session));
        }

        public async Task<WorkspaceId> CreateWorkspaceAsync(Principal owner, string name) =>
            (await Service.CreateWorkspaceAsync(owner, name, "#7C5CFF", default)).Value!.WorkspaceId;

        public async Task<Principal?> InvokeAsync(IssuedDeviceSession issued, Func<HttpContext, DeviceSession, WorkspaceId?>? resolveWorkspace = null)
        {
            var options = new NoeHostGuardOptions();
            options.AddLoopbackHosts(18400);
            HttpContext? reached = null;
            var middleware = new NoeHostGuardsMiddleware(
                ctx =>
                {
                    reached = ctx;
                    return Task.CompletedTask;
                },
                new HostOriginCsrfGuard(options),
                new NoeHostGuardsMiddlewareOptions { ResolveSurface = _ => NoeRequestSurface.Loopback, ResolveWorkspace = resolveWorkspace },
                sessions: Service,
                identity: Service,
                store: Store);
            var context = CreateContext(IPAddress.Loopback, cookie: "noe_session=" + issued.Token);
            await middleware.InvokeAsync(context);
            Assert.Same(context, reached);
            Assert.NotNull(context.GetNoeSession());
            return context.GetNoePrincipal();
        }
    }

    [Fact]
    public async Task InvokeAsync_BindsTheSessionPrincipalToItsOnlyWorkspace()
    {
        var identity = new Identity();
        var (issued, owner) = await identity.SignInAsync("alice");
        WorkspaceId workspace = await identity.CreateWorkspaceAsync(owner, "Core team");

        Principal principal = Assert.IsType<Principal>(await identity.InvokeAsync(issued));
        Assert.Equal(workspace, principal.WorkspaceId);
        Assert.Equal(WorkspaceRole.Owner, principal.WorkspaceRole);
        Assert.Equal(issued.Session.SessionId, principal.SessionId);
    }

    [Fact]
    public async Task InvokeAsync_NeverGuessesAWorkspace_AndNeverGrantsAForeignOne()
    {
        var identity = new Identity();
        var (alone, _) = await identity.SignInAsync("carol");
        Principal unscoped = Assert.IsType<Principal>(await identity.InvokeAsync(alone));
        Assert.Null(unscoped.WorkspaceId);
        Assert.Null(unscoped.WorkspaceRole);

        var (issued, owner) = await identity.SignInAsync("alice");
        WorkspaceId first = await identity.CreateWorkspaceAsync(owner, "First");
        WorkspaceId second = await identity.CreateWorkspaceAsync(owner, "Second");
        var (_, bob) = await identity.SignInAsync("bob");
        WorkspaceId foreign = await identity.CreateWorkspaceAsync(bob, "Bob's");

        // Two memberships and no host hint: no workspace is picked.
        Principal ambiguous = Assert.IsType<Principal>(await identity.InvokeAsync(issued));
        Assert.Null(ambiguous.WorkspaceId);
        Assert.Null(ambiguous.WorkspaceRole);

        Principal chosen = Assert.IsType<Principal>(await identity.InvokeAsync(issued, (_, _) => second));
        Assert.Equal(second, chosen.WorkspaceId);
        Assert.Equal(WorkspaceRole.Owner, chosen.WorkspaceRole);
        Assert.NotEqual(first, chosen.WorkspaceId);

        // A workspace the user is not a member of is never bound: the principal stays unscoped.
        Principal denied = Assert.IsType<Principal>(await identity.InvokeAsync(issued, (_, _) => foreign));
        Assert.Null(denied.WorkspaceId);
        Assert.Null(denied.WorkspaceRole);
    }

    private static DefaultHttpContext CreateContext(IPAddress remoteIp, string? cookie = null)
    {
        var context = new DefaultHttpContext();
        context.Request.Method = "GET";
        context.Request.Path = "/";
        context.Request.Scheme = "http";
        context.Request.Host = new HostString("127.0.0.1:18400");
        context.Request.Headers.UserAgent = "Mozilla/5.0 (X11; Linux) NoeTest/1.0";
        context.Connection.RemoteIpAddress = remoteIp;
        if (cookie is not null)
        {
            context.Request.Headers.Cookie = cookie;
        }

        return context;
    }
}
