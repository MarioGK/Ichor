using System.Globalization;
using System.Text.Json;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Host.Cli.Domain;
using Noe.Host.Config;
using Noe.Sandboxes.StaticHost;

namespace Noe.Host.Cli.Diagnostics;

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

            if (!ToolchainLockValidator.IsPinnedDigest(snap.PinnedDigest, requireFullSha256: false))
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
}
