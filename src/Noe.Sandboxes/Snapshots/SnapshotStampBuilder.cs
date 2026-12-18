using System.Globalization;
using System.Text;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Input parameters for constructing an expanded content-addressed <see cref="SnapshotStamp"/> (§10.8, F04, S05).
/// </summary>
public sealed record SnapshotStampInput(
    SandboxPoolType RuntimeType,
    string Region,
    string Architecture,
    int DiskGb,
    string BaseOciImageDigest,
    string ToolchainLockDigest,
    string DockerfileDigest,
    string EntrypointDigest,
    string MigrationScriptVersion,
    string NoeVersion,
    string NoeBinaryDigest,
    IReadOnlyDictionary<string, string>? CliVersions = null,
    IReadOnlyDictionary<string, string>? ExtraTemplateSettings = null,
    ToolchainLockManifest? ParsedToolchainLock = null,
    ToolchainPinMode PinMode = ToolchainPinMode.Development);

/// <summary>
/// Result of building an expanded content-addressed <see cref="SnapshotStamp"/>.
/// </summary>
public sealed record SnapshotStampBuildResult(
    SnapshotStamp Stamp,
    Sha256Digest StampDigest,
    IReadOnlyList<string> Warnings,
    IReadOnlyList<UnpinnedToolchainEntry> UnpinnedEntries)
{
    public bool HasWarnings => Warnings.Count > 0;
}

/// <summary>
/// Computes expanded content-addressed <see cref="SnapshotStamp"/> instances combining runtime type,
/// architecture, base OCI image digest, <c>toolchain.lock.json</c> digest, Dockerfile + <c>entrypoint.sh</c>
/// digests, migration-script version, and Noe binary version/digest (§10.8, F04, S05).
/// Bumping any single pin or script byte changes the canonical SHA-256 stamp digest.
/// </summary>
public sealed class SnapshotStampBuilder
{
    private SandboxPoolType _runtimeType = SandboxPoolType.Default;
    private string _region = "us";
    private string _architecture = SnapshotPipelineOptions.DefaultArchitecture;
    private int _diskGb = SandboxDefaults.DefaultDiskGb;
    private string? _baseOciImageDigest;
    private string? _toolchainLockDigest;
    private string? _dockerfileDigest;
    private string? _entrypointDigest;
    private string? _migrationScriptVersion;
    private string? _noeVersion;
    private string? _noeBinaryDigest;
    private ToolchainLockManifest? _parsedToolchainLock;
    private ToolchainPinMode _pinMode = ToolchainPinMode.Development;
    private readonly SortedDictionary<string, string> _cliVersions = new(StringComparer.Ordinal);
    private readonly SortedDictionary<string, string> _extraSettings = new(StringComparer.Ordinal);
    private NoeError? _parseError;

    public SnapshotStampBuilder WithRuntimeType(SandboxPoolType runtimeType)
    {
        _runtimeType = runtimeType;
        return this;
    }

    public SnapshotStampBuilder WithRegion(string region)
    {
        _region = region;
        return this;
    }

    public SnapshotStampBuilder WithArchitecture(string architecture)
    {
        _architecture = architecture;
        return this;
    }

    public SnapshotStampBuilder WithDiskGb(int diskGb)
    {
        _diskGb = diskGb;
        return this;
    }

    public SnapshotStampBuilder WithBaseOciImageDigest(string baseOciImageDigest)
    {
        _baseOciImageDigest = baseOciImageDigest;
        return this;
    }

    public SnapshotStampBuilder WithToolchainLockDigest(string toolchainLockDigest)
    {
        _toolchainLockDigest = toolchainLockDigest;
        _parsedToolchainLock = null;
        return this;
    }

    public SnapshotStampBuilder WithToolchainLockJson(string toolchainLockJson)
    {
        NoeResult<ToolchainLockManifest> parsed = ToolchainLockInspector.ParseJson(toolchainLockJson);
        return ApplyParsedLockfile(parsed);
    }

    public SnapshotStampBuilder WithToolchainLockFile(string toolchainLockPath)
    {
        NoeResult<ToolchainLockManifest> parsed = ToolchainLockInspector.ParseFile(toolchainLockPath);
        return ApplyParsedLockfile(parsed);
    }

    public SnapshotStampBuilder WithToolchainLockBytes(ReadOnlySpan<byte> toolchainLockBytes)
    {
        NoeResult<ToolchainLockManifest> parsed = ToolchainLockInspector.ParseBytes(toolchainLockBytes);
        return ApplyParsedLockfile(parsed);
    }

    public SnapshotStampBuilder WithDockerfileDigest(string dockerfileDigest)
    {
        _dockerfileDigest = dockerfileDigest;
        return this;
    }

    public SnapshotStampBuilder WithDockerfileContent(string dockerfileContent)
    {
        _dockerfileDigest = string.IsNullOrEmpty(dockerfileContent)
            ? string.Empty
            : Sha256Digest.Compute(dockerfileContent).Value;
        return this;
    }

    public SnapshotStampBuilder WithEntrypointDigest(string entrypointDigest)
    {
        _entrypointDigest = entrypointDigest;
        return this;
    }

    public SnapshotStampBuilder WithEntrypointContent(string entrypointContent)
    {
        _entrypointDigest = string.IsNullOrEmpty(entrypointContent)
            ? string.Empty
            : Sha256Digest.Compute(entrypointContent).Value;
        return this;
    }

    public SnapshotStampBuilder WithMigrationScriptVersion(string migrationScriptVersion)
    {
        _migrationScriptVersion = migrationScriptVersion;
        return this;
    }

    public SnapshotStampBuilder WithNoeVersion(string noeVersion)
    {
        _noeVersion = noeVersion;
        return this;
    }

    public SnapshotStampBuilder WithNoeBinaryDigest(string noeBinaryDigest)
    {
        _noeBinaryDigest = noeBinaryDigest;
        return this;
    }

    public SnapshotStampBuilder WithNoeBinaryContent(ReadOnlySpan<byte> noeBinaryBytes)
    {
        _noeBinaryDigest = noeBinaryBytes.IsEmpty
            ? string.Empty
            : Sha256Digest.Compute(noeBinaryBytes).Value;
        return this;
    }

    public SnapshotStampBuilder WithStrictPinning(bool strictProduction = true)
    {
        _pinMode = strictProduction ? ToolchainPinMode.StrictProduction : ToolchainPinMode.Development;
        return this;
    }

    public SnapshotStampBuilder WithPinMode(ToolchainPinMode pinMode)
    {
        _pinMode = pinMode;
        return this;
    }

    public SnapshotStampBuilder WithCliVersion(string toolName, string version)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(toolName);
        ArgumentException.ThrowIfNullOrWhiteSpace(version);
        _cliVersions[toolName.Trim()] = version.Trim();
        return this;
    }

    public SnapshotStampBuilder WithCliVersions(IReadOnlyDictionary<string, string> cliVersions)
    {
        ArgumentNullException.ThrowIfNull(cliVersions);
        foreach ((string key, string value) in cliVersions)
            _cliVersions[key] = value;
        return this;
    }

    public SnapshotStampBuilder WithTemplateSetting(string key, string value)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(key);
        _extraSettings[key.Trim()] = value ?? string.Empty;
        return this;
    }

    public NoeResult<SnapshotStampBuildResult> Build()
    {
        if (_parseError is not null)
            return NoeResult<SnapshotStampBuildResult>.Failure(_parseError);

        var input = new SnapshotStampInput(
            RuntimeType: _runtimeType,
            Region: _region,
            Architecture: _architecture,
            DiskGb: _diskGb,
            BaseOciImageDigest: _baseOciImageDigest ?? string.Empty,
            ToolchainLockDigest: _toolchainLockDigest ?? string.Empty,
            DockerfileDigest: _dockerfileDigest ?? string.Empty,
            EntrypointDigest: _entrypointDigest ?? string.Empty,
            MigrationScriptVersion: _migrationScriptVersion ?? string.Empty,
            NoeVersion: _noeVersion ?? string.Empty,
            NoeBinaryDigest: _noeBinaryDigest ?? string.Empty,
            CliVersions: _cliVersions.Count > 0 ? _cliVersions : null,
            ExtraTemplateSettings: _extraSettings.Count > 0 ? _extraSettings : null,
            ParsedToolchainLock: _parsedToolchainLock,
            PinMode: _pinMode);

        return Build(input);
    }

    public static NoeResult<SnapshotStampBuildResult> Build(SnapshotStampInput input)
    {
        ArgumentNullException.ThrowIfNull(input);

        if (string.IsNullOrWhiteSpace(input.Region))
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "Region is required.");

        if (string.IsNullOrWhiteSpace(input.Architecture))
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "Architecture is required.");

        if (input.DiskGb <= 0)
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "DiskGb must be positive.");

        if (input.RuntimeType is SandboxPoolType.Vm or SandboxPoolType.Performance &&
            input.DiskGb > SandboxDefaults.VmMaxDiskGb)
        {
            return NoeResult<SnapshotStampBuildResult>.Failure(
                NoeErrorCode.ValidationFailed,
                $"{input.RuntimeType} snapshot disk_gb ({input.DiskGb}) exceeds the maximum of {SandboxDefaults.VmMaxDiskGb} GB.");
        }

        if (!TryNormalizeDigest(input.BaseOciImageDigest, out Sha256Digest baseOciDigest))
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "BaseOciImageDigest must be a valid non-empty SHA-256 digest.");

        if (!TryNormalizeDigest(input.ToolchainLockDigest, out Sha256Digest toolchainLockDigest))
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "ToolchainLockDigest must be a valid non-empty SHA-256 digest.");

        if (!TryNormalizeDigest(input.DockerfileDigest, out Sha256Digest dockerfileDigest))
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "DockerfileDigest must be a valid non-empty SHA-256 digest.");

        if (!TryNormalizeDigest(input.EntrypointDigest, out Sha256Digest entrypointDigest))
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "EntrypointDigest must be a valid non-empty SHA-256 digest.");

        if (string.IsNullOrWhiteSpace(input.MigrationScriptVersion))
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "MigrationScriptVersion is required.");

        if (string.IsNullOrWhiteSpace(input.NoeVersion))
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "NoeVersion is required.");

        if (!TryNormalizeDigest(input.NoeBinaryDigest, out Sha256Digest noeBinaryDigest))
            return NoeResult<SnapshotStampBuildResult>.Failure(NoeErrorCode.ValidationFailed, "NoeBinaryDigest must be a valid non-empty SHA-256 digest.");

        NoeResult<bool> extraSettingsGuard = BuilderCredentialGuard.ValidateTemplateSettings(input.ExtraTemplateSettings);
        if (!extraSettingsGuard.IsSuccess)
            return NoeResult<SnapshotStampBuildResult>.Failure(extraSettingsGuard.Error);

        var warnings = new List<string>();
        IReadOnlyList<UnpinnedToolchainEntry> unpinned = input.ParsedToolchainLock?.UnpinnedEntries ?? [];

        if (unpinned.Count > 0)
        {
            string joinedPaths = string.Join(", ", unpinned.Select(u => u.ArtifactPath));
            if (input.PinMode == ToolchainPinMode.StrictProduction)
            {
                return NoeResult<SnapshotStampBuildResult>.Failure(
                    NoeErrorCode.ValidationFailed,
                    string.Create(
                        CultureInfo.InvariantCulture,
                        $"Strict production mode rejected toolchain.lock.json containing {unpinned.Count} unpinned '{ToolchainLockInspector.PlaceholderToken}' placeholder(s): {joinedPaths}."));
            }

            warnings.Add(string.Create(
                CultureInfo.InvariantCulture,
                $"Development mode warning: toolchain.lock.json still contains {unpinned.Count} unpinned '{ToolchainLockInspector.PlaceholderToken}' placeholder(s): {joinedPaths}."));
        }

        string runtimeToken = FormatRuntimeType(input.RuntimeType);
        string normalizedArch = input.Architecture.Trim().ToLowerInvariant();
        string normalizedRegion = input.Region.Trim().ToLowerInvariant();
        string normalizedMigration = input.MigrationScriptVersion.Trim();
        string normalizedNoeVersion = input.NoeVersion.Trim();

        // Fold immutable OCI base + Dockerfile + toolchain.lock.json into TemplateDigest
        Sha256Digest combinedTemplateDigest = ComputeCombinedDigest(
            "template-v1",
            runtimeToken,
            normalizedArch,
            baseOciDigest.Value,
            dockerfileDigest.Value,
            toolchainLockDigest.Value);

        // Fold Dockerfile + entrypoint.sh + migration-script version + Noe binary digest into SetupScriptDigest
        Sha256Digest combinedSetupDigest = ComputeCombinedDigest(
            "setup-v1",
            dockerfileDigest.Value,
            entrypointDigest.Value,
            normalizedMigration,
            normalizedNoeVersion,
            noeBinaryDigest.Value);

        var mergedCliVersions = new SortedDictionary<string, string>(StringComparer.Ordinal);
        if (input.ParsedToolchainLock is not null)
        {
            foreach ((string tool, string version) in input.ParsedToolchainLock.ToolVersions)
                mergedCliVersions[tool] = version;
        }

        if (input.CliVersions is not null)
        {
            foreach ((string tool, string version) in input.CliVersions)
                mergedCliVersions[tool] = version;
        }

        var templateSettings = new SortedDictionary<string, string>(StringComparer.Ordinal);
        if (input.ExtraTemplateSettings is not null)
        {
            foreach ((string key, string value) in input.ExtraTemplateSettings)
                templateSettings[key] = value;
        }

        templateSettings["architecture"] = normalizedArch;
        templateSettings["base_oci_image_digest"] = baseOciDigest.Value;
        templateSettings["dockerfile_digest"] = dockerfileDigest.Value;
        templateSettings["entrypoint_digest"] = entrypointDigest.Value;
        templateSettings["migration_script_version"] = normalizedMigration;
        templateSettings["noe_binary_digest"] = noeBinaryDigest.Value;
        templateSettings["pool_runtime_type"] = runtimeToken;
        templateSettings["toolchain_lock_digest"] = toolchainLockDigest.Value;

        var stamp = new SnapshotStamp(
            TemplateDigest: combinedTemplateDigest,
            SetupScriptDigest: combinedSetupDigest,
            NoeVersion: normalizedNoeVersion,
            CliVersions: mergedCliVersions,
            Region: normalizedRegion,
            RuntimeType: input.RuntimeType,
            DiskGb: input.DiskGb,
            Architecture: normalizedArch,
            TemplateSettings: templateSettings);

        NoeResult<SnapshotStamp> stampValidation = stamp.Validate();
        if (!stampValidation.IsSuccess)
            return NoeResult<SnapshotStampBuildResult>.Failure(stampValidation.Error);

        Sha256Digest stampDigest = stamp.ComputeDigest();
        return NoeResult<SnapshotStampBuildResult>.Success(
            new SnapshotStampBuildResult(stamp, stampDigest, warnings, unpinned));
    }

    public static bool TryNormalizeDigest(string? rawDigest, out Sha256Digest digest)
    {
        digest = default;
        if (string.IsNullOrWhiteSpace(rawDigest))
            return false;

        string trimmed = rawDigest.Trim();
        if (trimmed.StartsWith("sha256:", StringComparison.OrdinalIgnoreCase))
            trimmed = trimmed["sha256:".Length..];

        return Sha256Digest.TryParse(trimmed, out digest);
    }

    private SnapshotStampBuilder ApplyParsedLockfile(NoeResult<ToolchainLockManifest> parsed)
    {
        if (!parsed.IsSuccess)
        {
            _parseError = parsed.Error;
            _parsedToolchainLock = null;
            _toolchainLockDigest = null;
            return this;
        }

        _parseError = null;
        _parsedToolchainLock = parsed.Value;
        _toolchainLockDigest = parsed.Value.ContentDigest.Value;
        if (!string.IsNullOrWhiteSpace(parsed.Value.Architecture))
            _architecture = parsed.Value.Architecture;
        return this;
    }

    private static Sha256Digest ComputeCombinedDigest(params string[] parts)
    {
        var sb = new StringBuilder();
        for (int i = 0; i < parts.Length; i++)
        {
            if (i > 0)
                sb.Append('\n');
            sb.Append(parts[i]);
        }

        return Sha256Digest.Compute(sb.ToString());
    }

    private static string FormatRuntimeType(SandboxPoolType runtimeType) =>
        runtimeType switch
        {
            SandboxPoolType.Default => "default",
            SandboxPoolType.Vm => "vm",
            SandboxPoolType.Performance => "performance",
            _ => throw new ArgumentOutOfRangeException(nameof(runtimeType), runtimeType, "Unsupported sandbox runtime type.")
        };
}
