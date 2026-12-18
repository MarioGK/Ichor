using System.Net;
using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Mesh;

[Flags]
public enum MeshCapabilities
{
    None = 0,
    PrivateProxy = 1,
    PublicRoute = 2,
    UserspaceNetstack = 4,
    KernelTun = 8,
    PeerDelete = 16,
    BoundedSetupKeys = 32
}

public enum MeshDeploymentMode { CloudByop, SelfHosted, Direct }

public sealed record MeshStatus(MeshDeploymentMode Mode, bool Connected, MeshPeerIdentity? LocalPeer);

public sealed record CapabilityReport(MeshDeploymentMode Mode, MeshCapabilities Capabilities, bool CertificateReady)
{
    [JsonIgnore]
    public bool IsReady => CertificateReady && Mode switch
    {
        MeshDeploymentMode.SelfHosted => Capabilities.HasFlag(MeshCapabilities.PrivateProxy),
        MeshDeploymentMode.CloudByop or MeshDeploymentMode.Direct => true,
        _ => false
    };
}

public sealed record EnrollmentRequest(
    SandboxId SandboxId, long SandboxGeneration, TimeSpan ExpiresIn, int UsageLimit = 1, bool Ephemeral = false)
{
    public SandboxId SandboxId { get; } = SandboxId != default
        ? SandboxId : throw new ArgumentException("Enrollment requires a sandbox.", nameof(SandboxId));

    public long SandboxGeneration { get; } = SandboxGeneration > 0
        ? SandboxGeneration : throw new ArgumentOutOfRangeException(nameof(SandboxGeneration));

    public TimeSpan ExpiresIn { get; } = ExpiresIn > TimeSpan.Zero && ExpiresIn <= TimeSpan.FromHours(1)
        ? ExpiresIn : throw new ArgumentOutOfRangeException(nameof(ExpiresIn));

    public int UsageLimit { get; } = UsageLimit == 1
        ? UsageLimit : throw new ArgumentOutOfRangeException(nameof(UsageLimit));

    public bool Ephemeral { get; } = !Ephemeral
        ? false : throw new ArgumentException("Sandbox identities must survive restarts.", nameof(Ephemeral));
}

// Keep setup key material out of serialized metadata and record diagnostics.
public sealed record MeshEnrollment(EnrollmentRequest Request, SecretId SetupKeyRef, DateTimeOffset IssuedAt)
{
    [JsonIgnore]
    public DateTimeOffset ExpiresAt => IssuedAt + Request.ExpiresIn;
}

public sealed record MeshUpOptions(PeerId PeerId, MeshEnrollment? Enrollment = null);

public sealed record MeshJoinResult(MeshPeerIdentity Identity, bool AlreadyJoined);

public sealed record MeshPeer(MeshPeerIdentity Identity, NodeRole Role, PeerTrustLevel Trust, bool Online);

public sealed record MeshPeerIdentity(PeerIncarnation Peer, string ExternalPeerId, string MeshAddress, Sha256Digest KeyFingerprint)
{
    public string MeshAddress { get; } = IPAddress.TryParse(MeshAddress, out var address)
        ? address.ToString() : throw new ArgumentException("Expected a mesh IP address.", nameof(MeshAddress));
}

public enum RouteKind { PrivateUi, PublicWebhook }

/// <summary>The route kind selects the corresponding listener. The public listener exposes only the hooks prefix.</summary>
public sealed record RouteSpec(RouteKind Kind, string Host, string PathPrefix)
{
    public string Host { get; } = Uri.CheckHostName(Host) == UriHostNameType.Dns
        ? Host : throw new ArgumentException("Expected a DNS hostname.", nameof(Host));

    public RouteKind Kind { get; } = Kind;

    public string PathPrefix { get; } = (Kind, PathPrefix) switch
    {
        (RouteKind.PrivateUi, "/") or (RouteKind.PublicWebhook, "/hooks/") => PathPrefix,
        _ => throw new ArgumentException("Path does not match the listener.", nameof(PathPrefix))
    };
}

public sealed record RouteResult(RouteSpec Route, bool Changed);
