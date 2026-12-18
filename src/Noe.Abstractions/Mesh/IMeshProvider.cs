using System.Net;
using Noe.Contracts.Mesh;

namespace Noe.Abstractions.Mesh;

public interface IMeshProvider
{
    string Name { get; }
    MeshCapabilities Capabilities { get; }
    Task<MeshStatus> GetStatusAsync(CancellationToken ct);
    Task<CapabilityReport> ValidateDeploymentAsync(CancellationToken ct);
    Task<MeshEnrollment> CreateEnrollmentAsync(EnrollmentRequest request, CancellationToken ct);
    Task<MeshJoinResult> UpAsync(MeshUpOptions options, CancellationToken ct);
    Task DownAsync(CancellationToken ct);
    Task<IReadOnlyList<MeshPeer>> ListPeersAsync(CancellationToken ct);
    Task<MeshPeerIdentity?> ResolvePeerByAddressAsync(IPAddress meshAddress, CancellationToken ct);
    Task DeletePeerAsync(string externalPeerId, CancellationToken ct);
    Task<RouteResult> EnsureRouteAsync(RouteSpec route, CancellationToken ct);
}
