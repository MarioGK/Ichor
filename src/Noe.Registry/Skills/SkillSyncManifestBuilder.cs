using System.Collections.Immutable;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Registry.Skills;

/// <summary>
/// Builds deterministic sandbox sync manifests for bootstrapping and syncing skills into Agent 37 sandboxes
/// and across all Noe harnesses (<c>/home/node/.noe/skills/&lt;name&gt;/</c>).
/// </summary>
public static class SkillSyncManifestBuilder
{
    public const int CurrentFormatVersion = 1;
    public const string DefaultSandboxSkillsRoot = "/home/node/.noe/skills";

    private static readonly SkillHarnessKind[] AllHarnesses =
    [
        SkillHarnessKind.DirectApi,
        SkillHarnessKind.ClaudeCode,
        SkillHarnessKind.Codex,
        SkillHarnessKind.OpenCode,
        SkillHarnessKind.Antigravity,
        SkillHarnessKind.Pi
    ];

    /// <summary>
    /// Builds a deterministic <see cref="SkillSyncManifest"/> from a set of skills.
    /// Non-approved skills (such as <see cref="SkillApprovalStatus.PendingApproval"/>) are always excluded.
    /// </summary>
    public static SkillSyncManifest Build(
        IEnumerable<SkillRecord> skills,
        string baseDirectory = DefaultSandboxSkillsRoot,
        RunId? runId = null)
    {
        ArgumentNullException.ThrowIfNull(skills);
        var normalizedBase = NormalizeBaseDirectory(baseDirectory);

        var approved = ResolveActiveByPrecedence(skills)
            .OrderBy(static s => s.Name, StringComparer.Ordinal)
            .ThenBy(static s => s.SkillId.Value, StringComparer.Ordinal)
            .ToArray();

        var entries = ImmutableArray.CreateBuilder<SkillSyncEntry>(approved.Length);
        foreach (var skill in approved)
        {
            if (!SkillFrontmatterParser.IsValidSkillName(skill.Name))
            {
                throw new ArgumentException(
                    $"Cannot include skill with invalid name '{skill.Name}' in sync manifest.",
                    nameof(skills));
            }

            entries.Add(CreateEntry(
                skillId: skill.SkillId,
                name: skill.Name,
                version: skill.Version,
                origin: skill.Origin,
                digest: skill.Digest,
                permissions: skill.Permissions,
                isPrivileged: skill.IsPrivileged,
                files: skill.BundleFiles,
                normalizedBase: normalizedBase));
        }

        return FinalizeManifest(normalizedBase, runId, entries.MoveToImmutable());
    }

    /// <summary>
    /// Builds a deterministic <see cref="SkillSyncManifest"/> from immutable per-run skill pins.
    /// </summary>
    public static SkillSyncManifest BuildFromPins(
        RunId runId,
        IEnumerable<ResolvedSkillPin> pins,
        string baseDirectory = DefaultSandboxSkillsRoot)
    {
        ArgumentNullException.ThrowIfNull(pins);
        var normalizedBase = NormalizeBaseDirectory(baseDirectory);

        var ordered = pins
            .OrderBy(static p => p.Name, StringComparer.Ordinal)
            .ThenBy(static p => p.SkillId.Value, StringComparer.Ordinal)
            .ToArray();

        var entries = ImmutableArray.CreateBuilder<SkillSyncEntry>(ordered.Length);
        foreach (var pin in ordered)
        {
            if (!SkillFrontmatterParser.IsValidSkillName(pin.Name))
            {
                throw new ArgumentException(
                    $"Cannot include pinned skill with invalid name '{pin.Name}' in sync manifest.",
                    nameof(pins));
            }

            entries.Add(CreateEntry(
                skillId: pin.SkillId,
                name: pin.Name,
                version: pin.Version,
                origin: pin.Origin,
                digest: pin.Digest,
                permissions: pin.Permissions,
                isPrivileged: pin.IsPrivileged,
                files: pin.BundleFiles,
                normalizedBase: normalizedBase));
        }

        return FinalizeManifest(normalizedBase, runId, entries.MoveToImmutable());
    }

    /// <summary>
    /// Computes an incremental SHA-256 sync plan comparing the desired manifest to skills already materialized on a sandbox.
    /// </summary>
    public static IncrementalSkillSyncPlan ComputeIncrementalPlan(
        SkillSyncManifest desired,
        IReadOnlyDictionary<string, Sha256Digest> existingBySkillName)
    {
        ArgumentNullException.ThrowIfNull(desired);
        ArgumentNullException.ThrowIfNull(existingBySkillName);

        var toInstall = ImmutableArray.CreateBuilder<SkillSyncEntry>();
        var toUpdate = ImmutableArray.CreateBuilder<SkillSyncEntry>();
        var unchanged = ImmutableArray.CreateBuilder<string>();
        var desiredNames = new HashSet<string>(StringComparer.Ordinal);

        foreach (var entry in desired.Entries)
        {
            desiredNames.Add(entry.Name);
            if (!existingBySkillName.TryGetValue(entry.Name, out var existingDigest))
            {
                toInstall.Add(entry);
            }
            else if (existingDigest == entry.Digest)
            {
                unchanged.Add(entry.Name);
            }
            else
            {
                toUpdate.Add(entry);
            }
        }

        var toRemove = existingBySkillName.Keys
            .Where(name => !desiredNames.Contains(name))
            .OrderBy(static name => name, StringComparer.Ordinal)
            .ToImmutableArray();

        return new IncrementalSkillSyncPlan(
            ToInstall: toInstall.ToImmutable(),
            ToUpdate: toUpdate.ToImmutable(),
            ToRemove: toRemove,
            Unchanged: unchanged.ToImmutable());
    }

    /// <summary>
    /// Produces canonical JSON (ordinal key order, deterministic formatting) for a sync manifest.
    /// </summary>
    public static string SerializeCanonicalPayload(SkillSyncManifest manifest)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        var raw = JsonSerializer.Serialize(manifest, NoeJsonConventions.Options);
        return NoeJsonConventions.Canonicalize(raw);
    }

    private static SkillSyncEntry CreateEntry(
        SkillId skillId,
        string name,
        string version,
        SkillSourceOrigin origin,
        Sha256Digest digest,
        ImmutableArray<string> permissions,
        bool isPrivileged,
        ImmutableArray<SkillBundleFileEntry> files,
        string normalizedBase)
    {
        var targetPath = $"{normalizedBase}/{name}/";
        var normalizedPermissions = SkillPermissionClassifier.Normalize(permissions);
        var orderedFiles = files.IsDefaultOrEmpty
            ? ImmutableArray<SkillBundleFileEntry>.Empty
            : [.. files.OrderBy(static f => f.RelativePath, StringComparer.Ordinal)];

        var harnessTargets = ImmutableArray.CreateBuilder<HarnessSkillTarget>(AllHarnesses.Length);
        foreach (var harness in AllHarnesses)
        {
            harnessTargets.Add(new HarnessSkillTarget(harness, targetPath));
        }

        return new SkillSyncEntry(
            SkillId: skillId,
            Name: name,
            Version: version,
            Origin: origin,
            Digest: digest,
            TargetPath: targetPath,
            Permissions: normalizedPermissions,
            IsPrivileged: isPrivileged,
            Files: orderedFiles,
            HarnessTargets: harnessTargets.MoveToImmutable());
    }

    private static SkillSyncManifest FinalizeManifest(
        string normalizedBase,
        RunId? runId,
        ImmutableArray<SkillSyncEntry> entries)
    {
        var payload = new CanonicalManifestPayload(CurrentFormatVersion, normalizedBase, runId, entries);
        var rawJson = JsonSerializer.Serialize(payload, NoeJsonConventions.Options);
        var canonicalJson = NoeJsonConventions.Canonicalize(rawJson);
        var digest = Sha256Digest.Compute(canonicalJson);

        return new SkillSyncManifest(
            FormatVersion: CurrentFormatVersion,
            BaseDirectory: normalizedBase,
            RunId: runId,
            Entries: entries,
            ManifestDigest: digest);
    }

    private static string NormalizeBaseDirectory(string baseDirectory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(baseDirectory);

        var normalized = baseDirectory.Trim().Replace('\\', '/');
        while (normalized.Length > 1 && normalized.EndsWith('/'))
        {
            normalized = normalized[..^1];
        }

        if (!normalized.StartsWith('/') || normalized.Contains("..", StringComparison.Ordinal))
        {
            throw new ArgumentException(
                $"Sandbox skills base directory '{baseDirectory}' must be an absolute path without '..' segments.",
                nameof(baseDirectory));
        }

        return normalized;
    }

    /// <summary>
    /// Selects the single winning <see cref="SkillApprovalStatus.Approved"/> skill per normalized skill name,
    /// ensuring approved shadowing skills supersede built-ins and target paths never collide.
    /// </summary>
    internal static IReadOnlyList<SkillRecord> ResolveActiveByPrecedence(
        IEnumerable<SkillRecord> skills,
        ProjectId? projectId = null)
    {
        var winners = new Dictionary<string, SkillRecord>(StringComparer.OrdinalIgnoreCase);

        foreach (var candidate in skills)
        {
            if (candidate.ApprovalStatus != SkillApprovalStatus.Approved)
            {
                continue;
            }

            if (projectId is not null && candidate.ProjectId is not null && candidate.ProjectId != projectId)
            {
                continue;
            }

            if (!winners.TryGetValue(candidate.Name, out var current)
                || ComparePrecedence(candidate, current, projectId) > 0)
            {
                winners[candidate.Name] = candidate;
            }
        }

        return winners.Values
            .OrderBy(static s => s.Name, StringComparer.Ordinal)
            .ThenBy(static s => s.SkillId.Value, StringComparer.Ordinal)
            .ToArray();
    }

    private static int ComparePrecedence(SkillRecord candidate, SkillRecord current, ProjectId? projectId)
    {
        // An approved skill that explicitly shadows the current skill takes precedence.
        if (candidate.ShadowsSkillId == current.SkillId)
        {
            return 1;
        }

        if (current.ShadowsSkillId == candidate.SkillId)
        {
            return -1;
        }

        // Project-scoped skills win over global skills when resolving for that project.
        if (projectId is not null)
        {
            var candidateMatchesProject = candidate.ProjectId == projectId ? 1 : 0;
            var currentMatchesProject = current.ProjectId == projectId ? 1 : 0;
            if (candidateMatchesProject != currentMatchesProject)
            {
                return candidateMatchesProject.CompareTo(currentMatchesProject);
            }
        }

        var originRank = OriginPrecedence(candidate.Origin).CompareTo(OriginPrecedence(current.Origin));
        if (originRank != 0)
        {
            return originRank;
        }

        var candidateTime = candidate.ApprovedAt ?? candidate.UpdatedAt;
        var currentTime = current.ApprovedAt ?? current.UpdatedAt;
        var timeCmp = candidateTime.CompareTo(currentTime);
        if (timeCmp != 0)
        {
            return timeCmp;
        }

        return string.CompareOrdinal(candidate.SkillId.Value, current.SkillId.Value);
    }

    private static int OriginPrecedence(SkillSourceOrigin origin) => origin switch
    {
        SkillSourceOrigin.Repository => 4,
        SkillSourceOrigin.Workspace => 3,
        SkillSourceOrigin.LocalImport => 2,
        SkillSourceOrigin.Url => 1,
        SkillSourceOrigin.BuiltIn => 0,
        _ => 0
    };

    private sealed record CanonicalManifestPayload(
        int FormatVersion,
        string BaseDirectory,
        RunId? RunId,
        ImmutableArray<SkillSyncEntry> Entries);
}

/// <summary>
/// Performs hash-guarded atomic writes to instruction files (<c>AGENTS.md</c> / <c>CLAUDE.md</c>) per §11.4.
/// </summary>
public static class HashGuardedInstructionWriter
{
    /// <summary>
    /// Writes <paramref name="newContent"/> atomically to <paramref name="filePath"/> only if the current file
    /// matches <paramref name="expectedPriorDigest"/> (or does not exist when <paramref name="expectedPriorDigest"/> is null).
    /// </summary>
    public static async ValueTask<NoeResult<Sha256Digest>> WriteIfMatchesAsync(
        string filePath,
        string newContent,
        Sha256Digest? expectedPriorDigest,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(filePath);
        ArgumentNullException.ThrowIfNull(newContent);

        var fullPath = Path.GetFullPath(filePath);
        var exists = File.Exists(fullPath);

        if (expectedPriorDigest is null)
        {
            if (exists)
            {
                return NoeResult<Sha256Digest>.Failure(
                    NoeErrorCode.Conflict,
                    $"Instruction file '{filePath}' already exists; provide its expected SHA-256 digest to update.");
            }
        }
        else
        {
            if (!exists)
            {
                return NoeResult<Sha256Digest>.Failure(
                    NoeErrorCode.Conflict,
                    $"Instruction file '{filePath}' does not exist; expected prior digest '{expectedPriorDigest.Value}'.");
            }

            var existingBytes = await File.ReadAllBytesAsync(fullPath, ct).ConfigureAwait(false);
            var actualDigest = Sha256Digest.Compute(existingBytes);
            var expectedBytes = Encoding.ASCII.GetBytes(expectedPriorDigest.Value.Value);
            var actualAscii = Encoding.ASCII.GetBytes(actualDigest.Value);
            if (!CryptographicOperations.FixedTimeEquals(expectedBytes, actualAscii))
            {
                return NoeResult<Sha256Digest>.Failure(
                    NoeErrorCode.Conflict,
                    $"Hash guard rejected write to '{filePath}': expected '{expectedPriorDigest.Value.Value}', found '{actualDigest.Value}'.");
            }
        }

        var parent = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(parent))
        {
            Directory.CreateDirectory(parent);
        }

        var newBytes = Encoding.UTF8.GetBytes(newContent);
        var newDigest = Sha256Digest.Compute(newBytes);
        var tempPath = $"{fullPath}.{Guid.NewGuid():N}.tmp";

        try
        {
            await using (var fs = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 8192, useAsync: true))
            {
                await fs.WriteAsync(newBytes, ct).ConfigureAwait(false);
                await fs.FlushAsync(ct).ConfigureAwait(false);
                fs.Flush(flushToDisk: true);
            }

            File.Move(tempPath, fullPath, overwrite: true);
            return NoeResult<Sha256Digest>.Success(newDigest);
        }
        catch
        {
            if (File.Exists(tempPath))
            {
                try
                {
                    File.Delete(tempPath);
                }
                catch
                {
                    // Best-effort cleanup.
                }
            }

            throw;
        }
    }
}
