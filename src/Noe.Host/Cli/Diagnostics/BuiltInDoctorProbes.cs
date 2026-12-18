using System.Globalization;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Contracts.Sandboxes;
using Noe.Data.Backup;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Sandboxes.StaticHost;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Factory for the 12 built-in <c>noe doctor</c> probes (§19–§22, §25).</summary>
public static class BuiltInDoctorProbes
{
    public static IReadOnlyList<INoeDoctorProbe> CreateAll(
        BackupService? backupService = null,
        IDoctorEnvironmentProbe? environmentProbe = null,
        INoeServerCertificateProvider? certificateProvider = null,
        INetBirdDiagnosticsProbe? netBirdProbe = null,
        IMeshProvider? meshProvider = null,
        IAgent37DiagnosticsProbe? agent37Probe = null,
        IEnumerable<ISandboxProvider>? sandboxProviders = null,
        IGitHubProtectionProbe? gitHubProtectionProbe = null,
        IOrphanInventoryProbe? orphanInventoryProbe = null,
        IGoldenImageProbe? goldenImageProbe = null,
        IHarnessParityProbe? harnessParityProbe = null,
        IProviderCapabilityRegistry? providerCapabilityRegistry = null,
        IBackupDrillHistoryProbe? drillHistoryProbe = null,
        NoeDiagnosticsOptions? options = null)
    {
        var opts = options ?? new NoeDiagnosticsOptions();
        var env = environmentProbe ?? new DefaultDoctorEnvironmentProbe();
        var backups = backupService ?? new BackupService();
        var drillHistory = drillHistoryProbe ?? new FileBackupDrillHistoryProbe();

        return
        [
            new ConfigSchemaDoctorProbe(),
            new SqliteIntegrityDoctorProbe(),
            new CertificatesTlsDoctorProbe(opts, certificateProvider),
            new NetBirdMeshDoctorProbe(env, netBirdProbe, meshProvider),
            new Agent37ConfigDoctorProbe(env, agent37Probe, sandboxProviders),
            new GitHubBranchProtectionDoctorProbe(gitHubProtectionProbe),
            new OrphanedSandboxesPeersDoctorProbe(orphanInventoryProbe),
            new GoldenImageStalenessDoctorProbe(opts, goldenImageProbe),
            new HarnessParityDoctorProbe(harnessParityProbe, providerCapabilityRegistry),
            new BackupRecencyDrillDoctorProbe(backups, drillHistory, opts),
            new QuarantineStateDoctorProbe(),
            new VaultPlaintextGuardDoctorProbe(),
        ];
    }
}

/// <summary>Check 1: Validates <c>noe.toml</c> loading and semantic invariants via <see cref="NoeConfigLoader"/> and <see cref="NoeConfigValidator"/>.</summary>
public sealed class ConfigSchemaDoctorProbe : INoeDoctorProbe
{
    public string Id => DoctorCheckIds.ConfigSchema;
    public string Category => "config";
    public string Title => "Configuration Schema & Invariants";
    public int Order => 1;

    public ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        IReadOnlyList<NoeConfigError> errors = context.ConfigLoadResult is not null
            ? context.ConfigLoadResult.Errors
            : NoeConfigValidator.Validate(context.Config, context.ConfigPath ?? NoePaths.ConfigFileName);

        var source = context.ConfigLoadResult?.SourcePath ?? context.ConfigPath ?? "defaults";
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["source"] = source,
            ["nodeName"] = context.Config.Node.Name,
            ["role"] = NoeTomlNames.NodeRole.Name(context.Config.Node.Role),
            ["authorityMode"] = NoeTomlNames.AuthorityMode.Name(context.Config.Authority.Mode),
            ["errorCount"] = errors.Count.ToString(CultureInfo.InvariantCulture),
        };

        if (errors.Count > 0)
        {
            for (var i = 0; i < Math.Min(errors.Count, 5); i++)
            {
                details[$"error[{i}]"] = errors[i].ToString();
            }

            return ValueTask.FromResult(new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Configuration validation failed with {errors.Count} error(s): {errors[0]}",
                "Fix the reported keys in noe.toml and re-run 'noe doctor'.",
                0,
                details));
        }

        return ValueTask.FromResult(new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"Configuration valid ({source}; role={details["role"]}, authority={details["authorityMode"]}).",
            null,
            0,
            details));
    }
}

/// <summary>Check 2: Runs read-only <c>PRAGMA quick_check</c> on <c>noe.db</c> and optional <c>noe-stream.db</c>.</summary>
public sealed class SqliteIntegrityDoctorProbe : INoeDoctorProbe
{
    private const int SqliteInterruptErrorCode = 9;

    public string Id => DoctorCheckIds.SqliteIntegrity;
    public string Category => "storage";
    public string Title => "SQLite Database Integrity";
    public int Order => 2;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var mainPath = context.Paths.MainDatabase;
        var streamPath = context.Paths.StreamDatabase;
        var mainExists = File.Exists(mainPath);
        var streamExists = File.Exists(streamPath);

        if (!mainExists && !streamExists)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Skip,
                $"No SQLite databases found under '{context.Paths.Root}'.",
                null,
                0,
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["mainDb"] = "absent",
                    ["streamDb"] = "absent",
                });
        }

        var details = new Dictionary<string, string>(StringComparer.Ordinal);
        var failures = new List<string>();

        if (mainExists)
        {
            var (ok, message) = await CheckDatabaseReadOnlyAsync(mainPath, ct).ConfigureAwait(false);
            details["mainDb"] = ok ? "ok" : message;
            if (!ok)
            {
                failures.Add($"noe.db: {message}");
            }
        }
        else
        {
            details["mainDb"] = "absent";
        }

        if (streamExists)
        {
            var (ok, message) = await CheckDatabaseReadOnlyAsync(streamPath, ct).ConfigureAwait(false);
            details["streamDb"] = ok ? "ok" : message;
            if (!ok)
            {
                failures.Add($"noe-stream.db: {message}");
            }
        }
        else
        {
            details["streamDb"] = "absent";
        }

        if (failures.Count > 0)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"SQLite integrity check failed: {string.Join("; ", failures)}",
                "Stop Noe and run 'noe restore --from <verified-backup> --target <empty-dir>' to recover cleanly.",
                0,
                details);
        }

        var checkedList = mainExists && streamExists
            ? "noe.db and noe-stream.db"
            : mainExists ? "noe.db" : "noe-stream.db";

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"Read-only PRAGMA quick_check passed for {checkedList}.",
            null,
            0,
            details);
    }

    private static async ValueTask<(bool Ok, string Message)> CheckDatabaseReadOnlyAsync(string path, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        try
        {
            var fullPath = Path.GetFullPath(path);
            var hasSidecar = File.Exists(fullPath + "-wal") || File.Exists(fullPath + "-shm");
            var dataSource = hasSidecar
                ? fullPath
                : $"{new Uri(fullPath).AbsoluteUri}?mode=ro&immutable=1";

            var cs = new SqliteConnectionStringBuilder
            {
                DataSource = dataSource,
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false,
                DefaultTimeout = 5,
            }.ToString();

            await using var conn = new SqliteConnection(cs);
            await conn.OpenAsync(ct).ConfigureAwait(false);

            using var interruptRegistration = ct.Register(static state =>
            {
                try
                {
                    var connection = (SqliteConnection)state!;
                    if (connection.Handle is { IsInvalid: false, IsClosed: false } handle)
                    {
                        SQLitePCL.raw.sqlite3_interrupt(handle);
                    }
                }
                catch
                {
                    // Best-effort interrupt during cancellation.
                }
            }, conn);

            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "PRAGMA quick_check;";

            var rows = new List<string>();
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                rows.Add(reader.GetString(0));
            }

            if (rows.Count == 1 && string.Equals(rows[0], "ok", StringComparison.OrdinalIgnoreCase))
            {
                return (true, "ok");
            }

            return (false, rows.Count == 0 ? "empty quick_check result" : string.Join("; ", rows));
        }
        catch (SqliteException ex) when (ex.SqliteErrorCode == SqliteInterruptErrorCode && ct.IsCancellationRequested)
        {
            throw new OperationCanceledException(ct);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex) when (ex is SqliteException or IOException or UnauthorizedAccessException)
        {
            return (false, ex.Message);
        }
    }
}

/// <summary>Check 3: Verifies TLS certificate availability and expiry (<c>Warn &lt;= 14d</c>, <c>Fail</c> expired or missing on public surface).</summary>
public sealed class CertificatesTlsDoctorProbe : INoeDoctorProbe
{
    private readonly NoeDiagnosticsOptions _options;
    private readonly INoeServerCertificateProvider? _certificateProvider;

    public CertificatesTlsDoctorProbe(
        NoeDiagnosticsOptions? options = null,
        INoeServerCertificateProvider? certificateProvider = null)
    {
        _options = options ?? new NoeDiagnosticsOptions();
        _certificateProvider = certificateProvider;
    }

    public string Id => DoctorCheckIds.CertificatesTls;
    public string Category => "security";
    public string Title => "TLS Certificates & Expiry";
    public int Order => 3;

    public ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var web = context.Config.Web;
        var hasPrivateHttps = NoeListenEndpoint.TryParse(web.PrivateListen, out var privateEp, out _) && privateEp!.IsHttps;
        var hasPublicHttps = !string.IsNullOrWhiteSpace(web.PublicListen)
            && NoeListenEndpoint.TryParse(web.PublicListen, out var publicEp, out _)
            && publicEp!.IsHttps;

        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["source"] = NoeTomlNames.CertificateSource.Name(web.Certificate.Source),
            ["privateHttps"] = hasPrivateHttps.ToString(),
            ["publicHttps"] = hasPublicHttps.ToString(),
            ["warnDays"] = _options.CertificateWarnDays.ToString(CultureInfo.InvariantCulture),
        };

        if (!hasPrivateHttps && !hasPublicHttps)
        {
            return ValueTask.FromResult(new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Skip,
                "No HTTPS listeners are enabled in web configuration.",
                null,
                0,
                details));
        }

        var now = context.TimeProvider.GetUtcNow();
        var warnWindow = TimeSpan.FromDays(Math.Max(1, _options.CertificateWarnDays));

        switch (web.Certificate.Source)
        {
            case NoeCertificateSource.File:
                return ValueTask.FromResult(CheckFileCertificate(web.Certificate, hasPublicHttps, now, warnWindow, details));

            case NoeCertificateSource.AcmeDns01:
                return ValueTask.FromResult(CheckAcmeCertificate(web, hasPublicHttps, now, warnWindow, details));

            default:
                if (hasPublicHttps)
                {
                    return ValueTask.FromResult(new DoctorCheckResult(
                        Id,
                        Category,
                        Title,
                        DoctorCheckStatus.Fail,
                        "Public HTTPS listener is enabled without an explicit certificate (web.certificate.source is kestrel-default).",
                        "Configure web.certificate.source = \"file\" or \"acme-dns01\" before exposing the public webhook surface.",
                        0,
                        details));
                }

                return ValueTask.FromResult(new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Warn,
                    "Private HTTPS listener uses kestrel-default certificate resolution.",
                    "Configure a managed certificate via file or acme-dns01 for production deployments.",
                    0,
                    details));
        }
    }

    private DoctorCheckResult CheckFileCertificate(
        NoeCertificateConfig certConfig,
        bool hasPublicHttps,
        DateTimeOffset now,
        TimeSpan warnWindow,
        Dictionary<string, string> details)
    {
        if (string.IsNullOrWhiteSpace(certConfig.Path))
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                "web.certificate.path is missing for certificate source 'file'.",
                "Set web.certificate.path to a valid PKCS#12 (.pfx/.p12) or PEM certificate file.",
                0,
                details);
        }

        details["certificatePath"] = certConfig.Path;
        if (!File.Exists(certConfig.Path))
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"TLS certificate file '{certConfig.Path}' does not exist{(hasPublicHttps ? " (required by public HTTPS surface)" : string.Empty)}.",
                "Provision the certificate file or update web.certificate.path in noe.toml.",
                0,
                details);
        }

        if (!string.IsNullOrWhiteSpace(certConfig.KeyPath) && !File.Exists(certConfig.KeyPath))
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"TLS private key file '{certConfig.KeyPath}' does not exist.",
                "Provision the matching PEM private key file or update web.certificate.key_path.",
                0,
                details);
        }

        try
        {
            using var cert = LoadCertificateForInspection(certConfig);
            return EvaluateCertificateLifetime(cert, now, warnWindow, details);
        }
        catch (Exception ex) when (ex is CryptographicException or IOException or UnauthorizedAccessException)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Failed to load TLS certificate '{certConfig.Path}': {ex.Message}",
                "Verify the certificate format and file permissions.",
                0,
                details);
        }
    }

    private DoctorCheckResult CheckAcmeCertificate(
        NoeWebConfig web,
        bool hasPublicHttps,
        DateTimeOffset now,
        TimeSpan warnWindow,
        Dictionary<string, string> details)
    {
        if (!string.IsNullOrWhiteSpace(web.Certificate.Provider))
        {
            details["acmeProvider"] = web.Certificate.Provider;
        }

        if (!string.IsNullOrWhiteSpace(web.Certificate.TokenSecret))
        {
            if (!NoeConfigValidator.IsSecretReference(web.Certificate.TokenSecret))
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Fail,
                    "web.certificate.token_secret must be a vault reference name, never a literal API token.",
                    "Move the ACME DNS-01 token into the Noe vault and reference it by secret name in noe.toml.",
                    0,
                    details);
            }

            details["token_secret_ref"] = web.Certificate.TokenSecret;
        }

        if (_certificateProvider is null)
        {
            if (hasPublicHttps)
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Fail,
                    "Public HTTPS surface uses acme-dns01, but no INoeServerCertificateProvider certificate is available.",
                    "Ensure the ACME DNS-01 certificate provider has issued and loaded a valid certificate for the public hostname.",
                    0,
                    details);
            }

            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                "ACME DNS-01 configured, but no runtime certificate provider is registered to inspect expiry.",
                "Run 'noe doctor' against the live host or configure an INoeServerCertificateProvider.",
                0,
                details);
        }

        var hostToInspect = hasPublicHttps ? web.PublicHostname ?? web.PrivateHostname : web.PrivateHostname;
        var cert = _certificateProvider.GetCertificate(hostToInspect);
        if (cert is null)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"No TLS certificate available from ACME provider for host '{hostToInspect ?? "(default)"}'.",
                "Trigger ACME DNS-01 certificate issuance and verify DNS credentials in the vault.",
                0,
                details);
        }

        return EvaluateCertificateLifetime(cert, now, warnWindow, details);
    }

    private DoctorCheckResult EvaluateCertificateLifetime(
        X509Certificate2 cert,
        DateTimeOffset now,
        TimeSpan warnWindow,
        Dictionary<string, string> details)
    {
        var notBefore = new DateTimeOffset(cert.NotBefore.ToUniversalTime(), TimeSpan.Zero);
        var notAfter = new DateTimeOffset(cert.NotAfter.ToUniversalTime(), TimeSpan.Zero);
        var remaining = notAfter - now;
        var remainingDays = (int)Math.Floor(remaining.TotalDays);

        details["subject"] = cert.Subject;
        details["thumbprint"] = cert.Thumbprint;
        details["notAfterUtc"] = notAfter.ToString("O", CultureInfo.InvariantCulture);
        details["daysRemaining"] = remainingDays.ToString(CultureInfo.InvariantCulture);

        if (now < notBefore)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"TLS certificate '{cert.Subject}' is not valid until {notBefore:yyyy-MM-dd HH:mm} UTC.",
                "Verify system clock synchronization and certificate validity window.",
                0,
                details);
        }

        if (remaining <= TimeSpan.Zero)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"TLS certificate '{cert.Subject}' expired on {notAfter:yyyy-MM-dd HH:mm} UTC.",
                "Renew and reload the TLS certificate immediately.",
                0,
                details);
        }

        if (remaining <= warnWindow)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"TLS certificate '{cert.Subject}' expires in {Math.Max(0, remainingDays)} day(s) (<= {_options.CertificateWarnDays}d threshold).",
                "Renew the TLS certificate before expiry.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"TLS certificate '{cert.Subject}' is valid ({remainingDays} day(s) remaining).",
            null,
            0,
            details);
    }

    private static X509Certificate2 LoadCertificateForInspection(NoeCertificateConfig certificate)
    {
        var path = certificate.Path!;
        var ext = Path.GetExtension(path);
        if (ext.Equals(".pfx", StringComparison.OrdinalIgnoreCase) ||
            ext.Equals(".p12", StringComparison.OrdinalIgnoreCase))
        {
            return X509CertificateLoader.LoadPkcs12FromFile(path, password: null);
        }

        if (!string.IsNullOrWhiteSpace(certificate.KeyPath))
        {
            return X509Certificate2.CreateFromPemFile(path, certificate.KeyPath);
        }

        return X509CertificateLoader.LoadCertificateFromFile(path);
    }
}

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

/// <summary>Check 5: Validates Agent 37 sandbox defaults (<c>40 GB</c> default, <c>vm &lt;= 100 GB</c>, <c>$0.08/GB-mo</c>); skips when using <see cref="StaticHostProvider"/> only or without credentials.</summary>
public sealed class Agent37ConfigDoctorProbe : INoeDoctorProbe
{
    public const string ApiKeyEnvironmentVariable = "AGENT37_API_KEY";

    private readonly IDoctorEnvironmentProbe _environmentProbe;
    private readonly IAgent37DiagnosticsProbe? _agent37Probe;
    private readonly IReadOnlyList<ISandboxProvider> _sandboxProviders;

    public Agent37ConfigDoctorProbe(
        IDoctorEnvironmentProbe? environmentProbe = null,
        IAgent37DiagnosticsProbe? agent37Probe = null,
        IEnumerable<ISandboxProvider>? sandboxProviders = null)
    {
        _environmentProbe = environmentProbe ?? new DefaultDoctorEnvironmentProbe();
        _agent37Probe = agent37Probe;
        _sandboxProviders = sandboxProviders?.ToArray() ?? [];
    }

    public string Id => DoctorCheckIds.Agent37Config;
    public string Category => "sandboxes";
    public string Title => "Agent 37 Sandbox Configuration";
    public int Order => 5;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var sandboxes = context.Config.Sandboxes;
        var a37 = sandboxes.Agent37;

        int defaultDiskGb = SandboxDefaults.DefaultDiskGb;
        decimal diskRate = SandboxDefaults.DiskUsdPerGbMonth;
        decimal snapshotRate = SandboxDefaults.SnapshotUsdPerGbMonth;

        bool staticHostOnly;
        bool hasCredentials;

        if (_agent37Probe is not null)
        {
            var snapshot = await _agent37Probe.ProbeAsync(context.Config, ct).ConfigureAwait(false);
            staticHostOnly = snapshot.UsesStaticHostProviderOnly;
            hasCredentials = snapshot.HasAgent37Credentials;
            defaultDiskGb = snapshot.DefaultDiskGb;
            diskRate = snapshot.DiskUsdPerGbMonth;
            snapshotRate = snapshot.SnapshotUsdPerGbMonth;
        }
        else
        {
            staticHostOnly = _sandboxProviders.Count > 0 && _sandboxProviders.All(static p => p is StaticHostProvider);
            hasCredentials = !string.IsNullOrWhiteSpace(_environmentProbe.GetEnvironmentVariable(ApiKeyEnvironmentVariable));
        }

        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["defaultDiskGb"] = defaultDiskGb.ToString(CultureInfo.InvariantCulture),
            ["vmMaxDiskGb"] = SandboxDefaults.VmMaxDiskGb.ToString(CultureInfo.InvariantCulture),
            ["diskRateUsdPerGbMonth"] = $"${diskRate.ToString("0.00", CultureInfo.InvariantCulture)}/GB-mo",
            ["snapshotRateUsdPerGbMonth"] = $"${snapshotRate.ToString("0.00", CultureInfo.InvariantCulture)}/GB-mo",
            ["poolCount"] = sandboxes.Pools.Count.ToString(CultureInfo.InvariantCulture),
            ["monthlyBudgetUsd"] = a37.MonthlyBudgetUsd.ToString("0.00", CultureInfo.InvariantCulture),
            ["staticHostOnly"] = staticHostOnly.ToString(),
            ["hasCredentials"] = hasCredentials.ToString(),
        };

        if (staticHostOnly || (!hasCredentials && sandboxes.Pools.Count == 0))
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Skip,
                staticHostOnly
                    ? "Agent 37 check skipped: node is running in StaticHostProvider-only mode."
                    : "Agent 37 check skipped: no Agent 37 pools or credentials configured.",
                null,
                0,
                details);
        }

        var failures = new List<string>();
        var warnings = new List<string>();

        if (!Uri.TryCreate(a37.ApiBase, UriKind.Absolute, out var uri) ||
            !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            failures.Add("sandboxes.agent37.api_base must be an absolute HTTPS URL");
        }

        if (NoeAgent37Config.ReservedGuestPorts.Contains(a37.GuestPort) || a37.GuestPort is < 1 or > 65535)
        {
            failures.Add($"sandboxes.agent37.guest_port ({a37.GuestPort}) is invalid or reserved by Agent 37");
        }

        if (a37.NativeAutoWake)
        {
            failures.Add("sandboxes.agent37.native_auto_wake must remain false");
        }

        if (a37.NativeAutoDelete)
        {
            failures.Add("sandboxes.agent37.native_auto_delete must remain false");
        }

        foreach (var pool in sandboxes.Pools)
        {
            if (pool.DiskGb > SandboxDefaults.VmMaxDiskGb)
            {
                failures.Add($"pool '{pool.Name}' ({pool.RuntimeType}) disk_gb={pool.DiskGb} exceeds maximum {SandboxDefaults.VmMaxDiskGb} GB");
            }
            else if (pool.DiskGb < SandboxDefaults.DefaultDiskGb)
            {
                warnings.Add($"pool '{pool.Name}' disk_gb={pool.DiskGb} is below the {SandboxDefaults.DefaultDiskGb} GB Noe default");
            }
        }

        if (defaultDiskGb != SandboxDefaults.DefaultDiskGb)
        {
            warnings.Add($"default disk size is {defaultDiskGb} GB instead of {SandboxDefaults.DefaultDiskGb} GB");
        }

        if (diskRate != SandboxDefaults.DiskUsdPerGbMonth || snapshotRate != SandboxDefaults.SnapshotUsdPerGbMonth)
        {
            warnings.Add($"pricing rate (${diskRate:0.00}/${snapshotRate:0.00}/GB-mo) differs from expected $0.08/GB-mo");
        }

        if (failures.Count > 0)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Agent 37 configuration invalid: {string.Join("; ", failures)}.",
                "Enforce disk_gb <= 100 GB, native_auto_wake = false, native_auto_delete = false, and non-reserved guest_port in noe.toml.",
                0,
                details);
        }

        if (warnings.Count > 0)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Agent 37 configuration warning: {string.Join("; ", warnings)}.",
                "Use at least 40 GB disk_gb per pool (<= 100 GB for vm) and verify $0.08/GB-mo budget estimates.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"Agent 37 configuration valid ({sandboxes.Pools.Count} pool(s), {defaultDiskGb} GB default, vm <= {SandboxDefaults.VmMaxDiskGb} GB, ${diskRate:0.00}/GB-mo).",
            null,
            0,
            details);
    }
}

/// <summary>Check 6: Verifies GitHub branch protection (strict up-to-date or Merge Queue, and Noe GitHub App NOT in bypass list).</summary>
public sealed class GitHubBranchProtectionDoctorProbe : INoeDoctorProbe
{
    private readonly IGitHubProtectionProbe? _probe;

    public GitHubBranchProtectionDoctorProbe(IGitHubProtectionProbe? probe = null)
    {
        _probe = probe;
    }

    public string Id => DoctorCheckIds.GitHubBranchProtection;
    public string Category => "github";
    public string Title => "GitHub Branch Protection & App Bypass Guard";
    public int Order => 6;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        if (_probe is null)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                "GitHub branch protection probe is not configured; cannot verify branch protection or App bypass posture.",
                "Configure an IGitHubProtectionProbe or connect GitHub App credentials to verify branch protection rules.",
                0);
        }

        var snapshots = await _probe.GetBranchProtectionsAsync(ct).ConfigureAwait(false);
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["repositoryCount"] = snapshots.Count.ToString(CultureInfo.InvariantCulture),
        };

        if (snapshots.Count == 0)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                "No repository branch protections were reported by the GitHub probe.",
                "Connect at least one repository and verify branch protection rules on its default branch.",
                0,
                details);
        }

        var bypassViolations = new List<string>();
        var unprotected = new List<string>();
        var missingStrictOrQueue = new List<string>();

        foreach (var snap in snapshots)
        {
            var label = $"{snap.Repository}@{snap.Branch}";
            if (snap.NoeAppInBypassList)
            {
                bypassViolations.Add(label);
            }

            if (!snap.IsProtected)
            {
                unprotected.Add(label);
            }
            else if (!snap.RequiresStrictUpToDate && !snap.UsesMergeQueue)
            {
                missingStrictOrQueue.Add(label);
            }
        }

        details["bypassViolationCount"] = bypassViolations.Count.ToString(CultureInfo.InvariantCulture);
        details["unprotectedCount"] = unprotected.Count.ToString(CultureInfo.InvariantCulture);
        details["missingStrictOrQueueCount"] = missingStrictOrQueue.Count.ToString(CultureInfo.InvariantCulture);

        if (bypassViolations.Count > 0)
        {
            details["bypassViolations"] = string.Join(", ", bypassViolations);
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Noe GitHub App is in the branch protection bypass list on: {string.Join(", ", bypassViolations)}.",
                "Remove the Noe GitHub App from branch protection / ruleset bypass actors immediately.",
                0,
                details);
        }

        if (unprotected.Count > 0)
        {
            details["unprotected"] = string.Join(", ", unprotected);
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Default branch is unprotected on: {string.Join(", ", unprotected)}.",
                "Enable branch protection or a GitHub ruleset with required status checks.",
                0,
                details);
        }

        if (missingStrictOrQueue.Count > 0)
        {
            details["missingStrictOrQueue"] = string.Join(", ", missingStrictOrQueue);
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Branch protection lacks strict up-to-date checks or Merge Queue on: {string.Join(", ", missingStrictOrQueue)}.",
                "Enable 'Require branches to be up to date before merging' or GitHub Merge Queue.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"All {snapshots.Count} repository branch(es) enforce strict up-to-date or Merge Queue and exclude the Noe App from bypass.",
            null,
            0,
            details);
    }
}

/// <summary>Check 7: Reports orphaned sandboxes and mesh peers via <see cref="IOrphanInventoryProbe"/> (<c>Warn</c> with counts/IDs; never auto-deletes).</summary>
public sealed class OrphanedSandboxesPeersDoctorProbe : INoeDoctorProbe
{
    private readonly IOrphanInventoryProbe? _probe;

    public OrphanedSandboxesPeersDoctorProbe(IOrphanInventoryProbe? probe = null)
    {
        _probe = probe;
    }

    public string Id => DoctorCheckIds.OrphanedSandboxesPeers;
    public string Category => "sandboxes";
    public string Title => "Orphaned Sandboxes & Mesh Peers";
    public int Order => 7;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        if (_probe is null)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Skip,
                "Orphan inventory probe is not configured (offline mode).",
                null,
                0);
        }

        var snapshot = await _probe.ScanOrphansAsync(ct).ConfigureAwait(false);
        var sandboxCount = snapshot.OrphanedSandboxIds.Count;
        var peerCount = snapshot.OrphanedMeshPeerIds.Count;

        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["orphanedSandboxCount"] = sandboxCount.ToString(CultureInfo.InvariantCulture),
            ["orphanedMeshPeerCount"] = peerCount.ToString(CultureInfo.InvariantCulture),
            ["autoDeleted"] = "false",
        };

        if (sandboxCount > 0)
        {
            details["orphanedSandboxIds"] = string.Join(", ", snapshot.OrphanedSandboxIds);
        }

        if (peerCount > 0)
        {
            details["orphanedMeshPeerIds"] = string.Join(", ", snapshot.OrphanedMeshPeerIds);
        }

        if (sandboxCount > 0 || peerCount > 0)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Detected {sandboxCount} orphaned sandbox(es) and {peerCount} orphaned mesh peer(s) (read-only; nothing was deleted).",
                "Verify evacuation receipts and revoke/delete orphaned resources explicitly after confirming no live worktree state remains.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            "0 orphaned sandboxes and 0 orphaned mesh peers detected.",
            null,
            0,
            details);
    }
}

/// <summary>Check 8: Checks <c>toolchain.lock.json</c> and/or golden image snapshot age (<c>Warn &gt; 30d</c>) and digest pinning.</summary>
public sealed class GoldenImageStalenessDoctorProbe : INoeDoctorProbe
{
    public const string DefaultLockFileName = "toolchain.lock.json";

    private readonly NoeDiagnosticsOptions _options;
    private readonly IGoldenImageProbe? _probe;

    public GoldenImageStalenessDoctorProbe(
        NoeDiagnosticsOptions? options = null,
        IGoldenImageProbe? probe = null)
    {
        _options = options ?? new NoeDiagnosticsOptions();
        _probe = probe;
    }

    public string Id => DoctorCheckIds.GoldenImageStaleness;
    public string Category => "images";
    public string Title => "Golden Image & Toolchain Lock Staleness";
    public int Order => 8;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var snapshots = new List<GoldenImageSnapshotStatus>();
        var lockPath = !string.IsNullOrWhiteSpace(_options.ToolchainLockPath)
            ? _options.ToolchainLockPath
            : Path.Combine(context.Paths.Root, DefaultLockFileName);

        if (_probe is not null)
        {
            var probed = await _probe.GetSnapshotsAsync(ct).ConfigureAwait(false);
            snapshots.AddRange(probed);
        }

        if (File.Exists(lockPath))
        {
            try
            {
                var bytes = await File.ReadAllBytesAsync(lockPath, ct).ConfigureAwait(false);
                var doc = JsonSerializer.Deserialize(bytes, DiagnosticsJsonContext.Default.ToolchainLockDocument);
                if (doc is not null)
                {
                    AddSnapshotsFromLockDocument(doc, snapshots);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Fail,
                    $"Failed to read '{lockPath}': {ex.Message}",
                    "Repair or regenerate toolchain.lock.json from the golden image builder.",
                    0,
                    new Dictionary<string, string>(StringComparer.Ordinal) { ["lockPath"] = lockPath });
            }
        }

        if (snapshots.Count == 0)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Skip,
                "No golden image snapshots or toolchain.lock.json found.",
                null,
                0,
                new Dictionary<string, string>(StringComparer.Ordinal) { ["lockPath"] = lockPath });
        }

        var now = context.TimeProvider.GetUtcNow();
        var maxAge = TimeSpan.FromDays(Math.Max(1, _options.GoldenImageMaxAgeDays));

        var credentialFailures = new List<string>();
        var stale = new List<string>();
        var unpinned = new List<string>();

        foreach (var snap in snapshots)
        {
            if (!snap.CredentialFreeVerified)
            {
                credentialFailures.Add(snap.Name);
            }

            var age = now - snap.BuiltAtUtc;
            if (age > maxAge)
            {
                stale.Add($"{snap.Name} ({(int)Math.Floor(age.TotalDays)}d)");
            }

            if (!IsPinnedDigest(snap.PinnedDigest))
            {
                unpinned.Add(snap.Name);
            }
        }

        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["snapshotCount"] = snapshots.Count.ToString(CultureInfo.InvariantCulture),
            ["maxAgeDays"] = _options.GoldenImageMaxAgeDays.ToString(CultureInfo.InvariantCulture),
            ["staleCount"] = stale.Count.ToString(CultureInfo.InvariantCulture),
            ["unpinnedCount"] = unpinned.Count.ToString(CultureInfo.InvariantCulture),
        };

        if (credentialFailures.Count > 0)
        {
            details["credentialFailures"] = string.Join(", ", credentialFailures);
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Golden image credential-free verification failed for: {string.Join(", ", credentialFailures)}.",
                "Rebuild the golden image cleanly without embedded credentials and re-verify.",
                0,
                details);
        }

        if (stale.Count > 0 || unpinned.Count > 0)
        {
            var issues = new List<string>();
            if (stale.Count > 0)
            {
                details["staleImages"] = string.Join(", ", stale);
                issues.Add($"stale (> {_options.GoldenImageMaxAgeDays}d): {string.Join(", ", stale)}");
            }

            if (unpinned.Count > 0)
            {
                details["unpinnedImages"] = string.Join(", ", unpinned);
                issues.Add($"unpinned digest: {string.Join(", ", unpinned)}");
            }

            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Golden image warnings: {string.Join("; ", issues)}.",
                "Pin base image digests (sha256:...) in toolchain.lock.json and rebuild stale golden images.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"All {snapshots.Count} golden image snapshot(s) are pinned and within {_options.GoldenImageMaxAgeDays} days.",
            null,
            0,
            details);
    }

    private static void AddSnapshotsFromLockDocument(ToolchainLockDocument doc, List<GoldenImageSnapshotStatus> target)
    {
        var fallbackBuiltAt = doc.BuiltAtUtc ?? doc.UpdatedAtUtc ?? doc.GeneratedAtUtc ?? DateTimeOffset.MinValue;
        var fallbackDigest = doc.PinnedDigest ?? doc.ImageDigest ?? doc.BaseDigest;
        var fallbackCredFree = doc.CredentialFreeVerified ?? false;

        var list = doc.Snapshots ?? doc.Images;
        if (list is { Count: > 0 })
        {
            foreach (var entry in list)
            {
                target.Add(new GoldenImageSnapshotStatus(
                    Name: string.IsNullOrWhiteSpace(entry.Name) ? "golden-image" : entry.Name,
                    BuiltAtUtc: entry.BuiltAtUtc ?? fallbackBuiltAt,
                    PinnedDigest: entry.PinnedDigest ?? entry.BaseDigest ?? fallbackDigest,
                    CredentialFreeVerified: entry.CredentialFreeVerified ?? fallbackCredFree));
            }
        }
        else if (fallbackBuiltAt != DateTimeOffset.MinValue || fallbackDigest is not null)
        {
            target.Add(new GoldenImageSnapshotStatus(
                Name: string.IsNullOrWhiteSpace(doc.BaseTag) ? "toolchain.lock.json" : doc.BaseTag,
                BuiltAtUtc: fallbackBuiltAt,
                PinnedDigest: fallbackDigest,
                CredentialFreeVerified: fallbackCredFree));
        }
    }

    private static bool IsPinnedDigest(string? digest)
    {
        if (string.IsNullOrWhiteSpace(digest))
        {
            return false;
        }

        var trimmed = digest.Trim();
        var shaIndex = trimmed.IndexOf("sha256:", StringComparison.OrdinalIgnoreCase);
        if (shaIndex < 0)
        {
            return false;
        }

        var hex = trimmed[(shaIndex + "sha256:".Length)..];
        return hex.Length >= 12 && hex.All(static c => Uri.IsHexDigit(c));
    }
}

/// <summary>Check 9: Evaluates all 7 day-1 harness parity entries (<c>DirectApi</c>, <c>OpenCodeV1</c>, <c>OpenCodeV2</c>, <c>Codex</c>, <c>ClaudeCode</c>, <c>Antigravity</c>, <c>Pi</c>).</summary>
public sealed class HarnessParityDoctorProbe : INoeDoctorProbe
{
    private readonly IHarnessParityProbe? _probe;
    private readonly IProviderCapabilityRegistry? _registry;

    public HarnessParityDoctorProbe(
        IHarnessParityProbe? probe = null,
        IProviderCapabilityRegistry? registry = null)
    {
        _probe = probe;
        _registry = registry;
    }

    public string Id => DoctorCheckIds.HarnessParity;
    public string Category => "providers";
    public string Title => "Harness Parity Matrix (7 Day-1 Entries)";
    public int Order => 9;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var requiredEntries = ProviderGeneration.ParityEntries;
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["expectedCount"] = requiredEntries.Count.ToString(CultureInfo.InvariantCulture),
            ["entries"] = string.Join(", ", requiredEntries),
        };

        if (_probe is not null)
        {
            var reported = await _probe.GetParityStatusAsync(ct).ConfigureAwait(false);
            var byParity = new Dictionary<HarnessParity, HarnessParityProbeEntry>();
            foreach (var item in reported)
            {
                byParity[item.Parity] = item;
            }

            var failing = new List<string>();
            var missing = new List<string>();
            var passing = 0;

            foreach (var entry in requiredEntries)
            {
                if (!byParity.TryGetValue(entry, out var item))
                {
                    missing.Add(entry.ToString());
                    details[$"parity.{entry}"] = "missing";
                    continue;
                }

                if (item.Passing)
                {
                    passing++;
                    details[$"parity.{entry}"] = string.IsNullOrWhiteSpace(item.Version) ? "pass" : $"pass ({item.Version})";
                }
                else
                {
                    failing.Add(entry.ToString());
                    details[$"parity.{entry}"] = string.IsNullOrWhiteSpace(item.Detail) ? "fail" : $"fail: {item.Detail}";
                }
            }

            details["passingCount"] = passing.ToString(CultureInfo.InvariantCulture);

            if (failing.Count > 0)
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Fail,
                    $"Harness parity failed ({passing}/{requiredEntries.Count} pass; failing: {string.Join(", ", failing)}).",
                    "Inspect failing provider harness adapters and re-run parity fixtures.",
                    0,
                    details);
            }

            if (missing.Count > 0)
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Warn,
                    $"Harness parity incomplete ({passing}/{requiredEntries.Count}; missing: {string.Join(", ", missing)}).",
                    "Ensure all 7 day-1 harness parity entries are probed against the pinned golden image.",
                    0,
                    details);
            }

            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Pass,
                $"All {passing}/{requiredEntries.Count} day-1 harness parity entries passed.",
                null,
                0,
                details);
        }

        if (_registry is not null)
        {
            var map = _registry.ListParityGenerations();
            var missing = new List<string>();
            var covered = 0;

            foreach (var entry in requiredEntries)
            {
                var count = map.TryGetValue(entry, out var regs) ? regs.Count : 0;
                details[$"parity.{entry}"] = count > 0 ? $"registered ({count})" : "unregistered";
                if (count > 0)
                {
                    covered++;
                }
                else
                {
                    missing.Add(entry.ToString());
                }
            }

            details["passingCount"] = covered.ToString(CultureInfo.InvariantCulture);

            if (missing.Count > 0)
            {
                return new DoctorCheckResult(
                    Id,
                    Category,
                    Title,
                    DoctorCheckStatus.Warn,
                    $"Provider registry covers {covered}/{requiredEntries.Count} harness parity entries (missing: {string.Join(", ", missing)}).",
                    "Register adapters covering all 7 day-1 harness parity generations.",
                    0,
                    details);
            }

            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Pass,
                $"Provider registry covers all {covered}/{requiredEntries.Count} harness parity entries.",
                null,
                0,
                details);
        }

        foreach (var entry in requiredEntries)
        {
            details[$"parity.{entry}"] = ProviderGeneration.ProtocolOf(entry);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Skip,
            $"Harness parity probe is not configured (cannot verify {requiredEntries.Count} day-1 entries).",
            "Configure an IHarnessParityProbe or IProviderCapabilityRegistry to verify live harness parity.",
            0,
            details);
    }
}

/// <summary>Check 10: Checks backup recency via <see cref="BackupService.ListBackupsAsync"/> and last restore drill status.</summary>
public sealed class BackupRecencyDrillDoctorProbe : INoeDoctorProbe
{
    private readonly BackupService _backupService;
    private readonly IBackupDrillHistoryProbe _drillHistoryProbe;
    private readonly NoeDiagnosticsOptions _options;

    public BackupRecencyDrillDoctorProbe(
        BackupService backupService,
        IBackupDrillHistoryProbe? drillHistoryProbe = null,
        NoeDiagnosticsOptions? options = null)
    {
        _backupService = backupService ?? throw new ArgumentNullException(nameof(backupService));
        _drillHistoryProbe = drillHistoryProbe ?? new FileBackupDrillHistoryProbe();
        _options = options ?? new NoeDiagnosticsOptions();
    }

    public string Id => DoctorCheckIds.BackupRecencyDrill;
    public string Category => "recoverability";
    public string Title => "Backup Recency & Restore Drill Status";
    public int Order => 10;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var backupRoot = context.Paths.Backups;
        var backups = await _backupService.ListBackupsAsync(backupRoot, ct).ConfigureAwait(false);
        var lastDrill = await _drillHistoryProbe.GetLastDrillAsync(backupRoot, ct).ConfigureAwait(false);

        var now = context.TimeProvider.GetUtcNow();
        var thresholdDays = Math.Max(1, _options.BackupDrillThresholdDays);
        var threshold = TimeSpan.FromDays(thresholdDays);

        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["backupRoot"] = backupRoot,
            ["backupCount"] = backups.Count.ToString(CultureInfo.InvariantCulture),
            ["thresholdDays"] = thresholdDays.ToString(CultureInfo.InvariantCulture),
        };

        var latestBackup = backups.Count > 0 ? backups[0] : null;
        if (latestBackup is not null)
        {
            details["latestBackupGenerationId"] = latestBackup.GenerationId;
            details["latestBackupCreatedAtUtc"] = latestBackup.CreatedAtUtc.ToString("O", CultureInfo.InvariantCulture);
            details["latestBackupAgeDays"] = ((int)Math.Max(0, Math.Floor((now - latestBackup.CreatedAtUtc).TotalDays))).ToString(CultureInfo.InvariantCulture);
        }

        if (lastDrill is not null)
        {
            if (lastDrill.LastDrillAtUtc is { } drillAt)
            {
                details["lastDrillAtUtc"] = drillAt.ToString("O", CultureInfo.InvariantCulture);
                details["lastDrillAgeDays"] = ((int)Math.Max(0, Math.Floor((now - drillAt).TotalDays))).ToString(CultureInfo.InvariantCulture);
            }

            if (lastDrill.LastDrillPassed is { } passed)
            {
                details["lastDrillPassed"] = passed.ToString();
            }

            if (!string.IsNullOrWhiteSpace(lastDrill.LastDrillGenerationId))
            {
                details["lastDrillGenerationId"] = lastDrill.LastDrillGenerationId;
            }
        }

        if (lastDrill?.LastDrillPassed == false)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Last restore drill failed ({lastDrill.LastDrillGenerationId ?? "unknown"}): {lastDrill.FailureReason ?? "verification failure"}.",
                "Run 'noe backup verify' and 'noe drill' to diagnose and establish a passing recovery point.",
                0,
                details);
        }

        if (latestBackup is null)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"No backup generations found in '{backupRoot}'.",
                "Run 'noe backup create' followed by 'noe drill' to create and verify a recovery point.",
                0,
                details);
        }

        var backupAge = now - latestBackup.CreatedAtUtc;
        if (backupAge > threshold)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Latest backup '{latestBackup.GenerationId}' is {(int)Math.Floor(backupAge.TotalDays)} day(s) old (> {thresholdDays}d threshold).",
                "Run 'noe backup create' to capture a fresh backup generation.",
                0,
                details);
        }

        if (lastDrill is null || lastDrill.LastDrillAtUtc is null || lastDrill.LastDrillPassed != true)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Latest backup '{latestBackup.GenerationId}' is fresh, but no passing restore drill is recorded.",
                "Run 'noe drill' to execute an isolated empty-node quarantine restore verification.",
                0,
                details);
        }

        var drillAge = now - lastDrill.LastDrillAtUtc.Value;
        if (drillAge > threshold)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Last passing restore drill is {(int)Math.Floor(drillAge.TotalDays)} day(s) old (> {thresholdDays}d threshold).",
                "Run 'noe drill' to verify empty-node restoreability within the 14-day drill policy.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"Latest backup '{latestBackup.GenerationId}' and restore drill are verified and within {thresholdDays} days.",
            null,
            0,
            details);
    }
}

/// <summary>Check 11: Fails closed if <c>quarantine.json</c> is present in <c>NOE_HOME</c> (§21.3).</summary>
public sealed class QuarantineStateDoctorProbe : INoeDoctorProbe
{
    public string Id => DoctorCheckIds.QuarantineState;
    public string Category => "recoverability";
    public string Title => "Restore Quarantine State";
    public int Order => 11;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var quarantinePath = Path.Combine(context.Paths.Root, RestoreQuarantineState.QuarantineFileName);
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["quarantineFile"] = quarantinePath,
            ["quarantined"] = "false",
        };

        if (!File.Exists(quarantinePath))
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Pass,
                "Node is not in restore quarantine mode (no quarantine.json present).",
                null,
                0,
                details);
        }

        details["quarantined"] = "true";
        QuarantineFileDocument? state = null;
        try
        {
            var bytes = await File.ReadAllBytesAsync(quarantinePath, ct).ConfigureAwait(false);
            state = JsonSerializer.Deserialize(bytes, DiagnosticsJsonContext.Default.QuarantineFileDocument);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            details["parseError"] = ex.Message;
        }

        if (state is not null)
        {
            var generationId = state.BackupGenerationId ?? "unknown";
            var reason = state.Reason ?? RestoreQuarantineState.RestoredFromBackupReason;
            var newIncarnation = state.NewIncarnation ?? "unknown";
            details["backupGenerationId"] = generationId;
            details["reason"] = reason;
            details["newIncarnation"] = newIncarnation;
            details["quarantinedEffectsCount"] = state.QuarantinedEffectsCount.ToString(CultureInfo.InvariantCulture);
            details["externalEffectsDisabled"] = state.ExternalEffectsDisabled.ToString();
            details["authorityClaimDisabled"] = state.AuthorityClaimDisabled.ToString();

            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Node is in restore quarantine mode (generation={generationId}, incarnation={newIncarnation}, reason={reason}). External effects and authority claims are disabled.",
                "Verify restored data, reconcile outcome_unknown effects, and explicitly clear quarantine before returning the node to service.",
                0,
                details);
        }

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Fail,
            $"quarantine.json exists at '{quarantinePath}' and cannot be verified as cleared (fail-closed).",
            "Inspect quarantine.json, complete restore verification, and explicitly clear quarantine.",
            0,
            details);
    }
}

/// <summary>Check 12: Fails if stray plaintext vault key files (<c>*.plaintext</c>, <c>vault.raw.key</c>, etc.) exist in <c>NOE_HOME</c>.</summary>
public sealed class VaultPlaintextGuardDoctorProbe : INoeDoctorProbe
{
    private static readonly string[] ForbiddenExactNames =
    [
        "vault.raw.key",
        "vault.master.key",
        "master.key",
        "master.key.raw",
        "keys.plaintext.json",
        "keys.raw.json",
        "keys.unwrapped.json",
    ];

    private static readonly string[] ForbiddenSuffixes =
    [
        ".plaintext",
        ".plaintext.json",
        ".plaintext.key",
        ".raw.key",
        ".master.key",
        ".unwrapped",
        ".unwrapped.json",
        ".unwrapped.key",
    ];

    private static readonly HashSet<string> SkippedSubdirectories = new(StringComparer.OrdinalIgnoreCase)
    {
        "worktrees",
        "repos",
    };

    public string Id => DoctorCheckIds.VaultPlaintextGuard;
    public string Category => "security";
    public string Title => "Vault Plaintext Key Material Guard";
    public int Order => 12;

    public ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var root = context.Paths.Root;
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["dataDir"] = root,
            ["offendingCount"] = "0",
        };

        if (!Directory.Exists(root))
        {
            return ValueTask.FromResult(new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Pass,
                $"Data directory '{root}' does not exist yet; no plaintext vault key material present.",
                null,
                0,
                details));
        }

        var offending = new List<string>();
        ScanDirectory(root, root, depth: 0, maxDepth: 4, offending, ct);
        offending.Sort(StringComparer.Ordinal);

        details["offendingCount"] = offending.Count.ToString(CultureInfo.InvariantCulture);

        if (offending.Count > 0)
        {
            details["offendingFiles"] = string.Join(", ", offending.Take(10));
            return ValueTask.FromResult(new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Detected {offending.Count} forbidden plaintext vault key file(s) under NOE_HOME: {string.Join(", ", offending.Take(5))}.",
                "Remove plaintext/unwrapped key files from NOE_HOME immediately and rotate affected keys; keep only wrapped vault metadata.",
                0,
                details));
        }

        return ValueTask.FromResult(new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            "No stray plaintext or raw vault key files detected under NOE_HOME.",
            null,
            0,
            details));
    }

    internal static bool IsForbiddenPlaintextFileName(string fileName)
    {
        if (string.IsNullOrWhiteSpace(fileName))
        {
            return false;
        }

        var lower = fileName.ToLowerInvariant();
        foreach (var exact in ForbiddenExactNames)
        {
            if (string.Equals(lower, exact, StringComparison.Ordinal))
            {
                return true;
            }
        }

        foreach (var suffix in ForbiddenSuffixes)
        {
            if (lower.EndsWith(suffix, StringComparison.Ordinal))
            {
                return true;
            }
        }

        return lower.Contains(".plaintext.", StringComparison.Ordinal)
            || (lower.Contains("plaintext", StringComparison.Ordinal) && lower.Contains("key", StringComparison.Ordinal));
    }

    private static void ScanDirectory(
        string root,
        string current,
        int depth,
        int maxDepth,
        List<string> offending,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (depth > maxDepth)
        {
            return;
        }

        IEnumerable<string> files;
        try
        {
            files = Directory.EnumerateFiles(current);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return;
        }

        foreach (var file in files)
        {
            ct.ThrowIfCancellationRequested();
            var name = Path.GetFileName(file);
            if (IsForbiddenPlaintextFileName(name))
            {
                offending.Add(Path.GetRelativePath(root, file).Replace('\\', '/'));
            }
        }

        if (depth == maxDepth)
        {
            return;
        }

        IEnumerable<string> subdirs;
        try
        {
            subdirs = Directory.EnumerateDirectories(current);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return;
        }

        foreach (var subdir in subdirs)
        {
            ct.ThrowIfCancellationRequested();
            var dirInfo = new DirectoryInfo(subdir);
            if (dirInfo.LinkTarget is not null || dirInfo.Attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                continue;
            }

            if (depth == 0 && SkippedSubdirectories.Contains(dirInfo.Name))
            {
                continue;
            }

            ScanDirectory(root, subdir, depth + 1, maxDepth, offending, ct);
        }
    }
}
