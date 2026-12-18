using System.Text;
using System.Text.Json;
using Noe.Primitives;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Pin enforcement mode when parsing <c>docker/manifest/toolchain.lock.json</c>.
/// </summary>
public enum ToolchainPinMode
{
    /// <summary>
    /// Development mode: allows <c>TO_PIN_IN_CI</c> placeholders but surfaces warnings for each unpinned artifact.
    /// </summary>
    Development,

    /// <summary>
    /// Strict production mode: fails closed if any <c>TO_PIN_IN_CI</c> placeholder or empty SHA-256 remains.
    /// </summary>
    StrictProduction
}

/// <summary>
/// Unpinned artifact discovered while inspecting <c>docker/manifest/toolchain.lock.json</c>.
/// </summary>
public sealed record UnpinnedToolchainEntry(
    string ArtifactPath,
    string? Version,
    string PlaceholderValue);

/// <summary>
/// Parsed summary of <c>docker/manifest/toolchain.lock.json</c> including raw SHA-256 digest,
/// deterministic version map, and unpinned placeholder diagnostics.
/// </summary>
public sealed record ToolchainLockManifest(
    Sha256Digest ContentDigest,
    string Architecture,
    IReadOnlyDictionary<string, string> ToolVersions,
    IReadOnlyDictionary<string, string> ReferenceBaseImageDigests,
    IReadOnlyList<UnpinnedToolchainEntry> UnpinnedEntries,
    long? ImageCapBytesDecimal,
    long? CiWarningBytesDecimal)
{
    public bool HasUnpinnedPlaceholders => UnpinnedEntries.Count > 0;
}

/// <summary>
/// Parses and validates <c>docker/manifest/toolchain.lock.json</c> for <see cref="SnapshotStampBuilder"/>.
/// </summary>
public static class ToolchainLockInspector
{
    public const string PlaceholderToken = "TO_PIN_IN_CI";

    public static NoeResult<ToolchainLockManifest> ParseFile(string filePath)
    {
        if (string.IsNullOrWhiteSpace(filePath))
            return NoeResult<ToolchainLockManifest>.Failure(NoeErrorCode.ValidationFailed, "Toolchain lockfile path is required.");

        if (!File.Exists(filePath))
            return NoeResult<ToolchainLockManifest>.Failure(NoeErrorCode.NotFound, $"Toolchain lockfile not found at '{filePath}'.");

        byte[] rawBytes = File.ReadAllBytes(filePath);
        return ParseBytes(rawBytes);
    }

    public static NoeResult<ToolchainLockManifest> ParseJson(string json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return NoeResult<ToolchainLockManifest>.Failure(NoeErrorCode.ValidationFailed, "Toolchain lockfile JSON cannot be empty.");

        return ParseBytes(Encoding.UTF8.GetBytes(json));
    }

    public static NoeResult<ToolchainLockManifest> ParseBytes(ReadOnlySpan<byte> rawBytes)
    {
        if (rawBytes.IsEmpty)
            return NoeResult<ToolchainLockManifest>.Failure(NoeErrorCode.ValidationFailed, "Toolchain lockfile bytes cannot be empty.");

        Sha256Digest contentDigest = Sha256Digest.Compute(rawBytes);

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(rawBytes.ToArray());
        }
        catch (JsonException ex)
        {
            return NoeResult<ToolchainLockManifest>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Invalid toolchain.lock.json syntax: {ex.Message}");
        }

        using (document)
        {
            JsonElement root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return NoeResult<ToolchainLockManifest>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "toolchain.lock.json root must be a JSON object.");
            }

            string architecture = SnapshotPipelineOptions.DefaultArchitecture;
            if (root.TryGetProperty("targetPlatform", out JsonElement platformEl) &&
                platformEl.ValueKind == JsonValueKind.Object)
            {
                string? os = TryGetNonEmptyString(platformEl, "os");
                string? arch = TryGetNonEmptyString(platformEl, "arch");
                if (os is not null && arch is not null)
                    architecture = $"{os}/{arch}";
            }

            long? imageCapBytes = null;
            long? ciWarningBytes = null;
            if (root.TryGetProperty("agent37Limits", out JsonElement limitsEl) &&
                limitsEl.ValueKind == JsonValueKind.Object)
            {
                if (limitsEl.TryGetProperty("imageCapBytesDecimal", out JsonElement capEl) && capEl.TryGetInt64(out long cap))
                    imageCapBytes = cap;
                if (limitsEl.TryGetProperty("ciWarningBytesDecimal", out JsonElement warnEl) && warnEl.TryGetInt64(out long warn))
                    ciWarningBytes = warn;
            }

            var versions = new SortedDictionary<string, string>(StringComparer.Ordinal);
            var unpinned = new List<UnpinnedToolchainEntry>();

            ScanArtifactSection(root, "toolchains", versions, unpinned);
            ScanArtifactSection(root, "vendorClis", versions, unpinned);
            ScanArtifactSection(root, "vmExtras", versions, unpinned);

            var baseImages = new SortedDictionary<string, string>(StringComparer.Ordinal);
            if (root.TryGetProperty("referenceBaseImages", out JsonElement baseImagesEl) &&
                baseImagesEl.ValueKind == JsonValueKind.Object)
            {
                foreach (JsonProperty prop in baseImagesEl.EnumerateObject())
                {
                    if (prop.Value.ValueKind != JsonValueKind.Object)
                        continue;

                    string? digest = TryGetNonEmptyString(prop.Value, "digest");
                    if (digest is not null)
                    {
                        baseImages[prop.Name] = digest;
                        if (IsPlaceholderOrEmpty(digest))
                            unpinned.Add(new UnpinnedToolchainEntry($"referenceBaseImages.{prop.Name}", null, digest));
                    }
                }
            }

            var manifest = new ToolchainLockManifest(
                ContentDigest: contentDigest,
                Architecture: architecture,
                ToolVersions: versions,
                ReferenceBaseImageDigests: baseImages,
                UnpinnedEntries: unpinned,
                ImageCapBytesDecimal: imageCapBytes,
                CiWarningBytesDecimal: ciWarningBytes);

            return NoeResult<ToolchainLockManifest>.Success(manifest);
        }
    }

    private static void ScanArtifactSection(
        JsonElement root,
        string sectionName,
        SortedDictionary<string, string> versions,
        List<UnpinnedToolchainEntry> unpinned)
    {
        if (!root.TryGetProperty(sectionName, out JsonElement section) || section.ValueKind != JsonValueKind.Object)
            return;

        foreach (JsonProperty entry in section.EnumerateObject())
        {
            if (entry.Value.ValueKind != JsonValueKind.Object)
                continue;

            string entryPath = $"{sectionName}.{entry.Name}";
            InspectArtifactObject(entryPath, entry.Name, entry.Value, versions, unpinned);
        }
    }

    private static void InspectArtifactObject(
        string artifactPath,
        string shortName,
        JsonElement obj,
        SortedDictionary<string, string> versions,
        List<UnpinnedToolchainEntry> unpinned)
    {
        string? version = TryGetNonEmptyString(obj, "version");
        if (version is not null)
            versions[shortName] = version;

        if (obj.TryGetProperty("sha256", out JsonElement shaEl))
        {
            string rawSha = shaEl.ValueKind == JsonValueKind.String ? shaEl.GetString() ?? string.Empty : string.Empty;
            if (IsPlaceholderOrEmpty(rawSha))
            {
                unpinned.Add(new UnpinnedToolchainEntry(
                    artifactPath,
                    version,
                    string.IsNullOrWhiteSpace(rawSha) ? "<empty>" : rawSha));
            }
        }

        if (obj.TryGetProperty("auxiliaryArtifacts", out JsonElement auxEl) && auxEl.ValueKind == JsonValueKind.Object)
        {
            foreach (JsonProperty aux in auxEl.EnumerateObject())
            {
                if (aux.Value.ValueKind == JsonValueKind.Object)
                    InspectArtifactObject($"{artifactPath}.{aux.Name}", $"{shortName}.{aux.Name}", aux.Value, versions, unpinned);
            }
        }

        if (obj.TryGetProperty("v1CompatibilityPin", out JsonElement compatEl) && compatEl.ValueKind == JsonValueKind.Object)
        {
            InspectArtifactObject(
                $"{artifactPath}.v1CompatibilityPin",
                $"{shortName}.v1CompatibilityPin",
                compatEl,
                versions,
                unpinned);
        }
    }

    private static bool IsPlaceholderOrEmpty(string? value) =>
        string.IsNullOrWhiteSpace(value) ||
        string.Equals(value.Trim(), PlaceholderToken, StringComparison.OrdinalIgnoreCase);

    private static string? TryGetNonEmptyString(JsonElement obj, string propertyName)
    {
        if (obj.TryGetProperty(propertyName, out JsonElement prop) && prop.ValueKind == JsonValueKind.String)
        {
            string? value = prop.GetString();
            if (!string.IsNullOrWhiteSpace(value))
                return value.Trim();
        }

        return null;
    }
}
