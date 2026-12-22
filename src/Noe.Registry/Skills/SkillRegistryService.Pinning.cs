using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Registry.Skills;

public sealed partial class SkillRegistryService
{
    /// <inheritdoc />
    public async ValueTask<NoeResult<SkillPin>> PinAsync(SkillPin pin, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(pin);

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var record = await _store.GetRevisionAsync(pin.SkillId, pin.Digest, ct).ConfigureAwait(false)
                ?? await _store.GetByIdAsync(pin.SkillId, ct).ConfigureAwait(false);

            if (record is null)
            {
                return NoeResult<SkillPin>.Failure(
                    NoeErrorCode.NotFound,
                    $"Skill '{pin.SkillId}' is not registered.");
            }

            if (record.Digest != pin.Digest)
            {
                return NoeResult<SkillPin>.Failure(
                    NoeErrorCode.Conflict,
                    $"Skill '{pin.SkillId}' does not have a verified revision matching digest '{pin.Digest}'.");
            }

            if (record.ApprovalStatus != SkillApprovalStatus.Approved)
            {
                return NoeResult<SkillPin>.Failure(
                    NoeErrorCode.PolicyDenied,
                    $"Skill '{record.Name}' ({record.SkillId}) has status '{record.ApprovalStatus}' and cannot be pinned.");
            }

            var existing = await _store.GetRunPinAsync(pin.RunId, pin.SkillId, ct).ConfigureAwait(false);
            if (existing is not null)
            {
                if (existing.Digest != pin.Digest)
                {
                    return NoeResult<SkillPin>.Failure(
                        NoeErrorCode.Conflict,
                        $"Run '{pin.RunId}' already pins skill '{pin.SkillId}' to digest '{existing.Digest}' and cannot be mutated to '{pin.Digest}'.");
                }

                return NoeResult<SkillPin>.Success(existing.ToContractPin());
            }

            var resolved = new ResolvedSkillPin(
                RunId: pin.RunId,
                SkillId: record.SkillId,
                Name: record.Name,
                Version: record.Version,
                Digest: record.Digest,
                Origin: record.Origin,
                Permissions: record.Permissions,
                IsPrivileged: record.IsPrivileged,
                PinnedAt: _timeProvider.GetUtcNow(),
                BundleFiles: record.BundleFiles);

            await _store.UpsertRunPinsAsync([resolved], ct).ConfigureAwait(false);
            return NoeResult<SkillPin>.Success(resolved.ToContractPin());
        }
        finally
        {
            _mutationGate.Release();
        }
    }

    /// <summary>
    /// Captures immutable <see cref="ResolvedSkillPin"/> entries locking <c>(SkillId, Version, Sha256Digest)</c>
    /// for <paramref name="runId"/>. Subsequent updates to a skill never mutate existing run pins.
    /// </summary>
    public async ValueTask<NoeResult<IReadOnlyList<ResolvedSkillPin>>> PinSkillsForRunAsync(
        RunId runId,
        IReadOnlyCollection<SkillId> skillIds,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(skillIds);

        if (skillIds.Count == 0)
        {
            return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Success([]);
        }

        var distinctIds = skillIds
            .Distinct()
            .OrderBy(static id => id.Value, StringComparer.Ordinal)
            .ToArray();

        await _mutationGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var now = _timeProvider.GetUtcNow();
            var toPersist = new List<ResolvedSkillPin>(distinctIds.Length);
            var resolved = new List<ResolvedSkillPin>(distinctIds.Length);

            foreach (var skillId in distinctIds)
            {
                var record = await _store.GetByIdAsync(skillId, ct).ConfigureAwait(false);
                if (record is null)
                {
                    return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Failure(
                        NoeErrorCode.NotFound,
                        $"Skill '{skillId}' is not registered and cannot be pinned for run '{runId}'.");
                }

                if (record.ApprovalStatus != SkillApprovalStatus.Approved)
                {
                    return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Failure(
                        NoeErrorCode.PolicyDenied,
                        $"Skill '{record.Name}' ({skillId}) is '{record.ApprovalStatus}' and cannot be pinned for run '{runId}'.");
                }

                var existingPin = await _store.GetRunPinAsync(runId, skillId, ct).ConfigureAwait(false);
                if (existingPin is not null)
                {
                    if (existingPin.Digest != record.Digest)
                    {
                        return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Failure(
                            NoeErrorCode.Conflict,
                            $"Run '{runId}' already pins skill '{skillId}' to digest '{existingPin.Digest}'; refusing to overwrite with '{record.Digest}'.");
                    }

                    resolved.Add(existingPin);
                    continue;
                }

                var pin = new ResolvedSkillPin(
                    RunId: runId,
                    SkillId: record.SkillId,
                    Name: record.Name,
                    Version: record.Version,
                    Digest: record.Digest,
                    Origin: record.Origin,
                    Permissions: record.Permissions,
                    IsPrivileged: record.IsPrivileged,
                    PinnedAt: now,
                    BundleFiles: record.BundleFiles);

                toPersist.Add(pin);
                resolved.Add(pin);
            }

            if (toPersist.Count > 0)
            {
                await _store.UpsertRunPinsAsync(toPersist, ct).ConfigureAwait(false);
            }

            var ordered = resolved
                .OrderBy(static p => p.Name, StringComparer.Ordinal)
                .ThenBy(static p => p.SkillId.Value, StringComparer.Ordinal)
                .ToArray();

            return NoeResult<IReadOnlyList<ResolvedSkillPin>>.Success(ordered);
        }
        finally
        {
            _mutationGate.Release();
        }
    }

    /// <summary>
    /// Returns all immutable pins locked for <paramref name="runId"/>.
    /// </summary>
    public ValueTask<IReadOnlyList<ResolvedSkillPin>> GetRunPinsAsync(RunId runId, CancellationToken ct = default) =>
        _store.GetRunPinsAsync(runId, ct);

    /// <summary>
    /// Verifies that a materialized skill directory matches <paramref name="expectedDigest"/> fail-closed.
    /// Rejects missing files, symlink escapes, added/removed files, and 1-byte drift/tampering.
    /// </summary>
    public ValueTask<NoeResult<SkillBundleDigest>> VerifyMaterializedSkillAsync(
        string skillDirectory,
        Sha256Digest expectedDigest,
        CancellationToken ct = default) =>
        _hasher.VerifyDirectoryDigestAsync(skillDirectory, expectedDigest, ct);

    /// <summary>
    /// Verifies a materialized skill directory against the immutable pin locked for <paramref name="runId"/> and <paramref name="skillId"/>.
    /// </summary>
    public async ValueTask<NoeResult<SkillBundleDigest>> VerifyMaterializedSkillForRunAsync(
        RunId runId,
        SkillId skillId,
        string skillDirectory,
        CancellationToken ct = default)
    {
        var pin = await _store.GetRunPinAsync(runId, skillId, ct).ConfigureAwait(false);
        if (pin is null)
        {
            return NoeResult<SkillBundleDigest>.Failure(
                NoeErrorCode.NotFound,
                $"No skill pin found for run '{runId}' and skill '{skillId}'.");
        }

        return await _hasher.VerifyDirectoryDigestAsync(skillDirectory, pin.Digest, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Produces a deterministic sandbox sync manifest from a provided set of skills.
    /// </summary>
    public SkillSyncManifest BuildSyncManifest(
        IEnumerable<SkillRecord> skills,
        string baseDirectory = SkillSyncManifestBuilder.DefaultSandboxSkillsRoot,
        RunId? runId = null) =>
        SkillSyncManifestBuilder.Build(skills, baseDirectory, runId);

    /// <summary>
    /// Produces a deterministic sandbox sync manifest from either a pinned run (<paramref name="runId"/> != null)
    /// or all currently active approved skills in the registry.
    /// </summary>
    public async ValueTask<SkillSyncManifest> BuildSyncManifestAsync(
        RunId? runId = null,
        ProjectId? projectId = null,
        string baseDirectory = SkillSyncManifestBuilder.DefaultSandboxSkillsRoot,
        CancellationToken ct = default)
    {
        if (runId is { } pinnedRunId)
        {
            var pins = await _store.GetRunPinsAsync(pinnedRunId, ct).ConfigureAwait(false);
            return SkillSyncManifestBuilder.BuildFromPins(pinnedRunId, pins, baseDirectory);
        }

        var active = await ListActiveAsync(projectId, ct).ConfigureAwait(false);
        return SkillSyncManifestBuilder.Build(active, baseDirectory, runId: null);
    }
}
