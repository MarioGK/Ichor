using System.Collections.Immutable;
using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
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
    private readonly INetBirdIdentityBindingStore _bindings;
    private readonly INetBirdSetupKeyStore _issuedKeys;
    private readonly INoeQueue? _queue;
    private readonly SemaphoreSlim _lifecycle = new(1, 1);
    private readonly Lock _disposeGate = new();
    private int _lifecycleUsers;
    private bool _disposed;
    private PeerId? _activeJoinedPeerId;

    public NetBirdMeshProvider(
        NetBirdApiClient apiClient,
        INetBirdCliRunner cliRunner,
        NetBirdOptions options,
        ILogger<NetBirdMeshProvider>? logger = null,
        INetBirdIdentityBindingStore? identityBindingStore = null,
        INetBirdSetupKeyStore? setupKeyStore = null,
        INoeQueue? queue = null)
    {
        _apiClient = apiClient ?? throw new ArgumentNullException(nameof(apiClient));
        _cliRunner = cliRunner ?? throw new ArgumentNullException(nameof(cliRunner));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _logger = logger ?? NullLogger<NetBirdMeshProvider>.Instance;
        _bindings = identityBindingStore ?? new NetBirdIdentityBindingStore(options.StateDirectory);
        _issuedKeys = setupKeyStore ?? new NetBirdSetupKeyStore(options.StateDirectory);
        _queue = queue;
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

    public Task<MeshStatus> GetStatusAsync(CancellationToken ct) => ReadStatusAsync(forJoin: false, ct);

    private async Task<MeshStatus> ReadStatusAsync(bool forJoin, CancellationToken ct)
    {
        var result = await _cliRunner.RunAsync(["status", "--json", "--config", _options.Client.ResolvedConfigFilePath], ct: ct);
        if (!result.Succeeded || result.StdoutTruncated || string.IsNullOrWhiteSpace(result.Stdout))
            return UnknownStatus();

        NetBirdCliStatus? status;
        try
        {
            status = JsonSerializer.Deserialize(result.Stdout, NetBirdJsonContext.Default.NetBirdCliStatus);
        }
        catch (JsonException)
        {
            return UnknownStatus();
        }

        if (status is null)
            return UnknownStatus();

        bool connected = status.Management?.Connected == true && status.Signal?.Connected != false;
        MeshPeerIdentity? localPeer = TryMapCliIdentity(status);
        // Neither a recycled IP nor a hostname can prove a NetBird peer ID.
        if (forJoin && status.Management?.Connected == true)
        {
            if (localPeer is null || string.IsNullOrWhiteSpace(status.PeerId) || !connected)
                return UnknownStatus();
            NetBirdArgGuard.ValidateExternalId(status.PeerId, nameof(status.PeerId));
        }
        return new MeshStatus(_options.DeploymentMode, connected && localPeer is not null, localPeer);

        MeshStatus UnknownStatus() => forJoin
            ? throw new InvalidOperationException("Cannot establish the current NetBird peer identity.")
            : new MeshStatus(_options.DeploymentMode, Connected: false, LocalPeer: null);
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
        if (_queue is null)
            throw new InvalidOperationException("NetBird enrollment requires an INoeQueue for durable setup key revocation.");

        var autoGroups = _options.AutoGroups.ToImmutableArray();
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

        var metadata = new NetBirdSetupKeyMetadata(created.Id, autoGroups, revokeDeadline, Revoked: false);
        try
        {
            _issuedKeys.Save(metadata);
            await NetBirdSetupKeyRevocationWorker.ScheduleAsync(_queue, metadata, ct);
            if (_options.SetupKeySecretSink is not null)
                await _options.SetupKeySecretSink(setupKeyRef, created.Key, ct);
        }
        catch
        {
            // Do not leave an issued key active for the 24h API minimum if provisioning fails.
            try
            {
                // The store itself may have failed. Use the known metadata without reading it back.
                var cleanup = await RevokeTrackedKeyAsync(created.Id, autoGroups, metadata, CancellationToken.None);
                if (!cleanup.Revoked)
                    _logger.LogError("NetBird did not confirm revocation of setup key {KeyId}.", created.Id);
            }
            catch (Exception)
            {
                _logger.LogError("Could not revoke NetBird setup key {KeyId} after provisioning failed.", created.Id);
            }
            throw;
        }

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
        var metadata = _issuedKeys.Get(keyId);
        if (metadata is { Revoked: true })
            return new NetBirdSetupKeyRevocationResult(keyId, true, "revoked");
        var groups = autoGroups ?? (metadata is null ? _options.AutoGroups : metadata.OriginalGroups);
        return await RevokeTrackedKeyAsync(keyId, groups, metadata, ct);
    }

    private async Task<NetBirdSetupKeyRevocationResult> RevokeTrackedKeyAsync(
        string keyId, IReadOnlyList<string> groups, NetBirdSetupKeyMetadata? metadata, CancellationToken ct)
    {
        string state;
        try
        {
            var response = await _apiClient.RevokeSetupKeyAsync(keyId, groups, ct);
            if (response.Id != keyId)
                throw new InvalidDataException("NetBird returned a different setup key than requested.");
            if (!response.Revoked && !string.Equals(response.State, "expired", StringComparison.OrdinalIgnoreCase))
                return new NetBirdSetupKeyRevocationResult(keyId, false, response.State);
            state = response.State;
        }
        catch (NetBirdApiException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            // The exact key no longer exists, so there is nothing left to revoke.
            state = "not_found";
        }
        if (metadata is not null)
            _issuedKeys.Save(metadata with { Revoked = true });
        return new NetBirdSetupKeyRevocationResult(keyId, true, state);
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

            var current = await ReadStatusAsync(forJoin: true, ct);
            if (current.Connected && current.LocalPeer is not null)
            {
                if (_bindings.Get(options.PeerId) != current.LocalPeer.ExternalPeerId)
                    throw new InvalidOperationException("Connected NetBird identity has no matching Noe peer binding.");
                _activeJoinedPeerId = options.PeerId;
                return new MeshJoinResult(current.LocalPeer, AlreadyJoined: true);
            }

            bool cliConnected = false;
            try
            {
                var result = await RunUpAsync(options, () => cliConnected = true, ct);
                if (!result.Succeeded)
                {
                    // A failing CLI may echo enrollment material to stderr.
                    string detail = options.Enrollment is null ? $": {result.Stderr.Trim()}" : string.Empty;
                    throw new InvalidOperationException($"netbird up failed with exit code {result.ExitCode}{detail}");
                }

                var after = await ReadStatusAsync(forJoin: true, ct);
                if (!after.Connected || after.LocalPeer is null)
                    throw new InvalidOperationException("netbird up succeeded but status did not report an active peer identity.");

                _bindings.Bind(options.PeerId, after.LocalPeer.ExternalPeerId);
                _activeJoinedPeerId = options.PeerId;
                return new MeshJoinResult(after.LocalPeer, AlreadyJoined: false);
            }
            catch
            {
                if (cliConnected)
                {
                    // We still hold the lifecycle gate. Never disconnect a peer that was already connected.
                    using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                    try
                    {
                        await DisconnectAsync(cleanup.Token);
                    }
                    catch (Exception)
                    {
                        _logger.LogError("Could not disconnect NetBird after rejecting a newly joined peer.");
                    }
                }
                throw;
            }
        }
        finally
        {
            ExitLifecycle(acquired: true);
        }
    }

    private async Task<NetBirdCliResult> RunUpAsync(MeshUpOptions options, Action onConnected, CancellationToken ct)
    {
        var env = NetBirdSocketsProxyHelper.BuildNetstackEnvironment(_options.Client);
        async Task<NetBirdCliResult> Run(string? keyFile)
        {
            var result = await _cliRunner.RunAsync(
                NetBirdSocketsProxyHelper.BuildUpArguments(_options.Client, keyFile, options.PeerId.Value), env, ct: ct);
            if (result.Succeeded)
                onConnected();
            return result;
        }

        if (options.Enrollment is not { } enrollment)
            return await Run(null);

        var resolve = _options.SetupKeySecretResolver
            ?? throw new InvalidOperationException("NetBird enrollment requires a setup key secret resolver.");
        if (enrollment.ExpiresAt <= _options.TimeProvider.GetUtcNow())
            throw new InvalidOperationException("NetBird enrollment has expired.");
        string? key = await resolve(enrollment.SetupKeyRef, ct);
        if (string.IsNullOrWhiteSpace(key) || enrollment.ExpiresAt <= _options.TimeProvider.GetUtcNow())
            throw new InvalidOperationException("No valid NetBird setup key is available for this enrollment.");
        return await NetBirdSetupKeyFile.RunAsync(key, Run, ct);
    }

    public async Task DownAsync(CancellationToken ct)
    {
        await EnterLifecycleAsync(ct);
        try
        {
            await DisconnectAsync(ct);
        }
        finally
        {
            ExitLifecycle(acquired: true);
        }
    }

    private async Task DisconnectAsync(CancellationToken ct)
    {
        var result = await _cliRunner.RunAsync(["down", "--config", _options.Client.ResolvedConfigFilePath], ct: ct);
        if (!result.Succeeded)
            throw new InvalidOperationException($"netbird down failed with exit code {result.ExitCode}: {result.Stderr.Trim()}");
        _activeJoinedPeerId = null;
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
        return peers.Select(MapPeer).ToArray();
    }

    /// <summary>Only a 404 for this exact external ID confirms absence. A list is never proof of deletion.</summary>
    public async Task<MeshPeer?> GetPeerByExternalIdAsync(string externalPeerId, CancellationToken ct)
    {
        var peer = await _apiClient.GetPeerByExternalIdAsync(externalPeerId, ct);
        return peer is null ? null : MapPeer(peer);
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

        string normalizedHost = NetBirdRouteValidator.NormalizeHost(createRequest.Domain);
        var existingServices = await _apiClient.ListReverseProxyServicesAsync(ct);
        var existing = existingServices.SingleOrDefault(s =>
            string.Equals(NetBirdRouteValidator.NormalizeHost(s.Domain), normalizedHost, StringComparison.Ordinal));
        if (existing is not null)
        {
            if (!NetBirdRouteValidator.MatchesExistingService(createRequest, existing))
                throw new InvalidOperationException(
                    $"Hostname '{route.Host}' is already bound to a conflicting NetBird service '{existing.Name}'.");
            return new RouteResult(route, Changed: false);
        }

        await _apiClient.CreateReverseProxyServiceAsync(createRequest, ct);
        return new RouteResult(route, Changed: true);
    }

    private MeshPeer MapPeer(NetBirdPeer peer)
    {
        var identity = MapPeerIdentity(peer, IPAddress.Parse(peer.Ip));
        bool isSandbox = peer.Name.StartsWith("noe-sbx-", StringComparison.OrdinalIgnoreCase)
            || (peer.Groups?.Any(g => g.Name.Contains("sandbox", StringComparison.OrdinalIgnoreCase)) ?? false);
        var role = isSandbox ? NodeRole.Sandbox : _options.DefaultPeerRole;
        var trust = isSandbox ? PeerTrustLevel.Sandbox : _options.DefaultPeerTrust;
        return new MeshPeer(identity, role, trust, peer.Connected);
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
}
