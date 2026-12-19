using System.Net;
using System.Text;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Live;

public sealed class ProviderConnectionProbeTests
{
    private const string Key = "sk-test-SECRET-123";
    private static readonly WorkspaceId Ws = new("ws-probe");
    private static readonly UserId Owner = new("u-owner");
    private static readonly UserId Collab = new("u-collab");

    private static InMemoryIdentityStore Identity(bool ownerDisabled = false, bool ownerRemoved = false)
    {
        var store = new InMemoryIdentityStore();
        store.ExecuteAsync(tx =>
        {
            var now = DateTimeOffset.UtcNow;
            tx.PutUser(new(new(Owner, "Owner", "owner", "#abcdef", now, DisabledAt: ownerDisabled ? now : null), null));
            tx.PutUser(new(new(Collab, "Collab", "collab", "#abcdef", now), null));
            tx.PutMember(new(Ws, Owner, WorkspaceRole.Owner, null, now, ownerRemoved ? now : null));
            tx.PutMember(new(Ws, Collab, WorkspaceRole.Collaborator, Owner, now));
            return 0;
        }, CancellationToken.None).AsTask().GetAwaiter().GetResult();
        return store;
    }

    private static ViewerContext Viewer(UserId user, WorkspaceRole role) => new(user, "n", "h", Ws, role);
    private static readonly ViewerContext OwnerViewer = Viewer(Owner, WorkspaceRole.Owner);

    private sealed class Stub(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        public List<HttpRequestMessage> Requests { get; } = [];
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add(request);
            return respond(request, ct);
        }
    }

    private static Stub Json(string body, HttpStatusCode status = HttpStatusCode.OK) =>
        new((_, _) => Task.FromResult(new HttpResponseMessage(status)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
        }));

    [Theory]
    [InlineData("openai-responses", "https://api.openai.com/v1/models")]
    [InlineData("openai-chat", "https://api.openai.com/v1/models")]
    [InlineData("mistral", "https://api.mistral.ai/v1/models")]
    [InlineData("xai", "https://api.x.ai/v1/models")]
    public async Task BearerProviders_ListModelsFromOfficialEndpoint(string provider, string url)
    {
        var stub = Json("""{"data":[{"id":"m-b"},{"id":"m-a"},{"id":"m-a"},{"id":"bad id"},{"nope":1}]}""");
        using var probe = ProviderConnectionProbe.WithHandler(Identity(), stub);

        var result = await probe.CheckAsync(OwnerViewer, provider, $"  {Key}  ", CancellationToken.None);

        Assert.Null(result.Error);
        Assert.Equal(["m-a", "m-b"], result.Models);
        var request = Assert.Single(stub.Requests);
        Assert.Equal(HttpMethod.Get, request.Method);
        Assert.Equal(url, request.RequestUri!.ToString());
        Assert.Equal("Bearer", request.Headers.Authorization!.Scheme);
        Assert.Equal(Key, request.Headers.Authorization.Parameter);
        Assert.DoesNotContain(Key, request.RequestUri.ToString());
    }

    [Fact]
    public async Task Anthropic_UsesApiKeyHeader()
    {
        var stub = Json("""{"data":[{"id":"claude-x","type":"model"}],"has_more":false}""");
        using var probe = ProviderConnectionProbe.WithHandler(Identity(), stub);

        var result = await probe.CheckAsync(OwnerViewer, "anthropic", Key, CancellationToken.None);

        Assert.Null(result.Error);
        Assert.Equal(["claude-x"], result.Models);
        var request = Assert.Single(stub.Requests);
        Assert.Equal("api.anthropic.com", request.RequestUri!.Host);
        Assert.Equal(Key, Assert.Single(request.Headers.GetValues("x-api-key")));
        Assert.Equal("2023-06-01", Assert.Single(request.Headers.GetValues("anthropic-version")));
        Assert.Null(request.Headers.Authorization);
    }

    [Fact]
    public async Task Google_UsesHeaderNotQueryAndFiltersToGenerateContent()
    {
        var stub = Json("""
            {"models":[
              {"name":"models/gemini-pro","supportedGenerationMethods":["generateContent","countTokens"]},
              {"name":"models/embedding-1","supportedGenerationMethods":["embedContent"]}
            ]}
            """);
        using var probe = ProviderConnectionProbe.WithHandler(Identity(), stub);

        var result = await probe.CheckAsync(OwnerViewer, "google-genai", Key, CancellationToken.None);

        Assert.Null(result.Error);
        Assert.Equal(["gemini-pro"], result.Models);
        var request = Assert.Single(stub.Requests);
        Assert.Equal(Uri.UriSchemeHttps, request.RequestUri!.Scheme);
        Assert.Equal("generativelanguage.googleapis.com", request.RequestUri.Host);
        Assert.DoesNotContain(Key, request.RequestUri.ToString());
        Assert.Equal(Key, Assert.Single(request.Headers.GetValues("x-goog-api-key")));
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized, "rejected")]
    [InlineData(HttpStatusCode.Forbidden, "rejected")]
    [InlineData(HttpStatusCode.TooManyRequests, "rate limiting")]
    [InlineData(HttpStatusCode.InternalServerError, "HTTP 500")]
    [InlineData(HttpStatusCode.Found, "redirect")]
    public async Task ErrorStatuses_AreSanitized(HttpStatusCode status, string expected)
    {
        var stub = Json("{\"error\":{\"message\":\"Incorrect API key provided: " + Key + "\"}}", status);
        using var probe = ProviderConnectionProbe.WithHandler(Identity(), stub);

        var result = await probe.CheckAsync(OwnerViewer, "openai-chat", Key, CancellationToken.None);

        Assert.Empty(result.Models);
        Assert.Contains(expected, result.Error);
        Assert.DoesNotContain(Key, result.Error);
        Assert.DoesNotContain("Incorrect", result.Error);
    }

    [Fact]
    public async Task Redirect_IsNotFollowed()
    {
        var stub = new Stub((_, _) =>
        {
            var r = new HttpResponseMessage(HttpStatusCode.TemporaryRedirect);
            r.Headers.Location = new Uri("https://evil.example/collect");
            return Task.FromResult(r);
        });
        using var probe = ProviderConnectionProbe.WithHandler(Identity(), stub);

        var result = await probe.CheckAsync(OwnerViewer, "xai", Key, CancellationToken.None);

        Assert.NotNull(result.Error);
        Assert.Single(stub.Requests);
    }

    [Fact]
    public async Task NetworkFailure_IsSanitized()
    {
        var stub = new Stub((_, _) => throw new HttpRequestException($"boom {Key} at 10.0.0.1"));
        using var probe = ProviderConnectionProbe.WithHandler(Identity(), stub);

        var result = await probe.CheckAsync(OwnerViewer, "mistral", Key, CancellationToken.None);

        Assert.Equal("Could not reach the provider.", result.Error);
    }

    [Fact]
    public async Task OversizedAndMalformedBodies_Fail()
    {
        var big = new string('x', ProviderConnectionProbe.MaxResponseBytes + 10);
        using (var probe = ProviderConnectionProbe.WithHandler(Identity(), Json(big)))
            Assert.Contains("too large", (await probe.CheckAsync(OwnerViewer, "xai", Key, CancellationToken.None)).Error);
        using (var probe = ProviderConnectionProbe.WithHandler(Identity(), Json("<html>nope</html>")))
            Assert.Contains("unreadable", (await probe.CheckAsync(OwnerViewer, "xai", Key, CancellationToken.None)).Error);
        using (var probe = ProviderConnectionProbe.WithHandler(Identity(), Json("""{"object":"list"}""")))
            Assert.Contains("unreadable", (await probe.CheckAsync(OwnerViewer, "xai", Key, CancellationToken.None)).Error);
    }

    [Fact]
    public async Task CallerCancellation_Propagates()
    {
        using var cts = new CancellationTokenSource();
        var stub = new Stub(async (_, ct) =>
        {
            await cts.CancelAsync();
            await Task.Delay(Timeout.Infinite, ct);
            return new HttpResponseMessage(HttpStatusCode.OK);
        });
        using var probe = ProviderConnectionProbe.WithHandler(Identity(), stub);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            probe.CheckAsync(OwnerViewer, "openai-chat", Key, cts.Token));
    }

    public static TheoryData<string, string?> BadInputs => new()
    {
        { "openai-chat", "" },
        { "openai-chat", "   " },
        { "openai-chat", null },
        { "openai-chat", "sk-abc\r\nX-Evil: 1" },
        { "openai-chat", "sk-ünicode" },
        { "openai-chat", new string('a', ProviderConnectionProbe.MaxSecretLength + 1) },
        { "custom-openai", Key },
        { "OPENAI-CHAT", Key },
    };

    [Theory]
    [MemberData(nameof(BadInputs))]
    public async Task BadInputs_FailWithoutNetwork(string provider, string? secret)
    {
        var stub = Json("""{"data":[]}""");
        using var probe = ProviderConnectionProbe.WithHandler(Identity(), stub);

        var result = await probe.CheckAsync(OwnerViewer, provider, secret!, CancellationToken.None);

        Assert.NotNull(result.Error);
        Assert.Empty(stub.Requests);
    }

    [Fact]
    public async Task NonOwners_AndStaleOwners_AreRefusedWithoutNetwork()
    {
        var stub = Json("""{"data":[{"id":"m"}]}""");
        var cases = new (InMemoryIdentityStore Store, ViewerContext Viewer)[]
        {
            (Identity(), Viewer(Collab, WorkspaceRole.Collaborator)),
            (Identity(), Viewer(Collab, WorkspaceRole.Owner)),           // claims owner, store says collaborator
            (Identity(ownerDisabled: true), OwnerViewer),
            (Identity(ownerRemoved: true), OwnerViewer),
            (Identity(), OwnerViewer with { WorkspaceId = new WorkspaceId("ws-other") }),
        };
        foreach (var (store, viewer) in cases)
        {
            using var probe = ProviderConnectionProbe.WithHandler(store, stub);
            var result = await probe.CheckAsync(viewer, "openai-chat", Key, CancellationToken.None);
            Assert.Contains("owner", result.Error);
        }
        Assert.Empty(stub.Requests);
    }

    [Fact]
    public async Task WithoutIdentityStore_FailsClosed_AndRegistersViaDi()
    {
        var services = new ServiceCollection();
        services.TryAddSingleton<ProviderConnectionProbe>();
        using (var sp = services.BuildServiceProvider())
        {
            var probe = sp.GetRequiredService<ProviderConnectionProbe>();
            var result = await probe.CheckAsync(OwnerViewer, "openai-chat", Key, CancellationToken.None);
            Assert.Contains("owner", result.Error);
        }

        services.AddSingleton<IIdentityStore>(Identity());
        using (var sp = services.BuildServiceProvider())
            Assert.NotNull(sp.GetRequiredService<ProviderConnectionProbe>());
    }
}
