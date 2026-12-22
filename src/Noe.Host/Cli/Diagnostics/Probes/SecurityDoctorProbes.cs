using System.Globalization;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Noe.Host.Config;
using Noe.Host.Hosting;

namespace Noe.Host.Cli.Diagnostics;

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
