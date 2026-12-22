using System.Net;
using System.Net.Http.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Policy;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Middleware;

namespace Noe.Web.Tests.Auth;

public sealed class AuthEndpointsTests
{
    private const string Phrase = "correct horse battery staple";
    private const string Origin = "https://noe.example";
    private static readonly object Owner = new { handle = "alice", displayName = "Alice", workspace = "Studio", passphrase = Phrase };

    private static async Task<WebApplication> StartAsync(string peer = "10.11.99.12")
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddRazorComponents();
        builder.Services.AddNoeIdentitySessions(o =>
        {
            o.PassphraseIterations = PassphraseVerifier.MinimumIterations;
            o.MaxFailedSignInAttempts = 2;
        }, o => o.AllowedHosts.Add("noe.example:443"));
        var app = builder.Build();
        app.Use((context, next) =>
        {
            context.Connection.RemoteIpAddress = IPAddress.Parse(peer);
            return next();
        });
        app.UseNoeForwardedHeaders(new NoeConfig { Web = new NoeWebConfig { TrustedProxies = ["10.11.99.0/24"] } });
        app.UseNoeHostGuards();
        app.UseNoeHttpContextUserBridge();
        app.MapNoeAuthEndpoints();
        app.MapGet("/", (HttpContext ctx) => ctx.User.FindFirst(NoeHttpContextUserBridge.WorkspaceIdClaimType)?.Value ?? "none");
        app.MapGet("/fonts/test.woff2", () => "font");
        await app.StartAsync();
        return app;
    }

    private static HttpClient Client(WebApplication app, string? cookie = null, bool csrf = true)
    {
        var client = app.GetTestClient();
        var headers = client.DefaultRequestHeaders;
        headers.Add("X-Forwarded-Host", "noe.example");
        headers.Add("X-Forwarded-Proto", "https");
        headers.Add("X-Forwarded-For", "192.0.2.1");
        headers.Add("Origin", Origin);
        if (csrf)
            headers.Add("X-Noe-Csrf", "1");
        if (cookie is not null)
            headers.Add("Cookie", cookie);
        return client;
    }

    private static string Cookie(HttpResponseMessage response, string name) =>
        response.Headers.GetValues("Set-Cookie").Single(c => c.StartsWith(name, StringComparison.Ordinal)).Split(';')[0];

    [Fact]
    public async Task SetupWithNativeFormSignsInOnceAndProtectsUnsafeRequests()
    {
        await using var app = await StartAsync();
        using var client = Client(app, csrf: false);
        client.DefaultRequestHeaders.Accept.ParseAdd("text/html");
        Assert.Equal("/auth/setup", (await client.GetAsync("/")).Headers.Location?.OriginalString);
        Assert.Equal("font", await client.GetStringAsync("/fonts/test.woff2"));
        var page = await client.GetAsync("/auth/setup");
        Assert.Equal("same-origin", Assert.Single(page.Headers.GetValues("Referrer-Policy")));
        var html = await page.Content.ReadAsStringAsync();
        Assert.Contains("Create owner account", html);
        // The sign-in card uses its own static stylesheet (no Blazor or /_content assets before a session exists).
        Assert.Contains("href=\"/css/login.css\"", html, StringComparison.Ordinal);
        Assert.Contains("<main class=\"noe-auth__card\">", html, StringComparison.Ordinal);
        Assert.Contains("<link rel=\"manifest\" href=\"/manifest.webmanifest\">", html, StringComparison.Ordinal);
        Assert.Contains("<link rel=\"apple-touch-icon\" sizes=\"180x180\" href=\"/icons/apple-touch-icon.png\">", html, StringComparison.Ordinal);
        Assert.Contains("<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">", html, StringComparison.Ordinal);
        // Icon-led fields and an icon-only show/hide toggle; icons render inline or from the anonymous /icons/ sprite.
        Assert.Contains("data-icon=\"at-sign\"", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"lock-keyhole\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Show password\" aria-pressed=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"rocket\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("/_content/", html, StringComparison.Ordinal);
        var token = Regex.Match(html, """name="__RequestVerificationToken" value="([^"]+)""").Groups[1].Value;
        Assert.NotEmpty(token);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/auth/setup", Owner)).StatusCode);
        client.DefaultRequestHeaders.Add("Cookie", Cookie(page, ".AspNetCore.Antiforgery"));
        var form = new Dictionary<string, string>
        {
            ["handle"] = "alice", ["displayName"] = "Alice", ["workspace"] = "Studio", ["passphrase"] = Phrase,
            ["__RequestVerificationToken"] = token,
        };
        var setup = await client.PostAsync("/auth/setup", new FormUrlEncodedContent(form));
        Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
        Assert.Equal("/", setup.Headers.Location?.OriginalString);
        var header = setup.Headers.GetValues("Set-Cookie").Single(c => c.StartsWith("__Host-noe_session=", StringComparison.Ordinal));
        foreach (string flag in new[] { "httponly", "secure", "samesite=strict", "path=/" })
            Assert.Contains(flag, header, StringComparison.OrdinalIgnoreCase);
        using var signed = Client(app, Cookie(setup, "__Host-noe_session"));
        Assert.NotEqual("none", await signed.GetStringAsync("/"));
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/auth/setup")).StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await signed.PostAsJsonAsync("/auth/setup", Owner)).StatusCode);
        Assert.Equal("/auth/login?next=%2Fp%2Fx%3Ftab%3D1", (await client.GetAsync("/p/x?tab=1")).Headers.Location?.OriginalString);
        foreach (var path in new[] { "/api/x", "/cmd/x", "/stream/x" })
        {
            var denied = await client.GetAsync(path);
            Assert.Equal(HttpStatusCode.Unauthorized, denied.StatusCode);
            Assert.Equal("application/json", denied.Content.Headers.ContentType?.MediaType);
        }
    }

    [Fact]
    public async Task SignedInBrowserCanSubmitStepUpWithOnlyTheFormToken()
    {
        await using var app = await StartAsync();
        using var client = Client(app);
        var setup = await client.PostAsJsonAsync("/auth/setup", Owner);
        Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
        using var login = Client(app, csrf: false);
        var loginPage = await login.GetAsync("/auth/login");
        Assert.Equal("same-origin", Assert.Single(loginPage.Headers.GetValues("Referrer-Policy")));
        var loginToken = Regex.Match(await loginPage.Content.ReadAsStringAsync(), """name="__RequestVerificationToken" value="([^"]+)""").Groups[1].Value;
        login.DefaultRequestHeaders.Add("Cookie", Cookie(loginPage, ".AspNetCore.Antiforgery"));
        var result = await login.PostAsync("/auth/login", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["handle"] = "alice", ["passphrase"] = Phrase, ["__RequestVerificationToken"] = loginToken,
        }));
        Assert.Equal(HttpStatusCode.Redirect, result.StatusCode);
        var cookie = Cookie(result, "__Host-noe_session");
        using var signed = Client(app, cookie, csrf: false);
        var page = await signed.GetAsync("/auth/step-up");
        Assert.Equal("same-origin", Assert.Single(page.Headers.GetValues("Referrer-Policy")));
        var html = await page.Content.ReadAsStringAsync();
        var token = Regex.Match(html, """name="__RequestVerificationToken" value="([^"]+)""").Groups[1].Value;
        using var formClient = Client(app, cookie + "; " + Cookie(page, ".AspNetCore.Antiforgery"), csrf: false);
        var form = new Dictionary<string, string> { ["passphrase"] = Phrase, ["__RequestVerificationToken"] = token };
        var response = await formClient.PostAsync("/auth/step-up", new FormUrlEncodedContent(form));
        Assert.Equal(HttpStatusCode.Redirect, response.StatusCode);
    }

    [Fact]
    public async Task LoginStepUpAndLogoutRespectLocalRedirectsAndRevocation()
    {
        await using var app = await StartAsync();
        using var client = Client(app);
        await client.PostAsJsonAsync("/auth/setup", Owner);
        foreach (var next in new[] { "//external.example", "/\\external.example", "https://external.example" })
        {
            var login = await client.PostAsJsonAsync("/auth/login", new { handle = "alice", passphrase = Phrase, next });
            Assert.Equal("/", login.Headers.Location?.OriginalString);
        }
        var ok = await client.PostAsJsonAsync("/auth/login", new { handle = "alice", passphrase = Phrase, next = "/p/x?tab=1" });
        Assert.Equal("/p/x?tab=1", ok.Headers.Location?.OriginalString);
        using var signed = Client(app, Cookie(ok, "__Host-noe_session"));
        Assert.Equal(HttpStatusCode.OK, (await signed.GetAsync("/auth/step-up")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await signed.PostAsJsonAsync("/auth/step-up", new { passphrase = "wrong" })).StatusCode);
        Assert.Equal(HttpStatusCode.Redirect, (await signed.PostAsJsonAsync("/auth/step-up", Owner)).StatusCode);
        var logout = await signed.PostAsync("/auth/logout", null);
        Assert.Equal("/auth/login", logout.Headers.Location?.OriginalString);
        Assert.Equal(HttpStatusCode.Unauthorized, (await signed.GetAsync("/")).StatusCode);
        for (int i = 0; i < 3; i++)
        {
            var failed = await client.PostAsJsonAsync("/auth/login", new { handle = "alice", passphrase = "wrong" });
            Assert.Equal(i == 2 ? HttpStatusCode.TooManyRequests : HttpStatusCode.Unauthorized, failed.StatusCode);
        }
    }

    [Fact]
    public async Task InviteIsSingleUseAndWorkspaceCookieRequiresLiveMembership()
    {
        await using var app = await StartAsync();
        using var client = Client(app);
        var setup = await client.PostAsJsonAsync("/auth/setup", Owner);
        var ownerCookie = Cookie(setup, "__Host-noe_session");
        using var signed = Client(app, ownerCookie);
        var service = app.Services.GetRequiredService<IdentitySessionService>();
        var issued = (await service.OpenSessionByHandleWithTokenAsync("alice", Phrase.AsMemory(), "test",
            IdentityTokens.ComputeUserAgentDigest("test"), null, default)).Value;
        var actor = IdentitySessionService.ToPrincipal(issued.Session);
        var second = (await service.CreateWorkspaceAsync(actor, "Second", "#3d9cff", default)).Value.WorkspaceId;
        var token = (await service.CreateInviteAsync(actor, second, WorkspaceRole.Viewer, TimeSpan.FromMinutes(5), default)).Value.Token;
        using var invalid = await client.PostAsJsonAsync("/auth/invite", new { token, handle = "bob", passphrase = "short123" });
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        var retryPage = await invalid.Content.ReadAsStringAsync();
        Assert.Contains($"name=\"token\" value=\"{token}\"", retryPage);
        Assert.DoesNotContain("short123", retryPage);
        var invite = new { token, handle = "bob", displayName = "Bob", passphrase = Phrase };
        var accepted = await client.PostAsJsonAsync("/auth/invite", invite);
        Assert.Equal(HttpStatusCode.Redirect, accepted.StatusCode);
        Assert.False((await client.PostAsJsonAsync("/auth/invite", invite)).IsSuccessStatusCode);
        using var bob = Client(app, Cookie(accepted, "__Host-noe_session"));
        Assert.Equal(second.Value, await bob.GetStringAsync("/"));
        Assert.Equal(HttpStatusCode.Forbidden, (await bob.PostAsJsonAsync("/auth/workspace", new { workspaceId = "missing" })).StatusCode);
        signed.DefaultRequestHeaders.Accept.ParseAdd("text/html");
        Assert.Equal("/auth/workspaces", (await signed.GetAsync("/")).Headers.Location?.OriginalString);
        const string destination = "/settings/analytics?range=30";
        var chooserLocation = (await signed.GetAsync(destination)).Headers.Location;
        Assert.Equal("/auth/workspaces?next=%2Fsettings%2Fanalytics%3Frange%3D30", chooserLocation?.OriginalString);
        var chooser = await signed.GetAsync(chooserLocation);
        Assert.Equal("same-origin", Assert.Single(chooser.Headers.GetValues("Referrer-Policy")));
        string html = await chooser.Content.ReadAsStringAsync();
        Assert.Contains("Studio", html);
        Assert.Contains("Second", html);
        Assert.DoesNotContain("passphrase", html);
        Assert.Contains($"name=\"next\" value=\"{destination}\"", html, StringComparison.Ordinal);
        var csrf = Regex.Match(html, """name="__RequestVerificationToken" value="([^"]+)""").Groups[1].Value;
        using var form = Client(app, ownerCookie + "; " + Cookie(chooser, ".AspNetCore.Antiforgery"), csrf: false);
        var selected = await form.PostAsync("/auth/workspace", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["workspaceId"] = second.Value, ["__RequestVerificationToken"] = csrf, ["next"] = destination,
        }));
        Assert.Equal(destination, selected.Headers.Location?.OriginalString);
        var workspaceCookie = Cookie(selected, "__Host-noe_ws=");
        using var switched = Client(app, ownerCookie + "; " + workspaceCookie);
        Assert.Equal(second.Value, await switched.GetStringAsync("/"));
        var login = await switched.PostAsJsonAsync("/auth/login", Owner);
        Assert.Equal(workspaceCookie, Cookie(login, "__Host-noe_ws="));
        using var expiredSession = Client(app, "__Host-noe_session=expired; " + workspaceCookie);
        var mustLogin = await expiredSession.GetAsync("/auth/login");
        Assert.DoesNotContain(mustLogin.Headers.GetValues("Set-Cookie"), token => token.StartsWith("__Host-noe_ws=", StringComparison.Ordinal));
        using var stale = Client(app, ownerCookie + "; __Host-noe_ws=ws-stale");
        stale.DefaultRequestHeaders.Accept.ParseAdd("text/html");
        Assert.Equal("/auth/workspaces", (await stale.GetAsync("/")).Headers.Location?.OriginalString);
    }

    [Fact]
    public async Task UntrustedPeerCannotReplaceTheHost()
    {
        await using var app = await StartAsync("192.0.2.1");
        using var client = Client(app);
        Assert.Equal(HttpStatusCode.MisdirectedRequest, (await client.GetAsync("/auth/login")).StatusCode);
    }

    [Theory]
    [InlineData("abcdefghi")]
    [InlineData("123456789")]
    public async Task SetupRequiresOnlyHandleAndNineCharLettersOrNumbersPassword(string password)
    {
        await using var app = await StartAsync();
        using var client = Client(app, csrf: false);
        var page = await client.GetAsync("/auth/setup");
        var html = await page.Content.ReadAsStringAsync();
        Assert.DoesNotContain("name=\"displayName\"", html);
        Assert.DoesNotContain("name=\"workspace\"", html);
        Assert.Contains("minlength=\"9\"", html);

        var token = Regex.Match(html, """name="__RequestVerificationToken" value="([^"]+)""").Groups[1].Value;
        client.DefaultRequestHeaders.Add("Cookie", Cookie(page, ".AspNetCore.Antiforgery"));

        var tooShort = await client.PostAsync("/auth/setup", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["handle"] = "mario",
            ["passphrase"] = password[..8],
            ["__RequestVerificationToken"] = token,
        }));
        Assert.Equal(HttpStatusCode.BadRequest, tooShort.StatusCode);

        var ok = await client.PostAsync("/auth/setup", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["handle"] = "mario",
            ["passphrase"] = password,
            ["__RequestVerificationToken"] = token,
        }));
        Assert.Equal(HttpStatusCode.Redirect, ok.StatusCode);

        var service = app.Services.GetRequiredService<IdentitySessionService>();
        var issued = await service.OpenSessionByHandleWithTokenAsync("mario", password.AsMemory(), "test",
            IdentityTokens.ComputeUserAgentDigest("test"), null, default);
        Assert.True(issued.IsSuccess);
        var actor = IdentitySessionService.ToPrincipal(issued.Value.Session);
        var account = await service.GetUserAsync(actor, issued.Value.Session.UserId, default);
        Assert.True(account.IsSuccess);
        Assert.Equal("mario", account.Value.Handle);
        Assert.Equal("mario", account.Value.DisplayName);

        using var signed = Client(app, Cookie(ok, "__Host-noe_session"));
        var defaultWsId = new WorkspaceId(await signed.GetStringAsync("/"));
        var defaultWs = await service.GetWorkspaceAsync(actor, defaultWsId, default);
        Assert.True(defaultWs.IsSuccess);
        Assert.Equal("mario", defaultWs.Value.Name);

        var inviteToken = (await service.CreateInviteAsync(actor, defaultWsId, WorkspaceRole.Collaborator, TimeSpan.FromMinutes(5), default)).Value.Token;
        using var api = Client(app);
        var inviteAccepted = await api.PostAsJsonAsync("/auth/invite", new { token = inviteToken, handle = "teammate", passphrase = password });
        Assert.Equal(HttpStatusCode.Redirect, inviteAccepted.StatusCode);
    }
}
