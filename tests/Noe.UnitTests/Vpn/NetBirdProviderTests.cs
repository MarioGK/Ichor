using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Vpn;

namespace Noe.UnitTests.Vpn;

public sealed partial class NetBirdProviderTests
{
    private const string FixtureDirRelative = "tests/Noe.SandboxSmokeTests/Fixtures";

    private static string LoadFixturePath(string fileName)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            string candidate = Path.Combine(dir.FullName, FixtureDirRelative, fileName);
            if (File.Exists(candidate))
                return candidate;
            dir = dir.Parent;
        }

        throw new FileNotFoundException($"Could not locate fixture '{fileName}' under '{FixtureDirRelative}'.");
    }

    private static FixtureExchange LoadFixture(string fileName)
    {
        string raw = File.ReadAllText(LoadFixturePath(fileName));
        var root = JsonNode.Parse(raw)!.AsObject();
        var response = root["response"]!.AsObject();
        int status = response["status"]!.GetValue<int>();
        string? body = response["body"]?.ToJsonString();
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (response["headers"] is JsonObject headerObj)
        {
            foreach (var (k, v) in headerObj)
            {
                if (v is not null)
                    headers[k] = v.GetValue<string>();
            }
        }

        return new FixtureExchange(fileName, (HttpStatusCode)status, body, headers);
    }

    private static HttpResponseMessage ToResponse(FixtureExchange fixture)
    {
        var msg = new HttpResponseMessage(fixture.StatusCode);
        if (fixture.Body is not null)
            msg.Content = new StringContent(fixture.Body, Encoding.UTF8, "application/json");
        else
            msg.Content = new StringContent(string.Empty, Encoding.UTF8);

        foreach (var (key, value) in fixture.Headers)
        {
            if (key.Equals("Content-Type", StringComparison.OrdinalIgnoreCase))
                continue;
            msg.Headers.TryAddWithoutValidation(key, value);
        }

        return msg;
    }

    private static NetBirdOptions CreateOptions(
        MeshDeploymentMode mode = MeshDeploymentMode.CloudByop,
        bool certificateReady = true,
        TimeProvider? timeProvider = null) =>
        new()
        {
            ManagementUrl = new Uri("https://api.netbird.io"),
            DeploymentMode = mode,
            AdminTokenProvider = _ => ValueTask.FromResult<string?>("nbp_test_token_redacted"),
            AutoGroups = ["grp_noe_sandboxes_private"],
            PrivateAccessGroups = ["grp_noe_team_members"],
            TargetPeerId = "chacbco6lnnbn6cg5s01",
            PrivateTargetHost = "100.64.0.10",
            PrivateTargetPort = 8443,
            PrivateTargetProtocol = "https",
            PublicTargetHost = "100.64.0.10",
            PublicTargetPort = 8444,
            PublicTargetProtocol = "http",
            PrivateHostname = "noe.proxy.noe.example.com",
            PublicHostname = "hooks.proxy.noe.example.com",
            CertificateReady = certificateReady,
            TimeProvider = timeProvider ?? TimeProvider.System
        };

    private static (NetBirdMeshProvider Provider, RecordingHandler Handler, FakeCliRunner Cli) CreateSut(
        NetBirdOptions options,
        Func<HttpRequestMessage, string?, HttpResponseMessage> handlerFunc,
        INoeQueue? queue = null)
    {
        var handler = new RecordingHandler(handlerFunc);
        var httpClient = new HttpClient(handler);
        var apiClient = new NetBirdApiClient(httpClient, options);
        var cli = new FakeCliRunner();
        var provider = new NetBirdMeshProvider(apiClient, cli, options,
            identityBindingStore: new NetBirdIdentityBindingStore(options.DataDirectory),
            setupKeyStore: new NetBirdSetupKeyStore(options.DataDirectory), queue: queue);
        return (provider, handler, cli);
    }

    [Fact]
    public async Task ValidateDeployment_CloudByop_WithPrivateClusterAndValidatedDomain_Passes()
    {
        var clusters = LoadFixture("netbird_reverse_proxy_clusters_byop_private_200.json");
        var domains = LoadFixture("netbird_reverse_proxy_domains_200.json");
        var (provider, handler, _) = CreateSut(CreateOptions(MeshDeploymentMode.CloudByop), (req, _) =>
            req.RequestUri!.AbsolutePath switch
            {
                "/api/reverse-proxies/clusters" => ToResponse(clusters),
                "/api/reverse-proxies/domains" => ToResponse(domains),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound)
            });

        var detailed = await provider.ValidateDeploymentDetailedAsync(CancellationToken.None);

        Assert.True(detailed.Report.IsReady);
        Assert.True(detailed.Report.CertificateReady);
        Assert.True(detailed.Report.Capabilities.HasFlag(MeshCapabilities.PrivateProxy));
        Assert.True(detailed.Report.Capabilities.HasFlag(MeshCapabilities.PublicRoute));
        Assert.True(detailed.Report.Capabilities.HasFlag(MeshCapabilities.BoundedSetupKeys));
        Assert.True(detailed.Report.Capabilities.HasFlag(MeshCapabilities.UserspaceNetstack));
        Assert.True(detailed.Report.Capabilities.HasFlag(MeshCapabilities.PeerDelete));
        Assert.Equal("proxy.noe.example.com", detailed.PrivateClusterAddress);
        Assert.Equal("proxy.noe.example.com", detailed.PrivateDomain);
        Assert.Null(detailed.DiagnosticMessage);
        Assert.All(handler.Requests, r => Assert.Equal("Token nbp_test_token_redacted", r.Authorization));
    }

    [Fact]
    public async Task ValidateDeployment_CloudByop_WithOnlySharedCloudClusters_FailsValidationWithClearDiagnostic()
    {
        var clusters = LoadFixture("netbird_reverse_proxy_clusters_cloud_shared_200.json");
        var domains = LoadFixture("netbird_reverse_proxy_domains_200.json");
        var (provider, _, _) = CreateSut(CreateOptions(MeshDeploymentMode.CloudByop), (req, _) =>
            req.RequestUri!.AbsolutePath switch
            {
                "/api/reverse-proxies/clusters" => ToResponse(clusters),
                "/api/reverse-proxies/domains" => ToResponse(domains),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound)
            });

        var detailed = await provider.ValidateDeploymentDetailedAsync(CancellationToken.None);
        var report = await provider.ValidateDeploymentAsync(CancellationToken.None);

        Assert.False(report.IsReady);
        Assert.False(report.Capabilities.HasFlag(MeshCapabilities.PrivateProxy));
        Assert.False(report.CertificateReady);
        Assert.NotNull(detailed.DiagnosticMessage);
        Assert.Contains("shared", detailed.DiagnosticMessage, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("BYOP", detailed.DiagnosticMessage, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("Direct", detailed.DiagnosticMessage, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ValidateDeployment_SelfHosted_RequiresPrivateClusterAndDomain()
    {
        var sharedClusters = LoadFixture("netbird_reverse_proxy_clusters_cloud_shared_200.json");
        var privateClusters = LoadFixture("netbird_reverse_proxy_clusters_byop_private_200.json");
        var domains = LoadFixture("netbird_reverse_proxy_domains_200.json");

        var (failingProvider, _, _) = CreateSut(CreateOptions(MeshDeploymentMode.SelfHosted), (req, _) =>
            req.RequestUri!.AbsolutePath switch
            {
                "/api/reverse-proxies/clusters" => ToResponse(sharedClusters),
                "/api/reverse-proxies/domains" => ToResponse(domains),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound)
            });
        var failReport = await failingProvider.ValidateDeploymentAsync(CancellationToken.None);
        Assert.False(failReport.IsReady);
        Assert.False(failReport.Capabilities.HasFlag(MeshCapabilities.PrivateProxy));

        var (passingProvider, _, _) = CreateSut(CreateOptions(MeshDeploymentMode.SelfHosted), (req, _) =>
            req.RequestUri!.AbsolutePath switch
            {
                "/api/reverse-proxies/clusters" => ToResponse(privateClusters),
                "/api/reverse-proxies/domains" => ToResponse(domains),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound)
            });
        var passReport = await passingProvider.ValidateDeploymentAsync(CancellationToken.None);
        Assert.True(passReport.IsReady);
        Assert.True(passReport.Capabilities.HasFlag(MeshCapabilities.PrivateProxy));
    }

    [Fact]
    public async Task ValidateDeployment_Direct_BypassesReverseProxyApiAndChecksCertificate()
    {
        var (readyProvider, readyHandler, _) = CreateSut(
            CreateOptions(MeshDeploymentMode.Direct, certificateReady: true),
            (_, _) => throw new InvalidOperationException("Direct mode must not call reverse proxy endpoints."));
        var ready = await readyProvider.ValidateDeploymentAsync(CancellationToken.None);
        Assert.True(ready.IsReady);
        Assert.Equal(MeshDeploymentMode.Direct, ready.Mode);
        Assert.False(ready.Capabilities.HasFlag(MeshCapabilities.PrivateProxy));
        Assert.True(ready.Capabilities.HasFlag(MeshCapabilities.UserspaceNetstack));
        Assert.Empty(readyHandler.Requests);

        var (unreadyProvider, _, _) = CreateSut(
            CreateOptions(MeshDeploymentMode.Direct, certificateReady: false),
            (_, _) => throw new InvalidOperationException("Direct mode must not call reverse proxy endpoints."));
        var unready = await unreadyProvider.ValidateDeploymentAsync(CancellationToken.None);
        Assert.False(unready.IsReady);
    }

    [Fact]
    public async Task CreateAndRevokeEnrollment_UsesBoundedOneOffNonEphemeralKeyWithMin86400AndActiveRevoke()
    {
        var createFixture = LoadFixture("netbird_setup_keys_create_200.json");
        var revokeFixture = LoadFixture("netbird_setup_keys_revoke_200.json");
        var fakeTime = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 19, 30, 0, TimeSpan.Zero));
        string? sinkKey = null;
        SecretId sinkRef = default;
        var options = CreateOptions(timeProvider: fakeTime);
        options.SetupKeySecretSink = (keyRef, plaintext, _) =>
        {
            sinkRef = keyRef;
            sinkKey = plaintext;
            return ValueTask.CompletedTask;
        };

        var (provider, handler, _) = CreateSut(options, (req, _) =>
            (req.Method.Method, req.RequestUri!.AbsolutePath) switch
            {
                ("POST", "/api/setup-keys") => ToResponse(createFixture),
                ("PUT", "/api/setup-keys/2531583362") => ToResponse(revokeFixture),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound)
            }, AcceptingQueue());

        var request = new EnrollmentRequest(new SandboxId("ab12cd34ef"), 1, TimeSpan.FromMinutes(30));
        var issued = await provider.CreateEnrollmentDetailedAsync(request, CancellationToken.None);

        var createReq = Assert.Single(handler.Requests);
        Assert.Equal(HttpMethod.Post, createReq.Method);
        Assert.Equal("/api/setup-keys", createReq.Path);
        var createJson = JsonNode.Parse(createReq.Body!)!.AsObject();
        Assert.Equal("noe-sbx-ab12cd34ef-gen1", createJson["name"]!.GetValue<string>());
        Assert.Equal("one-off", createJson["type"]!.GetValue<string>());
        Assert.Equal(1, createJson["usage_limit"]!.GetValue<int>());
        Assert.False(createJson["ephemeral"]!.GetValue<bool>());
        Assert.Equal(86400, createJson["expires_in"]!.GetValue<int>());
        Assert.False(createJson["allow_extra_dns_labels"]!.GetValue<bool>());
        Assert.Equal("grp_noe_sandboxes_private", createJson["auto_groups"]![0]!.GetValue<string>());

        Assert.Equal("2531583362", issued.SetupKeyId);
        Assert.Equal(fakeTime.GetUtcNow().AddMinutes(30), issued.ActiveRevokeDeadline);
        Assert.Equal(issued.Enrollment.SetupKeyRef, sinkRef);
        Assert.Equal("A616097E-FCF0-48FA-9354-CA4A61142761", sinkKey);
        Assert.DoesNotContain("A616097E", issued.ToString(), StringComparison.Ordinal);
        var serialized = JsonSerializer.Serialize(issued);
        Assert.DoesNotContain(issued.PlaintextKey, serialized, StringComparison.Ordinal);
        Assert.DoesNotContain(nameof(issued.PlaintextKey), serialized, StringComparison.Ordinal);
        Assert.DoesNotContain("A616097E", issued.Enrollment.SetupKeyRef.Value, StringComparison.Ordinal);

        var revoked = await provider.RevokeEnrollmentAsync(issued.Enrollment, CancellationToken.None);
        Assert.True(revoked.Revoked);
        Assert.Equal("revoked", revoked.State);
        Assert.Equal("2531583362", revoked.SetupKeyId);

        var revokeReq = handler.Requests[1];
        Assert.Equal(HttpMethod.Put, revokeReq.Method);
        Assert.Equal("/api/setup-keys/2531583362", revokeReq.Path);
        var revokeJson = JsonNode.Parse(revokeReq.Body!)!.AsObject();
        Assert.True(revokeJson["revoked"]!.GetValue<bool>());
        Assert.Equal("grp_noe_sandboxes_private", revokeJson["auto_groups"]![0]!.GetValue<string>());
    }

    [Fact]
    public void SetupKeyResponse_RedactsSecretInDiagnostics()
    {
        var type = typeof(NetBirdApiClient).Assembly.GetType("Noe.Vpn.NetBirdSetupKey", throwOnError: true)!;
        var response = JsonSerializer.Deserialize(LoadFixture("netbird_setup_keys_create_200.json").Body!, type)!;
        Assert.Contains("[REDACTED]", response.ToString());
        Assert.DoesNotContain("A616097E", response.ToString());
    }

    [Fact]
    public async Task ListPeersAndResolveByAddress_MapsFixturePeersAccurately()
    {
        var peersFixture = LoadFixture("netbird_peers_list_200.json");
        var (provider, handler, _) = CreateSut(CreateOptions(), (req, _) =>
            req.RequestUri!.AbsolutePath == "/api/peers"
                ? ToResponse(peersFixture)
                : new HttpResponseMessage(HttpStatusCode.NotFound));

        var peers = await provider.ListPeersAsync(CancellationToken.None);
        var peer = Assert.Single(peers);
        Assert.Equal("chacbco6lnnbn6cg5s90", peer.Identity.ExternalPeerId);
        Assert.Equal("100.64.0.42", peer.Identity.MeshAddress);
        Assert.Equal(NodeRole.Sandbox, peer.Role);
        Assert.Equal(PeerTrustLevel.Sandbox, peer.Trust);
        Assert.True(peer.Online);

        var resolvedV4 = await provider.ResolvePeerByAddressAsync(IPAddress.Parse("100.64.0.42"), CancellationToken.None);
        Assert.NotNull(resolvedV4);
        Assert.Equal("chacbco6lnnbn6cg5s90", resolvedV4.ExternalPeerId);
        Assert.Contains("ip=100.64.0.42", handler.Requests[1].Query, StringComparison.Ordinal);

        var resolvedV6 = await provider.ResolvePeerByAddressAsync(IPAddress.Parse("fd00:4e42:ab12::0042"), CancellationToken.None);
        Assert.NotNull(resolvedV6);
        Assert.Equal("chacbco6lnnbn6cg5s90", resolvedV6.ExternalPeerId);

        var missing = await provider.ResolvePeerByAddressAsync(IPAddress.Parse("100.64.0.99"), CancellationToken.None);
        Assert.Null(missing);
    }

    [Fact]
    public async Task DeletePeer_Treats200And204And404AsIdempotentSuccessAndRejectsTraversal()
    {
        var delete200 = LoadFixture("netbird_peers_delete_200.json");
        var delete404 = LoadFixture("netbird_peers_delete_404.json");
        int call = 0;

        var (provider, handler, _) = CreateSut(CreateOptions(), (_, _) =>
        {
            call++;
            return call switch
            {
                1 => ToResponse(delete200),
                2 => new HttpResponseMessage(HttpStatusCode.NoContent),
                3 => ToResponse(delete404),
                _ => new HttpResponseMessage(HttpStatusCode.InternalServerError)
            };
        });

        await provider.DeletePeerAsync("chacbco6lnnbn6cg5s90", CancellationToken.None);
        await provider.DeletePeerAsync("chacbco6lnnbn6cg5s90", CancellationToken.None);
        await provider.DeletePeerAsync("chacbco6lnnbn6cg5s90", CancellationToken.None);
        Assert.Equal(3, handler.Requests.Count);
        Assert.All(handler.Requests, r => Assert.Equal(HttpMethod.Delete, r.Method));

        await Assert.ThrowsAnyAsync<ArgumentException>(() => provider.DeletePeerAsync("", CancellationToken.None));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => provider.DeletePeerAsync("../admin", CancellationToken.None));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => provider.DeletePeerAsync("peer/sub", CancellationToken.None));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => provider.DeletePeerAsync("peer\\sub", CancellationToken.None));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => provider.DeletePeerAsync("-flag", CancellationToken.None));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => provider.DeletePeerAsync("peer?x=1", CancellationToken.None));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => provider.DeletePeerAsync("peer%2f..", CancellationToken.None));
    }

    [Fact]
    public async Task EnsureRoute_EnforcesPrivateUiVsPublicWebhookSeparationAndCreatesBothFixtures()
    {
        var domains = LoadFixture("netbird_reverse_proxy_domains_200.json");
        var privateService = LoadFixture("netbird_reverse_proxy_service_private_ui_200.json");
        var publicService = LoadFixture("netbird_reverse_proxy_service_public_hooks_200.json");
        var createdServices = new List<JsonObject>();

        var (provider, handler, _) = CreateSut(CreateOptions(), (req, body) =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath == "/api/reverse-proxies/domains")
                return ToResponse(domains);
            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath == "/api/reverse-proxies/services")
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(JsonSerializer.Serialize(createdServices), Encoding.UTF8, "application/json")
                };
            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath == "/api/reverse-proxies/services")
            {
                var reqObj = JsonNode.Parse(body!)!.AsObject();
                bool isPrivate = reqObj["private"]!.GetValue<bool>();
                var fixture = isPrivate ? privateService : publicService;
                var respObj = JsonNode.Parse(fixture.Body!)!.AsObject();
                createdServices.Add(respObj);
                return ToResponse(fixture);
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        });

        var uiRoute = new RouteSpec(RouteKind.PrivateUi, "noe.proxy.noe.example.com", "/");
        var hooksRoute = new RouteSpec(RouteKind.PublicWebhook, "hooks.proxy.noe.example.com", "/hooks/");

        var uiResult = await provider.EnsureRouteAsync(uiRoute, CancellationToken.None);
        Assert.True(uiResult.Changed);
        var uiIdempotent = await provider.EnsureRouteAsync(uiRoute, CancellationToken.None);
        Assert.False(uiIdempotent.Changed);

        var hooksResult = await provider.EnsureRouteAsync(hooksRoute, CancellationToken.None);
        Assert.True(hooksResult.Changed);
        Assert.False((await provider.EnsureRouteAsync(hooksRoute, CancellationToken.None)).Changed);

        var postBodies = handler.Requests
            .Where(r => r.Method == HttpMethod.Post && r.Path == "/api/reverse-proxies/services")
            .Select(r => JsonNode.Parse(r.Body!)!.AsObject())
            .ToList();
        Assert.Equal(2, postBodies.Count);

        var uiPayload = postBodies[0];
        Assert.True(uiPayload["private"]!.GetValue<bool>());
        Assert.Equal("grp_noe_team_members", uiPayload["access_groups"]![0]!.GetValue<string>());
        Assert.Equal("/", uiPayload["targets"]![0]!["path"]!.GetValue<string>());
        Assert.Equal(8443, uiPayload["targets"]![0]!["port"]!.GetValue<int>());

        var hooksPayload = postBodies[1];
        Assert.False(hooksPayload["private"]!.GetValue<bool>());
        Assert.False(hooksPayload.ContainsKey("access_groups"));
        Assert.Equal("/hooks/", hooksPayload["targets"]![0]!["path"]!.GetValue<string>());
        Assert.Equal("bypass", hooksPayload["targets"]![0]!["access_action"]!.GetValue<string>());
        Assert.Equal(8444, hooksPayload["targets"]![0]!["port"]!.GetValue<int>());

        // Reject UI on public webhook hostname
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            provider.EnsureRouteAsync(new RouteSpec(RouteKind.PrivateUi, "hooks.proxy.noe.example.com", "/"), CancellationToken.None));

        // Reject webhook on private UI hostname
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            provider.EnsureRouteAsync(new RouteSpec(RouteKind.PublicWebhook, "noe.proxy.noe.example.com", "/hooks/"), CancellationToken.None));

        // Reject UI on non-private shared domain (supports_private: false)
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            provider.EnsureRouteAsync(new RouteSpec(RouteKind.PrivateUi, "noe.example.netbird.app", "/"), CancellationToken.None));
    }

    [Fact]
    public async Task EnsureRoute_On409Conflict_ThrowsNetBirdApiExceptionWithRequestIdAndMessage()
    {
        var domains = LoadFixture("netbird_reverse_proxy_domains_200.json");
        var conflict = LoadFixture("netbird_error_409_conflict.json");

        var (provider, _, _) = CreateSut(CreateOptions(), (req, _) =>
        {
            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath == "/api/reverse-proxies/domains")
                return ToResponse(domains);
            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath == "/api/reverse-proxies/services")
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("[]", Encoding.UTF8, "application/json")
                };
            return ToResponse(conflict);
        });

        var ex = await Assert.ThrowsAsync<NetBirdApiException>(() =>
            provider.EnsureRouteAsync(new RouteSpec(RouteKind.PrivateUi, "noe.proxy.noe.example.com", "/"), CancellationToken.None));

        Assert.Equal(HttpStatusCode.Conflict, ex.StatusCode);
        Assert.Equal(NoeErrorCode.Conflict, ex.ErrorCode);
        Assert.Equal("req_01947c9e8b2a7d10", ex.RequestId);
        Assert.Contains("already assigned", ex.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task UpAndDown_SerializeFromFirstStatusThroughConfirmedJoinAndDisconnect()
    {
        var (provider, _, cli) = CreateSut(CreateOptions(), (_, _) => new HttpResponseMessage(HttpStatusCode.OK));
        using var lifetime = provider;
        var status = new TaskCompletionSource<NetBirdCliResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var down = new TaskCompletionSource<NetBirdCliResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        List<string> calls = [];
        cli.OnRunAsync = args =>
        {
            calls.Add(args[0]);
            return args[0] switch
            {
                "status" when calls.Count == 1 => status.Task,
                "status" => Task.FromResult(new NetBirdCliResult(0,
                    """{"netbirdIp":"100.64.0.42/16","peerId":"peer-a","management":{"connected":true}}""", "")),
                "up" => Task.FromResult(new NetBirdCliResult(0, "", "")),
                "down" => down.Task,
                _ => throw new InvalidOperationException()
            };
        };

        var first = provider.UpAsync(new MeshUpOptions(new PeerId("peer-a")), CancellationToken.None);
        var second = provider.UpAsync(new MeshUpOptions(new PeerId("peer-b")), CancellationToken.None);
        using var cancelDown = new CancellationTokenSource();
        var queuedDown = provider.DownAsync(cancelDown.Token);
        Assert.Equal(["status"], calls);
        Assert.False(second.IsCompleted);
        Assert.False(queuedDown.IsCompleted);
        // Cancel this waiter before releasing the first join so the test does not assume FIFO scheduling.
        cancelDown.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => queuedDown);
        status.SetResult(new NetBirdCliResult(0, "{}", ""));
        Assert.False((await first).AlreadyJoined);
        await Assert.ThrowsAsync<InvalidOperationException>(() => second);

        var disconnect = provider.DownAsync(CancellationToken.None);
        using var cancel = new CancellationTokenSource();
        var waiting = provider.UpAsync(new MeshUpOptions(new PeerId("peer-a")), cancel.Token);
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiting);
        provider.Dispose();
        down.SetResult(new NetBirdCliResult(0, "", ""));
        await disconnect;
        Assert.Equal(["status", "up", "status", "down"], calls);
        await Assert.ThrowsAsync<ObjectDisposedException>(() => provider.DownAsync(CancellationToken.None));
    }

    [Fact]
    public async Task UpAndDown_UsesNetstackModeSocks5AndEnforcesSingleSandboxIdentity()
    {
        var options = CreateOptions();
        var (provider, _, cli) = CreateSut(options, (_, _) => new HttpResponseMessage(HttpStatusCode.OK));
        string? connectedPeer = null;

        cli.OnRun = (args, env) =>
        {
            if (args[0] == "status")
            {
                return connectedPeer is not null
                    ? ConnectedStatus(connectedPeer)
                    : new NetBirdCliResult(0, """{"management":{"connected":false},"signal":{"connected":false}}""", "");
            }

            if (args[0] == "up")
            {
                connectedPeer = args[args.ToList().IndexOf("--hostname") + 1];
                Assert.Equal("true", env!["NB_USE_NETSTACK_MODE"]);
                Assert.Equal("127.0.0.1", env["NB_SOCKS5_LISTENER_ADDRESS"]);
                Assert.Equal("1080", env["NB_SOCKS5_LISTENER_PORT"]);
                return new NetBirdCliResult(0, "Connected", "");
            }

            if (args[0] == "down")
            {
                connectedPeer = null;
                return new NetBirdCliResult(0, "Disconnected", "");
            }

            return new NetBirdCliResult(1, "", "unexpected command");
        };

        var peerA = new PeerId("peer-a");
        var peerB = new PeerId("peer-b");

        var joined = await provider.UpAsync(new MeshUpOptions(peerA), CancellationToken.None);
        Assert.False(joined.AlreadyJoined);
        Assert.Equal("100.64.0.42", joined.Identity.MeshAddress);

        var reJoined = await provider.UpAsync(new MeshUpOptions(peerA), CancellationToken.None);
        Assert.True(reJoined.AlreadyJoined);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            provider.UpAsync(new MeshUpOptions(peerB), CancellationToken.None));

        await provider.DownAsync(CancellationToken.None);
        var rejoinedAfterDown = await provider.UpAsync(new MeshUpOptions(peerB), CancellationToken.None);
        Assert.False(rejoinedAfterDown.AlreadyJoined);

        Assert.Throws<ArgumentException>(() =>
            NetBirdSocketsProxyHelper.BuildUpArguments(options.Client, hostname: "-bad-host"));
        Assert.Throws<ArgumentException>(() =>
            NetBirdSocketsProxyHelper.GetSocks5ProxyUri(new NetBirdClientOptions { Socks5ListenerAddress = "0.0.0.0" }));
        Assert.Equal(new Uri("socks5://127.0.0.1:1080"), NetBirdSocketsProxyHelper.GetSocks5ProxyUri(options.Client));
    }

    [Fact]
    public async Task PrimaryHandler_DisablesAutoRedirectAndRefuses3xx()
    {
        using var primary = NetBirdApiClient.CreatePrimaryHandler();
        Assert.False(primary.AllowAutoRedirect);
        Assert.False(primary.UseCookies);

        using var socksHandler = NetBirdSocketsProxyHelper.CreateSocketsHttpHandler(new NetBirdClientOptions());
        Assert.False(socksHandler.AllowAutoRedirect);
        Assert.False(socksHandler.UseCookies);
        Assert.True(socksHandler.UseProxy);
        Assert.NotNull(socksHandler.Proxy);

        var (provider, _, _) = CreateSut(CreateOptions(), (_, _) =>
        {
            var redirect = new HttpResponseMessage(HttpStatusCode.Found);
            redirect.Headers.Location = new Uri("https://evil.example/steal");
            return redirect;
        });

        var ex = await Assert.ThrowsAsync<NetBirdApiException>(() => provider.ListPeersAsync(CancellationToken.None));
        Assert.Equal(HttpStatusCode.Found, ex.StatusCode);
        Assert.Equal(NoeErrorCode.PolicyDenied, ex.ErrorCode);
    }

    [Theory]
    [InlineData(HttpStatusCode.OK, 4, false)]
    [InlineData(HttpStatusCode.OK, 4, true)]
    [InlineData(HttpStatusCode.ServiceUnavailable, 1, false)]
    [InlineData(HttpStatusCode.ServiceUnavailable, 1, true)]
    public async Task ApiClient_BoundsResponseBeforeParsing(HttpStatusCode status, int limitMiB, bool knownLength)
    {
        var content = new OversizedContent(knownLength);
        var (provider, _, _) = CreateSut(CreateOptions(), (_, _) => new HttpResponseMessage(status) { Content = content });
        using var lifetime = provider;
        var error = await Assert.ThrowsAsync<InvalidDataException>(() => provider.ListPeersAsync(CancellationToken.None));
        Assert.Contains("byte limit", error.Message);
        Assert.Equal(knownLength ? 0 : limitMiB * 1024 * 1024, content.BytesWritten);
    }

    private sealed class OversizedContent(bool knownLength) : HttpContent
    {
        private const int Size = 5 * 1024 * 1024;
        public int BytesWritten { get; private set; }

        protected override bool TryComputeLength(out long length)
        {
            length = Size;
            return knownLength;
        }

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            var chunk = new byte[64 * 1024];
            while (BytesWritten < Size)
            {
                await stream.WriteAsync(chunk);
                BytesWritten += chunk.Length;
            }
        }
    }

    [Fact]
    public async Task TailscaleStub_ReportsTruthfulCapabilitiesAndFailsExplicitly()
    {
        IMeshProvider tailscale = new TailscaleMeshProvider();
        Assert.Equal("tailscale", tailscale.Name);
        Assert.Equal(MeshCapabilities.None, tailscale.Capabilities);

        var report = await tailscale.ValidateDeploymentAsync(CancellationToken.None);
        Assert.False(report.IsReady);
        Assert.Equal(MeshCapabilities.None, report.Capabilities);
        Assert.False(report.CertificateReady);

        var ex1 = await Assert.ThrowsAsync<NotSupportedException>(() => tailscale.GetStatusAsync(CancellationToken.None));
        Assert.Contains("CapabilityNotSupported", ex1.Message, StringComparison.Ordinal);
        Assert.Contains("netbird", ex1.Message, StringComparison.OrdinalIgnoreCase);

        await Assert.ThrowsAsync<NotSupportedException>(() =>
            tailscale.CreateEnrollmentAsync(new EnrollmentRequest(new SandboxId("ab12cd34ef"), 1, TimeSpan.FromMinutes(10)), CancellationToken.None));
        await Assert.ThrowsAsync<NotSupportedException>(() =>
            tailscale.UpAsync(new MeshUpOptions(new PeerId("p1")), CancellationToken.None));
        await Assert.ThrowsAsync<NotSupportedException>(() =>
            tailscale.DownAsync(CancellationToken.None));
        await Assert.ThrowsAsync<NotSupportedException>(() =>
            tailscale.ListPeersAsync(CancellationToken.None));
        await Assert.ThrowsAsync<NotSupportedException>(() =>
            tailscale.ResolvePeerByAddressAsync(IPAddress.Loopback, CancellationToken.None));
        await Assert.ThrowsAsync<NotSupportedException>(() =>
            tailscale.DeletePeerAsync("dev-1", CancellationToken.None));
        await Assert.ThrowsAsync<NotSupportedException>(() =>
            tailscale.EnsureRouteAsync(new RouteSpec(RouteKind.PrivateUi, "noe.example.com", "/"), CancellationToken.None));
    }

    [Fact]
    public void ServiceCollectionExtensions_RegistersNetBirdAndTailscaleProviders()
    {
        var services = new ServiceCollection();
        services.AddNoeVpn(opts =>
        {
            opts.DeploymentMode = MeshDeploymentMode.Direct;
            opts.ManagementUrl = new Uri("https://api.netbird.io");
        });

        using var sp = services.BuildServiceProvider();
        var defaultProvider = sp.GetRequiredService<IMeshProvider>();
        var netbird = sp.GetRequiredKeyedService<IMeshProvider>("netbird");
        var tailscale = sp.GetRequiredKeyedService<IMeshProvider>("tailscale");

        Assert.Equal("netbird", defaultProvider.Name);
        Assert.Same(defaultProvider, netbird);
        Assert.Equal("tailscale", tailscale.Name);
        Assert.IsType<NetBirdMeshProvider>(netbird);
        Assert.IsType<TailscaleMeshProvider>(tailscale);
    }

    private sealed record FixtureExchange(
        string FileName,
        HttpStatusCode StatusCode,
        string? Body,
        IReadOnlyDictionary<string, string> Headers);

    private sealed record RecordedRequest(
        HttpMethod Method,
        string Path,
        string Query,
        string? Authorization,
        string? Body);

    private sealed class RecordingHandler(Func<HttpRequestMessage, string?, HttpResponseMessage> responder)
        : HttpMessageHandler
    {
        public List<RecordedRequest> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            string? body = request.Content is not null
                ? await request.Content.ReadAsStringAsync(cancellationToken)
                : null;
            Requests.Add(new RecordedRequest(
                request.Method,
                request.RequestUri?.AbsolutePath ?? string.Empty,
                request.RequestUri?.Query ?? string.Empty,
                request.Headers.Authorization?.ToString(),
                body));
            return responder(request, body);
        }
    }

    private sealed class FakeCliRunner : INetBirdCliRunner
    {
        public CancellationToken LastToken { get; private set; }
        public Func<IReadOnlyList<string>, Task<NetBirdCliResult>>? OnRunAsync { get; set; }
        public Func<IReadOnlyList<string>, IReadOnlyDictionary<string, string?>?, NetBirdCliResult>? OnRun { get; set; }

        public Task<NetBirdCliResult> RunAsync(
            IReadOnlyList<string> arguments,
            IReadOnlyDictionary<string, string?>? environment = null,
            TimeSpan? timeout = null,
            CancellationToken ct = default)
        {
            LastToken = ct;
            if (OnRunAsync is not null)
                return OnRunAsync(arguments);
            if (OnRun is null)
                return Task.FromResult(new NetBirdCliResult(1, "", "unconfigured fake"));
            return Task.FromResult(OnRun(arguments, environment));
        }
    }
}
