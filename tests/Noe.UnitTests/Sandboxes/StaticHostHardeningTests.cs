using System.Net;
using System.Text;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Bootstrap;
using Noe.Sandboxes.StaticHost;

namespace Noe.UnitTests.Sandboxes;

public sealed class StaticHostHardeningTests
{
    private static readonly DateTimeOffset FixedNow = new(2026, 12, 18, 19, 30, 0, TimeSpan.Zero);

    [Theory]
    [InlineData("https://host.internal:18420/?token=leak")]
    [InlineData("https://host.internal:18420/?")]
    [InlineData("https://host.internal:18420/#frag")]
    [InlineData("https://host.internal:18420/#")]
    [InlineData("https://host.internal:18420/sub%3Ffoo=bar")]
    [InlineData("https://host.internal:18420/sub%3ffoo=bar")]
    [InlineData("https://host.internal:18420/sub%23frag")]
    public void StaticHostDefinition_Validate_RejectsQueryFragmentAndEncodedDelimiters(string badUrl)
    {
        var def = CreateDefinition("host-bad", new Uri(badUrl));
        var result = def.Validate();
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
    }

    [Fact]
    public async Task StaticHostProvider_BuildProbeUri_PreservesPercentEscapingFromAbsoluteUri()
    {
        var def = CreateDefinition("host-esc", new Uri("https://host.internal:18420/api%20v1"));
        Assert.True(def.Validate().IsSuccess);

        var requestedUris = new List<string>();
        var handler = new FakeHttpMessageHandler(req =>
        {
            requestedUris.Add(req.RequestUri!.AbsoluteUri);
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"stage":"ready"}""", Encoding.UTF8, "application/json")
            });
        });

        var registry = new InMemoryStaticHostRegistry([def]);
        var provider = new StaticHostProvider(registry, new HttpClient(handler), timeProvider: new FakeTimeProvider(FixedNow));

        var readiness = await provider.GetReadinessAsync(def.ResolveExternalId(), CancellationToken.None);
        Assert.True(readiness.ExecutionReady);
        Assert.Equal(
            [
                "https://host.internal:18420/api%20v1/_noe/livez",
                "https://host.internal:18420/api%20v1/_noe/readyz",
            ],
            requestedUris);
    }

    [Fact]
    public async Task StaticHostProvider_ReadyzBodyExceeding64KiB_FailsClosed()
    {
        var def = CreateDefinition("host-big", new Uri("https://host.internal:18420"));
        var oversized = new string('x', StaticHostProvider.MaxReadyzBodyBytes + 1);
        var handler = new FakeHttpMessageHandler(req =>
        {
            if (req.RequestUri!.AbsolutePath == SandboxDefaults.GuestLivezPath)
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK));

            var stream = new MemoryStream(Encoding.UTF8.GetBytes(oversized));
            // StreamContent without Content-Length simulates chunked transfer exceeding 64 KiB.
            var content = new StreamContent(stream);
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content });
        });

        var registry = new InMemoryStaticHostRegistry([def]);
        var provider = new StaticHostProvider(registry, new HttpClient(handler), timeProvider: new FakeTimeProvider(FixedNow));

        var readiness = await provider.GetReadinessAsync(def.ResolveExternalId(), CancellationToken.None);
        Assert.True(readiness.LivezOk);
        Assert.False(readiness.ExecutionReady);
        Assert.Equal(GuestReadinessStage.ProcessAlive, readiness.Stage);
        Assert.Contains("65536", readiness.BlockingReason, StringComparison.Ordinal);
    }

    [Fact]
    public void InMemoryStaticHostRegistry_TrimsHostIdKeyOnRegister()
    {
        var def = CreateDefinition("  padded-host  ", new Uri("https://padded.internal:18420"));
        var registry = new InMemoryStaticHostRegistry([def]);

        Assert.NotNull(registry.GetByHostId("padded-host"));
        Assert.NotNull(registry.GetByHostId("  padded-host  "));
    }

    [Fact]
    public void AddNoeStaticHosts_ConfiguresTimeoutAndSocketsHandlerHardening()
    {
        var services = new ServiceCollection();
        services.AddNoeStaticHosts(new StaticHostProviderOptions());
        using var sp = services.BuildServiceProvider();

        var factory = sp.GetRequiredService<IHttpClientFactory>();
        var client = factory.CreateClient(StaticHostProvider.HttpClientName);
        Assert.Equal(TimeSpan.FromSeconds(10), client.Timeout);

        var handlerFactory = sp.GetRequiredService<IHttpMessageHandlerFactory>();
        var handler = handlerFactory.CreateHandler(StaticHostProvider.HttpClientName);
        SocketsHttpHandler? sockets = FindSocketsHandler(handler);
        Assert.NotNull(sockets);
        Assert.False(sockets.AllowAutoRedirect);
        Assert.False(sockets.UseCookies);
        Assert.Equal(TimeSpan.FromSeconds(5), sockets.ConnectTimeout);
    }

    private static SocketsHttpHandler? FindSocketsHandler(HttpMessageHandler? handler)
    {
        while (handler is not null)
        {
            if (handler is SocketsHttpHandler sockets)
                return sockets;
            if (handler is DelegatingHandler delegating)
                handler = delegating.InnerHandler;
            else
                return null;
        }

        return null;
    }

    private static StaticHostDefinition CreateDefinition(string hostId, Uri baseUrl) =>
        new(
            HostId: hostId,
            BaseUrl: baseUrl,
            MeshAddress: "100.64.10.50",
            Pool: "byo",
            TrustGroups: [TrustGroup.Private],
            Capacity: new StaticHostCapacity(VCpus: 4, MemoryGb: 16, DiskGb: 100));

    private sealed class FakeHttpMessageHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            handler(request);
    }
}
