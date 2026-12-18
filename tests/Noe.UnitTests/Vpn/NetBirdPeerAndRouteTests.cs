using System.Net;
using System.Text.Json.Nodes;
using Noe.Contracts.Mesh;
using Noe.Vpn;

namespace Noe.UnitTests.Vpn;

public sealed partial class NetBirdProviderTests
{
    [Theory]
    [InlineData("")]
    [InlineData("null")]
    [InlineData("[")]
    [InlineData("[null]")]
    [InlineData("""[{"name":"no-id","ip":"100.64.0.1"}]""")]
    [InlineData("""[{"id":"../bad","name":"bad","ip":"100.64.0.1"}]""")]
    [InlineData("""[{"id":"peer","name":"bad","ip":"not-an-address"}]""")]
    [InlineData("""[{"id":"peer","name":"bad","ip":"1234"}]""")]
    [InlineData("""[{"id":"peer","name":"bad","ip":"100.64.0.1","ipv6":"100.64.0.2"}]""")]
    [InlineData("""[{"id":"good","name":"a","ip":"100.64.0.1"},{"id":"missing-ip","name":"b"}]""")]
    [InlineData("[]", HttpStatusCode.PartialContent)]
    [InlineData("", HttpStatusCode.NoContent)]
    public async Task ListPeers_IncompleteOrUnmappableResponseIsNotEvidenceOfDeletion(
        string payload, HttpStatusCode code = HttpStatusCode.OK)
    {
        var (provider, _, _) = CreateSut(CreateOptions(), (_, _) => JsonResponse(payload, code));
        using var lifetime = provider;
        await Assert.ThrowsAsync<InvalidDataException>(() => provider.ListPeersAsync(CancellationToken.None));
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            provider.ResolvePeerByAddressAsync(IPAddress.Parse("100.64.0.1"), CancellationToken.None));
    }

    [Fact]
    public async Task GetPeerByExternalId_OnlyExactId404ConfirmsAbsenceEvenWithEmptyList()
    {
        const string id = "chacbco6lnnbn6cg5s90";
        var peer = JsonNode.Parse(LoadFixture("netbird_peers_list_200.json").Body!)![0]!;
        int lookups = 0;
        var (provider, handler, _) = CreateSut(CreateOptions(), (request, _) =>
        {
            if (request.RequestUri!.AbsolutePath == "/api/peers")
                return JsonResponse("[]");
            Assert.Equal("/api/peers/" + id, request.RequestUri.AbsolutePath);
            return ++lookups switch
            {
                1 => JsonResponse(peer.ToJsonString()),
                2 => JsonResponse("""{"id":"another","name":"other","ip":"100.64.0.1"}"""),
                3 => JsonResponse("""{"id":"chacbco6lnnbn6cg5s90","name":"bad","ip":"invalid"}"""),
                4 => JsonResponse("null"),
                5 => new HttpResponseMessage(HttpStatusCode.ServiceUnavailable),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound)
            };
        });
        using var lifetime = provider;
        Task<MeshPeer?> Lookup() => provider.GetPeerByExternalIdAsync(id, CancellationToken.None);
        Assert.Empty(await provider.ListPeersAsync(CancellationToken.None));
        Assert.Equal(id, (await Lookup())!.Identity.ExternalPeerId);
        await Assert.ThrowsAsync<InvalidDataException>(Lookup);
        await Assert.ThrowsAsync<InvalidDataException>(Lookup);
        await Assert.ThrowsAsync<InvalidDataException>(Lookup);
        await Assert.ThrowsAsync<NetBirdApiException>(Lookup);
        Assert.Null(await Lookup());
        await Assert.ThrowsAsync<ArgumentException>(() => provider.GetPeerByExternalIdAsync("../other", CancellationToken.None));
        Assert.Equal(6, lookups);
        Assert.All(handler.Requests, r => Assert.Equal(HttpMethod.Get, r.Method));
    }

    [Theory]
    [InlineData("[]")]
    [InlineData("""[{"domain":"other.example.com","supports_private":true,"validated":true}]""")]
    [InlineData("""[{"domain":"example.com","supports_private":true,"validated":false}]""")]
    [InlineData("""[{"domain":"example.com","supports_private":true,"validated":true},{"domain":"noe.example.com","supports_private":false,"validated":true}]""")]
    public async Task EnsureRoute_RequiresValidatedPrivateDomainBeforeServiceLookup(string domains)
    {
        var (provider, handler, _) = CreateSut(CreateOptions(), (_, _) => JsonResponse(domains));
        using var lifetime = provider;
        var route = new RouteSpec(RouteKind.PrivateUi, "noe.proxy.noe.example.com", "/");
        await Assert.ThrowsAsync<InvalidOperationException>(() => provider.EnsureRouteAsync(route, CancellationToken.None));
        Assert.Equal("/api/reverse-proxies/domains", Assert.Single(handler.Requests).Path);
    }

    [Theory]
    [InlineData("target_id", "\"other-peer\"")]
    [InlineData("target_type", "\"network\"")]
    [InlineData("host", "\"100.64.0.11\"")]
    [InlineData("protocol", "\"http\"")]
    [InlineData("port", "8444")]
    [InlineData("enabled", "false")]
    [InlineData("access_action", "\"bypass\"")]
    [InlineData("path", "\"/hooks/\"")]
    [InlineData("enabled", "false", true)]
    [InlineData("terminated", "true", true)]
    [InlineData("mode", "\"tcp\"", true)]
    [InlineData("private", "false", true)]
    [InlineData("pass_host_header", "false", true)]
    [InlineData("rewrite_redirects", "true", true)]
    [InlineData("access_groups", "[\"unexpected-group\"]", true)]
    [InlineData("targets", "[]", true)]
    public async Task EnsureRoute_RejectsExistingServiceWithDifferentConfiguration(
        string field, string value, bool serviceLevel = false)
    {
        var service = JsonNode.Parse(LoadFixture("netbird_reverse_proxy_service_private_ui_200.json").Body!)!;
        var record = serviceLevel ? service : service["targets"]![0]!;
        record[field] = JsonNode.Parse(value);
        var (provider, handler, _) = CreateSut(CreateOptions(), (request, _) =>
            request.RequestUri!.AbsolutePath.EndsWith("/domains", StringComparison.Ordinal)
                ? ToResponse(LoadFixture("netbird_reverse_proxy_domains_200.json"))
                : JsonResponse($"[{service.ToJsonString()}]"));
        using var lifetime = provider;
        var route = new RouteSpec(RouteKind.PrivateUi, "noe.proxy.noe.example.com", "/");
        var conflict = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            provider.EnsureRouteAsync(route, CancellationToken.None));
        Assert.Contains("conflicting", conflict.Message);
        Assert.All(handler.Requests, r => Assert.Equal(HttpMethod.Get, r.Method));
    }
}
