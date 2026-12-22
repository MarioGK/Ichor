using System.Text.Json;
using Noe.Primitives;
using Noe.Sandboxes.Snapshots;

namespace Noe.Host.Cli.Domain;

/// <summary>
/// Shared schema and SHA-256 digest validator for <c>toolchain.lock.json</c> manifests and
/// golden image digest pins, reused by both <see cref="DefaultImageCliBackend"/> and
/// <see cref="Noe.Host.Cli.Diagnostics.GoldenImageStalenessDoctorProbe"/>.
/// </summary>
internal static class ToolchainLockValidator
{
    private const string Sha256Prefix = "sha256:";

    /// <summary>
    /// Validates that <paramref name="digest"/> is a strict OCI digest in the form
    /// <c>sha256:&lt;64 hex chars&gt;</c> using <see cref="Sha256Digest.TryParse"/>.
    /// </summary>
    public static bool IsValidOciSha256Digest(string? digest)
    {
        if (string.IsNullOrWhiteSpace(digest))
            return false;

        var trimmed = digest.Trim();
        return trimmed.StartsWith(Sha256Prefix, StringComparison.OrdinalIgnoreCase)
            && Sha256Digest.TryParse(trimmed[Sha256Prefix.Length..], out _);
    }

    /// <summary>
    /// Validates whether a golden-image reference or digest string contains a pinned <c>sha256:</c> digest.
    /// When <paramref name="requireFullSha256"/> is <see langword="true"/>, requires a full 64-hex
    /// <see cref="Sha256Digest"/>. When <see langword="false"/>, accepts full 64-hex digests as well as
    /// abbreviated 12+-hex digests (preserving compatibility with existing doctor lockfile fixtures).
    /// </summary>
    public static bool IsPinnedDigest(string? digest, bool requireFullSha256 = false)
    {
        if (string.IsNullOrWhiteSpace(digest))
            return false;

        var trimmed = digest.Trim();
        var shaIndex = trimmed.IndexOf(Sha256Prefix, StringComparison.OrdinalIgnoreCase);
        if (shaIndex < 0)
            return false;

        var hex = trimmed[(shaIndex + Sha256Prefix.Length)..];
        if (Sha256Digest.TryParse(hex, out _))
            return true;

        if (requireFullSha256)
            return false;

        return hex.Length >= 12 && IsAllAsciiHex(hex);
    }

    /// <summary>
    /// Validates the top-level schema and all artifact/base-image SHA-256 digests in a
    /// <c>toolchain.lock.json</c> payload, appending any findings to <paramref name="issues"/>.
    /// </summary>
    public static void ValidateSchemaAndDigests(byte[] rawBytes, List<string> issues)
    {
        using JsonDocument document = JsonDocument.Parse(rawBytes);
        JsonElement root = document.RootElement;

        if (!root.TryGetProperty("manifestVersion", out JsonElement versionEl)
            || versionEl.ValueKind != JsonValueKind.Number
            || !versionEl.TryGetInt32(out int manifestVersion)
            || manifestVersion < 1)
        {
            issues.Add("Missing or invalid 'manifestVersion' (expected positive integer).");
        }

        if (!root.TryGetProperty("toolchains", out JsonElement toolchainsEl)
            || toolchainsEl.ValueKind != JsonValueKind.Object
            || !toolchainsEl.EnumerateObject().MoveNext())
        {
            issues.Add("Missing or empty 'toolchains' object.");
        }

        ValidateSectionDigests(root, "toolchains", issues);
        ValidateSectionDigests(root, "vendorClis", issues);
        ValidateSectionDigests(root, "vmExtras", issues);

        if (root.TryGetProperty("referenceBaseImages", out JsonElement baseImagesEl)
            && baseImagesEl.ValueKind == JsonValueKind.Object)
        {
            foreach (JsonProperty entry in baseImagesEl.EnumerateObject())
            {
                if (entry.Value.ValueKind != JsonValueKind.Object)
                {
                    issues.Add($"referenceBaseImages.{entry.Name} must be a JSON object.");
                    continue;
                }

                if (!entry.Value.TryGetProperty("digest", out JsonElement digestEl))
                {
                    issues.Add($"Missing required 'digest' on 'referenceBaseImages.{entry.Name}'.");
                    continue;
                }

                if (digestEl.ValueKind != JsonValueKind.String)
                {
                    issues.Add($"Invalid 'digest' on 'referenceBaseImages.{entry.Name}': expected string.");
                    continue;
                }

                string digest = digestEl.GetString()?.Trim() ?? string.Empty;
                if (string.IsNullOrEmpty(digest))
                {
                    issues.Add($"Empty or whitespace 'digest' on 'referenceBaseImages.{entry.Name}'.");
                    continue;
                }

                if (!string.Equals(digest, ToolchainLockInspector.PlaceholderToken, StringComparison.OrdinalIgnoreCase)
                    && !IsValidOciSha256Digest(digest))
                {
                    issues.Add($"Malformed OCI digest on 'referenceBaseImages.{entry.Name}': expected 'sha256:<64 hex chars>'.");
                }
            }
        }
    }

    private static void ValidateSectionDigests(JsonElement root, string sectionName, List<string> issues)
    {
        if (!root.TryGetProperty(sectionName, out JsonElement sectionEl))
        {
            return;
        }

        if (sectionEl.ValueKind != JsonValueKind.Object)
        {
            issues.Add($"Section '{sectionName}' must be a JSON object.");
            return;
        }

        foreach (JsonProperty entry in sectionEl.EnumerateObject())
        {
            if (entry.Value.ValueKind != JsonValueKind.Object)
            {
                issues.Add($"Entry '{sectionName}.{entry.Name}' must be a JSON object.");
                continue;
            }

            ValidateArtifactDigests($"{sectionName}.{entry.Name}", entry.Value, issues);
        }
    }

    private static void ValidateArtifactDigests(string artifactPath, JsonElement obj, List<string> issues)
    {
        if (obj.TryGetProperty("sha256", out JsonElement shaEl))
        {
            if (shaEl.ValueKind != JsonValueKind.String)
            {
                issues.Add($"Artifact '{artifactPath}' has non-string 'sha256'.");
            }
            else
            {
                string rawSha = shaEl.GetString()?.Trim() ?? string.Empty;
                if (string.IsNullOrEmpty(rawSha))
                {
                    issues.Add($"Artifact '{artifactPath}' has empty or whitespace 'sha256'.");
                }
                else if (!string.Equals(rawSha, ToolchainLockInspector.PlaceholderToken, StringComparison.OrdinalIgnoreCase)
                    && !Sha256Digest.TryParse(rawSha, out _))
                {
                    issues.Add($"Artifact '{artifactPath}' has malformed 'sha256' digest (expected 64 hex characters).");
                }
            }
        }
        else
        {
            issues.Add($"Artifact '{artifactPath}' is missing required 'sha256'.");
        }

        if (obj.TryGetProperty("auxiliaryArtifacts", out JsonElement auxEl) && auxEl.ValueKind == JsonValueKind.Object)
        {
            foreach (JsonProperty aux in auxEl.EnumerateObject())
            {
                if (aux.Value.ValueKind == JsonValueKind.Object)
                {
                    ValidateArtifactDigests($"{artifactPath}.{aux.Name}", aux.Value, issues);
                }
            }
        }

        if (obj.TryGetProperty("v1CompatibilityPin", out JsonElement compatEl) && compatEl.ValueKind == JsonValueKind.Object)
        {
            ValidateArtifactDigests($"{artifactPath}.v1CompatibilityPin", compatEl, issues);
        }
    }

    private static bool IsAllAsciiHex(ReadOnlySpan<char> value)
    {
        if (value.IsEmpty)
            return false;

        foreach (var c in value)
        {
            if (!char.IsAsciiHexDigit(c))
                return false;
        }

        return true;
    }
}
