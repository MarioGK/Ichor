using System.Net;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Vpn;

/// <summary>
/// Pluggable v1 stub for Tailscale behind <see cref="IMeshProvider"/>.
/// Reports truthful empty capabilities and fails explicitly instead of faking success.
/// </summary>
public sealed class TailscaleMeshProvider : IMeshProvider
{
    public const string ProviderName = "tailscale";

    public static readonly NoeError UnsupportedError = new(
        NoeErrorCode.CapabilityNotSupported,
        "Tailscale mesh provider is a pluggable stub in v1 and is not yet implemented. " +
        "Configure [mesh].provider = \"netbird\" to use the supported NetBird mesh provider.");

    private readonly MeshDeploymentMode _mode;

    public TailscaleMeshProvider(MeshDeploymentMode mode = MeshDeploymentMode.Direct) => _mode = mode;

    public string Name => ProviderName;

    public MeshCapabilities Capabilities => MeshCapabilities.None;

    public Task<CapabilityReport> ValidateDeploymentAsync(CancellationToken ct) =>
        Task.FromResult(new CapabilityReport(_mode, MeshCapabilities.None, CertificateReady: false));

    public Task<MeshStatus> GetStatusAsync(CancellationToken ct) =>
        throw CreateNotSupportedException();

    public Task<MeshEnrollment> CreateEnrollmentAsync(EnrollmentRequest request, CancellationToken ct) =>
        throw CreateNotSupportedException();

    public Task<MeshJoinResult> UpAsync(MeshUpOptions options, CancellationToken ct) =>
        throw CreateNotSupportedException();

    public Task DownAsync(CancellationToken ct) =>
        throw CreateNotSupportedException();

    public Task<IReadOnlyList<MeshPeer>> ListPeersAsync(CancellationToken ct) =>
        throw CreateNotSupportedException();

    public Task<MeshPeerIdentity?> ResolvePeerByAddressAsync(IPAddress meshAddress, CancellationToken ct) =>
        throw CreateNotSupportedException();

    public Task DeletePeerAsync(string externalPeerId, CancellationToken ct) =>
        throw CreateNotSupportedException();

    public Task<RouteResult> EnsureRouteAsync(RouteSpec route, CancellationToken ct) =>
        throw CreateNotSupportedException();

    private static NotSupportedException CreateNotSupportedException() =>
        new($"{UnsupportedError.Code}: {UnsupportedError.Message}");
}
