using System.Net;
using Microsoft.AspNetCore.Http;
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
