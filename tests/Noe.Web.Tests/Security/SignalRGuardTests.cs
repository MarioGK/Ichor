using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Middleware;
using NSubstitute;

namespace Noe.Web.Tests.Security;

public sealed class SignalRGuardTests
{
    private const string Host = "noe.example";
    private const string Origin = "https://" + Host;
    private const string Foreign = "https://other.example";
    private const string Token = "valid-session";
    private const int Passed = StatusCodes.Status204NoContent;

    [Theory]
    [InlineData("/_blazor/negotiate")]
    [InlineData("/hubs/noe/negotiate")]
    public async Task Negotiate_OnlyWaivesTheCsrfHeader(string path)
    {
        Assert.Equal(Passed, await SendAsync("POST", path, origin: "https://NOE.example:443"));
        Assert.Equal(421, await SendAsync("POST", path, host: "other.example", origin: Foreign));
        Assert.Equal(403, await SendAsync("POST", path, origin: Foreign));
        Assert.Equal(403, await SendAsync("POST", path, origin: Foreign, csrf: true));
        Assert.Equal(403, await SendAsync("POST", path, origin: null, requireOrigin: false));
        Assert.Equal(401, await SendAsync("POST", path, token: null));
        Assert.Equal(401, await SendAsync("POST", path, token: "expired"));
        Assert.Equal(403, await SendAsync("DELETE", path));
        Assert.Equal(403, await SendAsync("POST", path + "/extra"));
    }

    [Theory]
    [InlineData("GET", "/_blazor")]
    [InlineData("CONNECT", "/_blazor")]
    [InlineData("GET", "/hubs/noe")]
    [InlineData("CONNECT", "/hubs/noe")]
    public async Task WebSocket_RequiresHostOriginAndSession(string method, string path)
    {
        Assert.Equal(Passed, await SendAsync(method, path, websocket: true));
        Assert.Equal(421, await SendAsync(method, path, websocket: true, host: "other.example", origin: Foreign));
        Assert.Equal(403, await SendAsync(method, path, websocket: true, origin: Foreign));
        Assert.Equal(403, await SendAsync(method, path, websocket: true, origin: null, requireOrigin: false));
        Assert.Equal(401, await SendAsync(method, path, websocket: true, token: null));
    }

    [Theory]
    [InlineData("/_blazor")]
    [InlineData("/hubs/noe")]
    public async Task Hub_OrdinaryWritesStillRequireCsrf(string path)
    {
        Assert.Equal(403, await SendAsync("POST", path));
        Assert.Equal(403, await SendAsync("CONNECT", path));
    }

    [Theory]
    [InlineData("/_noe/version")]
    [InlineData("/manifest.webmanifest")]
    [InlineData("/sw.js")]
    [InlineData("/favicon.ico")]
    [InlineData("/icons/app.png")]
    [InlineData("/css/noe.css")]
    [InlineData("/fonts/test.woff2")]
    [InlineData("/js/app.js")]
    [InlineData("/vendor/monaco/vs/loader.js")]
    [InlineData("/_framework/blazor.web.js")]
    public async Task Assets_AllowOnlyAnonymousReadsOnAllowedHosts(string path)
    {
        Assert.Equal(Passed, await SendAsync("GET", path, token: null, origin: null));
        Assert.Equal(Passed, await SendAsync("HEAD", path, token: null, origin: null));
        Assert.Equal(421, await SendAsync("GET", path, token: null, host: "other.example"));
        Assert.Equal(401, await SendAsync("POST", path, token: null, csrf: true));
        Assert.Equal(401, await SendAsync("OPTIONS", path, token: null));
    }

    [Theory]
    [InlineData("/_blazor")]
    [InlineData("/_blazor/initializers")]
    [InlineData("/hubs/noe")]
    [InlineData("/ws/pty")]
    [InlineData("/cmd/settings/theme")]
    [InlineData("/api/teams")]
    public async Task PrivateEndpoints_RequireSessionEvenWithHtmlAccept(string path)
    {
        Assert.Equal(401, await SendAsync("GET", path, token: null, acceptHtml: true));
    }

    [Theory]
    [InlineData("/api/voice/snippets")]
    [InlineData("/api/teams")]
    [InlineData("/api/projects/noe/work-items")]
    [InlineData("/api/projects/noe/soul/capture")]
    public async Task ApiWrites_RequireSessionCsrfAndSameOrigin(string path)
    {
        Assert.Equal(Passed, await SendAsync("POST", path, csrf: true));
        Assert.Equal(401, await SendAsync("POST", path, csrf: true, token: null));
        Assert.Equal(403, await SendAsync("POST", path));
        Assert.Equal(403, await SendAsync("POST", path, csrf: true, origin: Foreign));
    }

    private static async Task<int> SendAsync(string method, string path, string? token = Token,
        string? origin = Origin, string host = Host, bool csrf = false, bool websocket = false,
        bool requireOrigin = true, bool acceptHtml = false)
    {
        var options = new NoeHostGuardOptions { RequireOriginOnUnsafeMethods = requireOrigin };
        options.AllowedHosts.Add(Host);
        var sessions = Substitute.For<IDeviceSessionTokenService>();
        var now = DateTimeOffset.UtcNow;
        var session = new DeviceSession(SessionId.New(), UserId.New(), "device", now, now, now.AddHours(1), Sha256Digest.Compute("test"));
        sessions.AuthenticateSessionTokenAsync(Arg.Any<string>(), Arg.Any<Sha256Digest>(), Arg.Any<PeerId?>(), Arg.Any<CancellationToken>())
            .Returns(call => ValueTask.FromResult(call.Arg<string>() == Token
                ? NoeResult<DeviceSession>.Success(session)
                : NoeResult<DeviceSession>.Failure(NoeErrorCode.PolicyDenied, "invalid")));

        var middleware = new NoeHostGuardsMiddleware(context =>
        {
            if (token is not null)
            {
                Assert.Same(session, context.GetNoeSession());
                Assert.Equal(session.SessionId, context.GetNoePrincipal()?.SessionId);
            }
            context.Response.StatusCode = Passed;
            return Task.CompletedTask;
        }, new HostOriginCsrfGuard(options), new NoeHostGuardsMiddlewareOptions(), sessions);

        var http = new DefaultHttpContext();
        var request = http.Request;
        request.Method = method;
        request.Path = path;
        request.Scheme = "https";
        request.Host = new HostString(host);
        request.Protocol = method == "CONNECT" ? "HTTP/2" : "HTTP/1.1";
        if (origin is not null) request.Headers.Origin = origin;
        if (token is not null) request.Headers.Cookie = "__Host-noe_session=" + token;
        if (csrf) request.Headers["X-Noe-Csrf"] = "1";
        if (acceptHtml) request.Headers.Accept = "text/html";
        if (websocket && method == "CONNECT")
        {
            var feature = Substitute.For<IHttpExtendedConnectFeature>();
            feature.IsExtendedConnect.Returns(true);
            feature.Protocol.Returns("websocket");
            http.Features.Set(feature);
        }
        else if (websocket)
        {
            request.Headers.Connection = "Upgrade";
            request.Headers.Upgrade = "websocket";
        }
        await middleware.InvokeAsync(http);
        return http.Response.StatusCode;
    }
}
