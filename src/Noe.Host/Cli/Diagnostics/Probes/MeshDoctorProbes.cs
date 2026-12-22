using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Host.Config;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Check 4: Validates NetBird mesh deployment mode (<c>CloudByop</c>/<c>SelfHosted</c>/<c>Direct</c>), <c>Private</c> capability, and optional CLI binary.</summary>
public sealed class NetBirdMeshDoctorProbe : INoeDoctorProbe
{
    private readonly IDoctorEnvironmentProbe _environmentProbe;
    private readonly INetBirdDiagnosticsProbe? _netBirdProbe;
    private readonly IMeshProvider? _meshProvider;

    public NetBirdMeshDoctorProbe(
        IDoctorEnvironmentProbe? environmentProbe = null,
        INetBirdDiagnosticsProbe? netBirdProbe = null,
        IMeshProvider? meshProvider = null)
    {
        _environmentProbe = environmentProbe ?? new DefaultDoctorEnvironmentProbe();
        _netBirdProbe = netBirdProbe;
        _meshProvider = meshProvider;
    }

    public string Id => DoctorCheckIds.NetBirdMesh;
    public string Category => "mesh";
    public string Title => "NetBird Mesh & Private Capability";
    public int Order => 4;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var mesh = context.Config.Mesh;
        var mode = mesh.Deployment switch
        {
            NoeMeshDeployment.SelfHosted => MeshDeploymentMode.SelfHosted,
            NoeMeshDeployment.Direct => MeshDeploymentMode.Direct,
            _ => MeshDeploymentMode.CloudByop,
        };

        var requiresPrivateProxy = mode is MeshDeploymentMode.CloudByop or MeshDeploymentMode.SelfHosted;
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["provider"] = NoeTomlNames.MeshProvider.Name(mesh.Provider),
            ["deployment"] = mode.ToString(),
            ["managementUrl"] = DoctorSecretRedactor.RedactText(mesh.ManagementUrl),
            ["sandboxTransport"] = NoeTomlNames.SandboxTransport.Name(mesh.SandboxTransport),
            ["requiresPrivateCapability"] = requiresPrivateProxy.ToString(),
        };

        if (!string.IsNullOrWhiteSpace(mesh.AdminTokenSecret))
        {
            if (!NoeConfigValidator.IsSecretReference(mesh.AdminTokenSecret))
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Fail,
                    "mesh.admin_token_secret must be a vault reference name, never a literal API token.",
                    "Move the NetBird admin token into the Noe vault and reference it by secret name in noe.toml.",
                    0,
                    details);
            }

            details["admin_token_secret_ref"] = mesh.AdminTokenSecret;
        }

        if (_netBirdProbe is not null)
        {
            var snapshot = await _netBirdProbe.ProbeAsync(mesh, ct).ConfigureAwait(false);
            if (snapshot is not null)
            {
                details["deployment"] = snapshot.Mode.ToString();
                details["privateCapability"] = snapshot.HasPrivateCapability.ToString();
                details["connected"] = snapshot.Connected.ToString();
                details["binaryAvailable"] = snapshot.BinaryAvailable.ToString();
                details["capabilities"] = snapshot.Capabilities.ToString();

                var snapshotRequiresPrivate = snapshot.Mode is MeshDeploymentMode.CloudByop or MeshDeploymentMode.SelfHosted;
                if (snapshotRequiresPrivate && (!snapshot.HasPrivateCapability || !snapshot.Capabilities.HasFlag(MeshCapabilities.PrivateProxy)))
                {
                    return new DoctorCheckResult(
                        Id,
                        Category,
                        Title,
                        DoctorCheckStatus.Fail,
                        snapshot.DiagnosticMessage
                            ?? $"NetBird deployment '{snapshot.Mode}' lacks required Private proxy capability (private=true).",
                        "Deploy an account BYOP or self-hosted reverse-proxy cluster with private=true, or switch mesh.deployment to 'direct'.",
                        0,
                        details);
                }

                if (!snapshot.BinaryAvailable)
                {
                    return new DoctorCheckResult(
                        Id,
                        Category,
                        Title,
                        DoctorCheckStatus.Warn,
                        $"NetBird mode '{snapshot.Mode}' has valid capabilities, but the 'netbird' binary was not found on PATH.",
                        "Install the unmodified netbird CLI so peers can join the mesh.",
                        0,
                        details);
                }

                if (!snapshot.Connected)
                {
                    return new DoctorCheckResult(
                        Id,
                        Category,
                        Title,
                        DoctorCheckStatus.Warn,
                        snapshot.DiagnosticMessage ?? $"NetBird mode '{snapshot.Mode}' is configured, but local peer is currently disconnected.",
                        "Run 'netbird status' and connect the peer to the management plane.",
                        0,
                        details);
                }

                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Pass,
                    $"NetBird mesh ready (mode={snapshot.Mode}, privateCapability={snapshot.HasPrivateCapability}, connected=true).",
                    null,
                    0,
                    details);
            }
        }

        var binaryName = mesh.Provider == NoeMeshProvider.Tailscale ? "tailscale" : "netbird";
        var binaryAvailable = await _environmentProbe.IsExecutableAvailableAsync(binaryName, ct).ConfigureAwait(false);
        details["binaryName"] = binaryName;
        details["binaryAvailable"] = binaryAvailable.ToString();

        if (_meshProvider is not null)
        {
            var caps = _meshProvider.Capabilities;
            var hasPrivate = caps.HasFlag(MeshCapabilities.PrivateProxy);
            details["meshProviderName"] = _meshProvider.Name;
            details["capabilities"] = caps.ToString();
            details["privateCapability"] = hasPrivate.ToString();

            if (requiresPrivateProxy && !hasPrivate)
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Fail,
                    $"Mesh provider '{_meshProvider.Name}' in mode '{mode}' does not expose PrivateProxy capability.",
                    "Ensure a Private-capable NetBird reverse-proxy cluster is configured, or switch mesh.deployment to 'direct'.",
                    0,
                    details);
            }
        }
        else
        {
            details["privateCapability"] = requiresPrivateProxy ? "configured" : "not-required";
        }

        if (!binaryAvailable)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Mesh configured ({details["provider"]}/{mode}), but '{binaryName}' binary was not found on PATH.",
                $"Install '{binaryName}' on PATH or run on a mesh-enrolled host.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"Mesh configuration verified (provider={details["provider"]}, mode={mode}, binary={binaryName} present).",
            null,
            0,
            details);
    }
}
