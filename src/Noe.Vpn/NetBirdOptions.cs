using System.Net;
using System.Text.Json.Serialization;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Vpn;

public sealed class NetBirdOptions
{
    public const string DefaultManagementUrl = "https://api.netbird.io";

    public Uri ManagementUrl { get; set; } = new(DefaultManagementUrl);
    public MeshDeploymentMode DeploymentMode { get; set; } = MeshDeploymentMode.CloudByop;

    /// <summary>
    /// Dynamic admin token provider (for example, vault-backed lookup so token rotation applies
    /// without recreating HTTP clients). The returned token must never be logged.
    /// </summary>
    public Func<CancellationToken, ValueTask<string?>>? AdminTokenProvider { get; set; }

    public IReadOnlyList<string> AutoGroups { get; set; } = [];
    public IReadOnlyList<string> PrivateAccessGroups { get; set; } = [];

    public string? TargetPeerId { get; set; }
    public string? PrivateTargetHost { get; set; }
    public int PrivateTargetPort { get; set; } = 8443;
    public string PrivateTargetProtocol { get; set; } = "https";

    public string? PublicTargetHost { get; set; }
    public int PublicTargetPort { get; set; } = 8444;
    public string PublicTargetProtocol { get; set; } = "http";

    public string? PrivateHostname { get; set; }
    public string? PublicHostname { get; set; }

    /// <summary>
    /// Explicit certificate readiness flag used when no <see cref="CertificateCheck"/> delegate is provided.
    /// </summary>
    public bool CertificateReady { get; set; } = true;

    public Func<CancellationToken, ValueTask<bool>>? CertificateCheck { get; set; }

    public NodeRole DefaultPeerRole { get; set; } = NodeRole.Worker;
    public PeerTrustLevel DefaultPeerTrust { get; set; } = PeerTrustLevel.Worker;

    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Root for persistent NetBird state. When unset, keep state beside the CLI configuration.</summary>
    public string? DataDirectory { get; set; }

    internal DirectoryInfo StateDirectory => string.IsNullOrWhiteSpace(DataDirectory)
        ? new FileInfo(Client.ResolvedConfigFilePath).Directory
            ?? throw new InvalidOperationException("NetBird requires a CLI configuration file or a data directory.")
        : NetBirdStateFiles.DirectoryPath(DataDirectory);

    /// <summary>
    /// Optional secret sink invoked once when NetBird returns a newly created setup key's plaintext value.
    /// </summary>
    public Func<SecretId, string, CancellationToken, ValueTask>? SetupKeySecretSink { get; set; }

    /// <summary>Resolve an enrollment's opaque secret reference for a fresh CLI join.</summary>
    public Func<SecretId, CancellationToken, ValueTask<string?>>? SetupKeySecretResolver { get; set; }

    public NetBirdClientOptions Client { get; set; } = new();

    public TimeProvider TimeProvider { get; set; } = TimeProvider.System;
}

public sealed class NetBirdClientOptions
{
    public const string DefaultExecutablePath = "netbird";
    public const string DefaultSocks5Address = "127.0.0.1";
    public const int DefaultSocks5Port = 1080;
    public const string DefaultStateDir = "/home/node/.noe/netbird";

    public string ExecutablePath { get; set; } = DefaultExecutablePath;

    /// <summary>
    /// Locked F03 decision for gVisor (<c>default</c>) sandboxes: run <c>netbird</c> in
    /// userspace netstack mode (<c>NB_USE_NETSTACK_MODE=true</c>) with a loopback SOCKS5 proxy.
    /// </summary>
    public bool UseNetstackMode { get; set; } = true;

    public string Socks5ListenerAddress { get; set; } = DefaultSocks5Address;
    public int Socks5ListenerPort { get; set; } = DefaultSocks5Port;
    public string StateDir { get; set; } = DefaultStateDir;
    public string? ConfigFilePath { get; set; }
    public Uri? ManagementUrl { get; set; }
    public TimeSpan CommandTimeout { get; set; } = TimeSpan.FromSeconds(30);
    public int MaxOutputBytes { get; set; } = 1024 * 1024;

    public string ResolvedConfigFilePath =>
        string.IsNullOrWhiteSpace(ConfigFilePath)
            ? Path.Combine(StateDir, "config.json")
            : ConfigFilePath;
}

public sealed class NetBirdApiException : HttpRequestException
{
    public NetBirdApiException(
        HttpStatusCode statusCode,
        NoeErrorCode errorCode,
        string message,
        string? requestId = null,
        string? responseBody = null,
        Exception? innerException = null)
        : base(FormatMessage(statusCode, message, requestId), innerException, statusCode)
    {
        ErrorCode = errorCode;
        RequestId = requestId;
        ResponseBody = responseBody;
    }

    public NoeErrorCode ErrorCode { get; }
    public string? RequestId { get; }
    public string? ResponseBody { get; }

    private static string FormatMessage(HttpStatusCode statusCode, string message, string? requestId) =>
        string.IsNullOrWhiteSpace(requestId)
            ? $"NetBird API error ({(int)statusCode}): {message}"
            : $"NetBird API error ({(int)statusCode}, request_id={requestId}): {message}";
}

public sealed record NetBirdDeploymentValidation(
    CapabilityReport Report,
    string? PrivateClusterAddress,
    string? PrivateDomain,
    string? DiagnosticMessage);

public sealed record NetBirdIssuedEnrollment(
    MeshEnrollment Enrollment,
    string SetupKeyId,
    [property: JsonIgnore] string PlaintextKey,
    DateTimeOffset ActiveRevokeDeadline,
    IReadOnlyList<string> AutoGroups)
{
    // Never include plaintext setup key material in diagnostics or logs.
    public override string ToString() =>
        $"NetBirdIssuedEnrollment {{ SetupKeyId = {SetupKeyId}, SandboxId = {Enrollment.Request.SandboxId}, " +
        $"Generation = {Enrollment.Request.SandboxGeneration}, ActiveRevokeDeadline = {ActiveRevokeDeadline:O} }}";
}

public sealed record NetBirdSetupKeyRevocationResult(
    string SetupKeyId,
    bool Revoked,
    string State);
