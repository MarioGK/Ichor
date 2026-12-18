using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Vpn;

/// <summary>
/// NetBird implementation of <see cref="IMeshProvider"/> backed by the unmodified NetBird Management
/// REST API and the unmodified <c>netbird</c> client CLI (BSD-3-Clause).
/// </summary>
public sealed class NetBirdMeshProvider : IMeshProvider, IDisposable
{
    private const string SetupKeyRefPrefix = "netbird-setup-key:";
    private const string AccountClusterType = "account";
    private const string SharedClusterType = "shared";

    private readonly NetBirdApiClient _apiClient;
    private readonly INetBirdCliRunner _cliRunner;
    private readonly NetBirdOptions _options;
    private readonly ILogger<NetBirdMeshProvider> _logger;
    private readonly ConcurrentDictionary<string, IssuedKeyMetadata> _issuedKeys = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _lifecycle = new(1, 1);
    private readonly Lock _disposeGate = new();
    private int _lifecycleUsers;
    private bool _disposed;
    private PeerId? _activeJoinedPeerId;

    public NetBirdMeshProvider(
        NetBirdApiClient apiClient,
        INetBirdCliRunner cliRunner,
        NetBirdOptions options,
        ILogger<NetBirdMeshProvider>? logger = null)
    {
        _apiClient = apiClient ?? throw new ArgumentNullException(nameof(apiClient));
        _cliRunner = cliRunner ?? throw new ArgumentNullException(nameof(cliRunner));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _logger = logger ?? NullLogger<NetBirdMeshProvider>.Instance;
    }

    public string Name => "netbird";

    public MeshCapabilities Capabilities => _options.DeploymentMode switch
    {
        MeshDeploymentMode.CloudByop or MeshDeploymentMode.SelfHosted =>
            MeshCapabilities.PrivateProxy
            | MeshCapabilities.PublicRoute
            | MeshCapabilities.UserspaceNetstack
            | MeshCapabilities.KernelTun
            | MeshCapabilities.PeerDelete
            | MeshCapabilities.BoundedSetupKeys,
        MeshDeploymentMode.Direct =>
            MeshCapabilities.UserspaceNetstack
            | MeshCapabilities.KernelTun
            | MeshCapabilities.PeerDelete
            | MeshCapabilities.BoundedSetupKeys,
        _ => MeshCapabilities.None
    };

    private MeshCapabilities BaseNonProxyCapabilities =>
        MeshCapabilities.UserspaceNetstack
        | MeshCapabilities.KernelTun
        | MeshCapabilities.PeerDelete
        | MeshCapabilities.BoundedSetupKeys;

    public async Task<MeshStatus> GetStatusAsync(CancellationToken ct)
    {
        var result = await _cliRunner.RunAsync(["status", "--json"], ct: ct);
        if (!result.Succeeded || string.IsNullOrWhiteSpace(result.Stdout))
            return new MeshStatus(_options.DeploymentMode, Connected: false, LocalPeer: null);

        NetBirdCliStatus? status;
        try
        {
            status = JsonSerializer.Deserialize(result.Stdout, NetBirdJsonContext.Default.NetBirdCliStatus);
        }
        catch (JsonException)
        {
            return new MeshStatus(_options.DeploymentMode, Connected: false, LocalPeer: null);
        }

        if (status is null)
            return new MeshStatus(_options.DeploymentMode, Connected: false, LocalPeer: null);

        bool connected = status.Management?.Connected == true && status.Signal?.Connected != false;
        MeshPeerIdentity? localPeer = TryMapCliIdentity(status);
        return new MeshStatus(_options.DeploymentMode, connected && localPeer is not null, localPeer);
    }

    public async Task<CapabilityReport> ValidateDeploymentAsync(CancellationToken ct)
    {
        var detailed = await ValidateDeploymentDetailedAsync(ct);
        return detailed.Report;
    }

    public async Task<NetBirdDeploymentValidation> ValidateDeploymentDetailedAsync(CancellationToken ct)
    {
        bool certReady = _options.CertificateCheck is not null
            ? await _options.CertificateCheck(ct)
            : _options.CertificateReady;

        if (_options.DeploymentMode == MeshDeploymentMode.Direct)
        {
            return new NetBirdDeploymentValidation(
                new CapabilityReport(MeshDeploymentMode.Direct, BaseNonProxyCapabilities, certReady),
                PrivateClusterAddress: null,
                PrivateDomain: null,
                DiagnosticMessage: certReady ? null : "Direct private HTTPS certificate is not ready.");
        }

        var clusters = await _apiClient.GetReverseProxyClustersAsync(ct);
        var domains = await _apiClient.GetReverseProxyDomainsAsync(ct);

        bool requireAccountCluster = _options.DeploymentMode == MeshDeploymentMode.CloudByop;
        var privateCluster = clusters.FirstOrDefault(c =>
            c.Online
            && c.Private
            && (!requireAccountCluster || string.Equals(c.Type, AccountClusterType, StringComparison.OrdinalIgnoreCase)));

        if (privateCluster is null)
        {
            bool onlyShared = clusters.Count > 0 && clusters.All(c =>
                string.Equals(c.Type, SharedClusterType, StringComparison.OrdinalIgnoreCase) && !c.Private);

            string reason = requireAccountCluster && onlyShared
                ? "NetBird Cloud only exposes shared reverse-proxy clusters (private=false). " +
                  "Shared clusters cannot serve NetBird-Only Access for the private UI. " +
                  "Deploy an account BYOP proxy (type='account', private=true) or switch to MeshDeploymentMode.Direct."
                : "No online NetBird reverse-proxy cluster with private=true capability was found for deployment mode " +
                  $"{_options.DeploymentMode}.";

            _logger.LogWarning("NetBird deployment validation failed: {Reason}", reason);
            return new NetBirdDeploymentValidation(
                new CapabilityReport(_options.DeploymentMode, BaseNonProxyCapabilities | MeshCapabilities.PublicRoute, CertificateReady: false),
                PrivateClusterAddress: null,
                PrivateDomain: null,
                DiagnosticMessage: reason);
        }

        var privateDomain = domains.FirstOrDefault(d =>
            d.Validated
            && d.SupportsPrivate
            && (string.Equals(d.TargetCluster, privateCluster.Address, StringComparison.OrdinalIgnoreCase)
                || string.Equals(d.TargetCluster, privateCluster.Id, StringComparison.OrdinalIgnoreCase)));

        if (privateDomain is null)
        {
            string reason =
                $"Private proxy cluster '{privateCluster.Address}' is online, but no validated reverse-proxy domain " +
                "with supports_private=true targets it.";

            _logger.LogWarning("NetBird deployment validation failed: {Reason}", reason);
            return new NetBirdDeploymentValidation(
                new CapabilityReport(_options.DeploymentMode, BaseNonProxyCapabilities | MeshCapabilities.PublicRoute, CertificateReady: false),
                PrivateClusterAddress: privateCluster.Address,
                PrivateDomain: null,
                DiagnosticMessage: reason);
        }

        var capabilities = BaseNonProxyCapabilities | MeshCapabilities.PublicRoute | MeshCapabilities.PrivateProxy;
        return new NetBirdDeploymentValidation(
            new CapabilityReport(_options.DeploymentMode, capabilities, certReady),
            PrivateClusterAddress: privateCluster.Address,
            PrivateDomain: privateDomain.Domain,
            DiagnosticMessage: certReady ? null : "Reverse-proxy certificate is not ready.");
    }

    public async Task<MeshEnrollment> CreateEnrollmentAsync(EnrollmentRequest request, CancellationToken ct)
    {
        var issued = await CreateEnrollmentDetailedAsync(request, ct);
        return issued.Enrollment;
    }

    public async Task<NetBirdIssuedEnrollment> CreateEnrollmentDetailedAsync(
        EnrollmentRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);

        var autoGroups = _options.AutoGroups.ToArray();
        var issuedAt = _options.TimeProvider.GetUtcNow();
        // NetBird OpenAPI enforces expires_in minimum of 86400s (24h).
        // Noe enforces its <= 1h enrollment window by actively revoking via PUT /api/setup-keys/{id}.
        int apiExpiresInSeconds = NetBirdApiClient.MinSetupKeyExpiresInSeconds;
        var apiRequest = new NetBirdCreateSetupKeyRequest(
            Name: $"noe-sbx-{request.SandboxId.Value}-gen{request.SandboxGeneration}",
            Type: NetBirdApiClient.OneOffSetupKeyType,
            ExpiresIn: apiExpiresInSeconds,
            AutoGroups: autoGroups,
            UsageLimit: 1,
            Ephemeral: false,
            AllowExtraDnsLabels: false);

        var created = await _apiClient.CreateSetupKeyAsync(apiRequest, ct);
        NetBirdArgGuard.ValidateExternalId(created.Id, nameof(created.Id));

        var setupKeyRef = new SecretId($"{SetupKeyRefPrefix}{created.Id}");
        var enrollment = new MeshEnrollment(request, setupKeyRef, issuedAt);
        var revokeDeadline = issuedAt + request.ExpiresIn;

        _issuedKeys[created.Id] = new IssuedKeyMetadata(autoGroups, revokeDeadline);

        if (_options.SetupKeySecretSink is not null)
            await _options.SetupKeySecretSink(setupKeyRef, created.Key, ct);

        return new NetBirdIssuedEnrollment(enrollment, created.Id, created.Key, revokeDeadline, autoGroups);
    }

    public Task<NetBirdSetupKeyRevocationResult> RevokeEnrollmentAsync(
        MeshEnrollment enrollment,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(enrollment);
        string rawRef = enrollment.SetupKeyRef.Value;
        string keyId = rawRef.StartsWith(SetupKeyRefPrefix, StringComparison.Ordinal)
            ? rawRef[SetupKeyRefPrefix.Length..]
            : rawRef;
        return RevokeEnrollmentAsync(keyId, autoGroups: null, ct);
    }

    public async Task<NetBirdSetupKeyRevocationResult> RevokeEnrollmentAsync(
        string keyId,
        IReadOnlyList<string>? autoGroups = null,
        CancellationToken ct = default)
    {
        NetBirdArgGuard.ValidateExternalId(keyId, nameof(keyId));
        var groups = autoGroups
            ?? (_issuedKeys.TryGetValue(keyId, out var meta) ? meta.AutoGroups : _options.AutoGroups);

        var revoked = await _apiClient.RevokeSetupKeyAsync(keyId, groups, ct);
        _issuedKeys.TryRemove(keyId, out _);
        return new NetBirdSetupKeyRevocationResult(revoked.Id, revoked.Revoked, revoked.State);
    }

    public async Task<MeshJoinResult> UpAsync(MeshUpOptions options, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (options.PeerId == default)
            throw new ArgumentException("PeerId is required.", nameof(options));

        await EnterLifecycleAsync(ct);
        try
        {
            if (_activeJoinedPeerId is { } active && active != options.PeerId)
            {
                throw new InvalidOperationException(
                    $"Single identity invariant violated: NetBird peer '{active}' is already active; refusing to start '{options.PeerId}'.");
            }

            var current = await GetStatusAsync(ct);
            if (current.Connected && current.LocalPeer is not null)
            {
                _activeJoinedPeerId = options.PeerId;
                return new MeshJoinResult(current.LocalPeer, AlreadyJoined: true);
            }

            var env = NetBirdSocketsProxyHelper.BuildNetstackEnvironment(_options.Client);
            var args = NetBirdSocketsProxyHelper.BuildUpArguments(_options.Client, hostname: options.PeerId.Value);
            var result = await _cliRunner.RunAsync(args, env, ct: ct);
            if (!result.Succeeded)
            {
                throw new InvalidOperationException(
                    $"netbird up failed with exit code {result.ExitCode}: {result.Stderr.Trim()}");
            }

            var after = await GetStatusAsync(ct);
            if (!after.Connected || after.LocalPeer is null)
                throw new InvalidOperationException("netbird up succeeded but status did not report an active peer identity.");

            _activeJoinedPeerId = options.PeerId;
            return new MeshJoinResult(after.LocalPeer, AlreadyJoined: false);
        }
        finally
        {
            ExitLifecycle(acquired: true);
        }
    }

    public async Task DownAsync(CancellationToken ct)
    {
        await EnterLifecycleAsync(ct);
        try
        {
            var result = await _cliRunner.RunAsync(["down"], ct: ct);
            if (!result.Succeeded)
            {
                throw new InvalidOperationException(
                    $"netbird down failed with exit code {result.ExitCode}: {result.Stderr.Trim()}");
            }

            _activeJoinedPeerId = null;
        }
        finally
        {
            ExitLifecycle(acquired: true);
        }
    }

    private async Task EnterLifecycleAsync(CancellationToken ct)
    {
        // Count pending waiters too. SemaphoreSlim.Dispose cannot race WaitAsync or Release.
        lock (_disposeGate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            _lifecycleUsers++;
        }

        try
        {
            await _lifecycle.WaitAsync(ct);
        }
        catch
        {
            ExitLifecycle(acquired: false);
            throw;
        }
    }

    private void ExitLifecycle(bool acquired)
    {
        if (acquired)
            _lifecycle.Release();

        lock (_disposeGate)
        {
            if (--_lifecycleUsers == 0 && _disposed)
                _lifecycle.Dispose();
        }
    }

    public void Dispose()
    {
        lock (_disposeGate)
        {
            if (_disposed)
                return;
            _disposed = true;
            if (_lifecycleUsers == 0)
                _lifecycle.Dispose();
        }
    }

    public async Task<IReadOnlyList<MeshPeer>> ListPeersAsync(CancellationToken ct)
    {
        var peers = await _apiClient.ListPeersAsync(ct: ct);
        var mapped = new List<MeshPeer>(peers.Count);
        foreach (var peer in peers)
        {
            if (TryMapPeer(peer, out var meshPeer))
                mapped.Add(meshPeer);
        }

        return mapped;
    }

    public async Task<MeshPeerIdentity?> ResolvePeerByAddressAsync(IPAddress meshAddress, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(meshAddress);
        var peers = await _apiClient.ListPeersAsync(ip: meshAddress.ToString(), ct: ct);
        foreach (var peer in peers)
        {
            if (IPAddress.TryParse(peer.Ip, out var ipv4) && ipv4.Equals(meshAddress))
                return MapPeerIdentity(peer, ipv4);
            if (!string.IsNullOrWhiteSpace(peer.Ipv6)
                && IPAddress.TryParse(peer.Ipv6, out var ipv6)
                && ipv6.Equals(meshAddress))
                return MapPeerIdentity(peer, ipv6);
        }

        return null;
    }

    public Task DeletePeerAsync(string externalPeerId, CancellationToken ct) =>
        _apiClient.DeletePeerAsync(externalPeerId, ct);

    public async Task<RouteResult> EnsureRouteAsync(RouteSpec route, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(route);
        if (_options.DeploymentMode == MeshDeploymentMode.Direct)
        {
            throw new NotSupportedException(
                "Reverse proxy routes are not managed by NetBird in Direct deployment mode.");
        }

        NetBirdRouteValidator.ValidateRoute(route, _options);

        var domains = await _apiClient.GetReverseProxyDomainsAsync(ct);
        NetBirdRouteValidator.ValidateDomainSupportsRoute(route, domains);

        int targetPort = route.Kind == RouteKind.PrivateUi
            ? _options.PrivateTargetPort
            : _options.PublicTargetPort;
        string targetHost = (route.Kind == RouteKind.PrivateUi
            ? _options.PrivateTargetHost
            : _options.PublicTargetHost)
            ?? throw new InvalidOperationException(
                $"Target host for {route.Kind} route must be configured in NetBirdOptions.");
        string targetPeerId = _options.TargetPeerId
            ?? throw new InvalidOperationException("TargetPeerId must be configured in NetBirdOptions.");
        NetBirdArgGuard.ValidateExternalId(targetPeerId, nameof(_options.TargetPeerId));

        string normalizedHost = NetBirdRouteValidator.NormalizeHost(route.Host);
        var existingServices = await _apiClient.ListReverseProxyServicesAsync(ct);
        var existing = existingServices.FirstOrDefault(s =>
            string.Equals(NetBirdRouteValidator.NormalizeHost(s.Domain), normalizedHost, StringComparison.Ordinal));
        if (existing is not null)
        {
            bool activeAndMatching = NetBirdRouteValidator.MatchesExistingService(route, existing, targetPort);
            if (activeAndMatching)
                return new RouteResult(route, Changed: false);
        }

        bool isPrivate = route.Kind == RouteKind.PrivateUi;
        if (isPrivate && _options.PrivateAccessGroups.Count == 0)
        {
            throw new InvalidOperationException(
                "Private UI route requires at least one access group in NetBirdOptions.PrivateAccessGroups.");
        }

        var createRequest = new NetBirdCreateProxyServiceRequest(
            Name: isPrivate ? "noe-private-ui" : "noe-public-hooks",
            Domain: route.Host,
            Mode: "http",
            Enabled: true,
            PassHostHeader: true,
            RewriteRedirects: false,
            Private: isPrivate,
            AccessGroups: isPrivate ? _options.PrivateAccessGroups : null,
            Targets:
            [
                new NetBirdProxyServiceTarget(
                    TargetId: targetPeerId,
                    TargetType: "peer",
                    Path: route.PathPrefix,
                    AccessAction: isPrivate ? "inherit" : "bypass",
                    Protocol: isPrivate ? _options.PrivateTargetProtocol : _options.PublicTargetProtocol,
                    Host: targetHost,
                    Port: targetPort,
                    Enabled: true)
            ]);

        await _apiClient.CreateReverseProxyServiceAsync(createRequest, ct);
        return new RouteResult(route, Changed: true);
    }

    private bool TryMapPeer(NetBirdPeer peer, out MeshPeer meshPeer)
    {
        if (!IPAddress.TryParse(peer.Ip, out var ip))
        {
            meshPeer = null!;
            return false;
        }

        var identity = MapPeerIdentity(peer, ip);
        bool isSandbox = peer.Name.StartsWith("noe-sbx-", StringComparison.OrdinalIgnoreCase)
            || (peer.Groups?.Any(g => g.Name.Contains("sandbox", StringComparison.OrdinalIgnoreCase)) ?? false);
        var role = isSandbox ? NodeRole.Sandbox : _options.DefaultPeerRole;
        var trust = isSandbox ? PeerTrustLevel.Sandbox : _options.DefaultPeerTrust;
        meshPeer = new MeshPeer(identity, role, trust, peer.Connected);
        return true;
    }

    private static MeshPeerIdentity MapPeerIdentity(NetBirdPeer peer, IPAddress address)
    {
        var fingerprint = Sha256Digest.Compute($"netbird-peer|{peer.Id}|{peer.CreatedAt ?? string.Empty}");
        var incarnationDigest = Sha256Digest.Compute($"netbird-incarnation|{peer.Id}|{peer.CreatedAt ?? string.Empty}");
        var incarnation = new PeerIncarnationId(incarnationDigest.Value[..16]);
        return new MeshPeerIdentity(
            new PeerIncarnation(new PeerId(peer.Id), incarnation),
            peer.Id,
            address.ToString(),
            fingerprint);
    }

    private MeshPeerIdentity? TryMapCliIdentity(NetBirdCliStatus status)
    {
        if (string.IsNullOrWhiteSpace(status.NetBirdIp))
            return null;

        string rawIp = status.NetBirdIp.Split('/', 2)[0];
        if (!IPAddress.TryParse(rawIp, out var ip))
            return null;

        string peerIdText = !string.IsNullOrWhiteSpace(status.PeerId)
            ? status.PeerId
            : !string.IsNullOrWhiteSpace(status.Fqdn)
                ? status.Fqdn
                : ip.ToString();
        string keySource = !string.IsNullOrWhiteSpace(status.PublicKey)
            ? status.PublicKey
            : $"netbird-cli|{peerIdText}|{ip}";

        var fingerprint = Sha256Digest.Compute(keySource);
        var incarnation = new PeerIncarnationId(fingerprint.Value[..16]);
        return new MeshPeerIdentity(
            new PeerIncarnation(new PeerId(peerIdText), incarnation),
            peerIdText,
            ip.ToString(),
            fingerprint);
    }

    private sealed record IssuedKeyMetadata(IReadOnlyList<string> AutoGroups, DateTimeOffset RevokeDeadline);
}
