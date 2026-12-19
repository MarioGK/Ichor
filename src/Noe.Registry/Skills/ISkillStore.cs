using System.Text;
using System.Text.Json;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Registry.Mcp;

namespace Noe.Registry.Skills;

/// <summary>
/// Persistence abstraction for skill records, historical digest revisions, and immutable per-run skill pins.
/// </summary>
public interface ISkillStore
{
    ValueTask<SkillRecord?> GetByIdAsync(SkillId skillId, CancellationToken ct = default);

    ValueTask<SkillRecord?> GetRevisionAsync(SkillId skillId, Sha256Digest digest, CancellationToken ct = default);

    ValueTask<IReadOnlyList<SkillRecord>> ListAllAsync(CancellationToken ct = default);

    ValueTask UpsertSkillAsync(SkillRecord record, CancellationToken ct = default);

    ValueTask<ResolvedSkillPin?> GetRunPinAsync(RunId runId, SkillId skillId, CancellationToken ct = default);

    ValueTask<IReadOnlyList<ResolvedSkillPin>> GetRunPinsAsync(RunId runId, CancellationToken ct = default);

    ValueTask UpsertRunPinsAsync(IReadOnlyList<ResolvedSkillPin> pins, CancellationToken ct = default);
}

/// <summary>
/// Thread-safe in-memory implementation of <see cref="ISkillStore"/>.
/// </summary>
public sealed class InMemorySkillStore : ISkillStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<SkillId, SkillRecord> _skills = new();
    private readonly Dictionary<(SkillId SkillId, Sha256Digest Digest), SkillRecord> _revisions = new();
    private readonly Dictionary<RunId, Dictionary<SkillId, ResolvedSkillPin>> _runPins = new();

    public ValueTask<SkillRecord?> GetByIdAsync(SkillId skillId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(_skills.GetValueOrDefault(skillId));
        }
    }

    public ValueTask<SkillRecord?> GetRevisionAsync(SkillId skillId, Sha256Digest digest, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(_revisions.GetValueOrDefault((skillId, digest)));
        }
    }

    public ValueTask<IReadOnlyList<SkillRecord>> ListAllAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var result = _skills.Values
                .OrderBy(static s => s.Name, StringComparer.Ordinal)
                .ThenBy(static s => s.SkillId.Value, StringComparer.Ordinal)
                .ToArray();
            return ValueTask.FromResult<IReadOnlyList<SkillRecord>>(result);
        }
    }

    public ValueTask UpsertSkillAsync(SkillRecord record, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            _skills[record.SkillId] = record;
            _revisions[(record.SkillId, record.Digest)] = record;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> RejectAsync(SkillId id, Sha256Digest expected, DateTimeOffset now, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (!_skills.TryGetValue(id, out var row) || row.Digest != expected) return ValueTask.FromResult(false);
            _skills[id] = row with { ApprovalStatus = SkillApprovalStatus.Rejected, UpdatedAt = now };
            _revisions[(id, expected)] = _skills[id];
            return ValueTask.FromResult(true);
        }
    }

    public ValueTask<ResolvedSkillPin?> GetRunPinAsync(RunId runId, SkillId skillId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (_runPins.TryGetValue(runId, out var pins) && pins.TryGetValue(skillId, out var pin))
            {
                return ValueTask.FromResult<ResolvedSkillPin?>(pin);
            }

            return ValueTask.FromResult<ResolvedSkillPin?>(null);
        }
    }

    public ValueTask<IReadOnlyList<ResolvedSkillPin>> GetRunPinsAsync(RunId runId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (!_runPins.TryGetValue(runId, out var pins) || pins.Count == 0)
            {
                return ValueTask.FromResult<IReadOnlyList<ResolvedSkillPin>>([]);
            }

            var ordered = pins.Values
                .OrderBy(static p => p.Name, StringComparer.Ordinal)
                .ThenBy(static p => p.SkillId.Value, StringComparer.Ordinal)
                .ToArray();
            return ValueTask.FromResult<IReadOnlyList<ResolvedSkillPin>>(ordered);
        }
    }

    public ValueTask UpsertRunPinsAsync(IReadOnlyList<ResolvedSkillPin> pins, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(pins);
        ct.ThrowIfCancellationRequested();
        if (pins.Count == 0)
        {
            return ValueTask.CompletedTask;
        }

        lock (_gate)
        {
            foreach (var pin in pins)
            {
                if (!_runPins.TryGetValue(pin.RunId, out var runMap))
                {
                    runMap = new Dictionary<SkillId, ResolvedSkillPin>();
                    _runPins[pin.RunId] = runMap;
                }

                runMap[pin.SkillId] = pin;
            }
        }

        return ValueTask.CompletedTask;
    }
}

/// <summary>
/// Thread-safe, atomic JSON file-backed implementation of <see cref="ISkillStore"/>.
/// Writes via temp file + fsync + atomic rename so partial writes cannot corrupt registry state.
/// </summary>
public sealed class JsonFileSkillStore : ISkillStore
{
    private readonly string _filePath;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly Dictionary<SkillId, SkillRecord> _skills = new();
    private readonly Dictionary<(SkillId SkillId, Sha256Digest Digest), SkillRecord> _revisions = new();
    private readonly Dictionary<RunId, Dictionary<SkillId, ResolvedSkillPin>> _runPins = new();

    public JsonFileSkillStore(string filePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(filePath);
        _filePath = Path.GetFullPath(filePath);
    }

    public async ValueTask<SkillRecord?> GetByIdAsync(SkillId skillId, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            return _skills.GetValueOrDefault(skillId);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<SkillRecord?> GetRevisionAsync(SkillId skillId, Sha256Digest digest, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            return _revisions.GetValueOrDefault((skillId, digest));
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<IReadOnlyList<SkillRecord>> ListAllAsync(CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            return _skills.Values
                .OrderBy(static s => s.Name, StringComparer.Ordinal)
                .ThenBy(static s => s.SkillId.Value, StringComparer.Ordinal)
                .ToArray();
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask UpsertSkillAsync(SkillRecord record, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            _skills[record.SkillId] = record;
            _revisions[(record.SkillId, record.Digest)] = record;
            await PersistLockedAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    // Re-read under the file lock so removal cannot restore an older revision over a concurrent install.
    public async ValueTask<bool> RejectAsync(SkillId id, Sha256Digest expected, DateTimeOffset now, CancellationToken ct)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            if (!_skills.TryGetValue(id, out var row) || row.Digest != expected) return false;
            _skills[id] = row with { ApprovalStatus = SkillApprovalStatus.Rejected, UpdatedAt = now };
            _revisions[(id, expected)] = _skills[id];
            await PersistLockedAsync(ct).ConfigureAwait(false);
            return true;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<ResolvedSkillPin?> GetRunPinAsync(RunId runId, SkillId skillId, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            return _runPins.TryGetValue(runId, out var pins) && pins.TryGetValue(skillId, out var pin)
                ? pin
                : null;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<IReadOnlyList<ResolvedSkillPin>> GetRunPinsAsync(RunId runId, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            if (!_runPins.TryGetValue(runId, out var pins) || pins.Count == 0)
            {
                return [];
            }

            return pins.Values
                .OrderBy(static p => p.Name, StringComparer.Ordinal)
                .ThenBy(static p => p.SkillId.Value, StringComparer.Ordinal)
                .ToArray();
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask UpsertRunPinsAsync(IReadOnlyList<ResolvedSkillPin> pins, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(pins);
        if (pins.Count == 0)
        {
            return;
        }

        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            foreach (var pin in pins)
            {
                if (!_runPins.TryGetValue(pin.RunId, out var runMap))
                {
                    runMap = new Dictionary<SkillId, ResolvedSkillPin>();
                    _runPins[pin.RunId] = runMap;
                }

                runMap[pin.SkillId] = pin;
            }

            await PersistLockedAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    private async ValueTask ReloadLockedAsync(CancellationToken ct)
    {
        // A directory in place of the JSON file is a failed write target, not an empty registry.
        if (Directory.Exists(_filePath)) return;
        _skills.Clear();
        _revisions.Clear();
        _runPins.Clear();
        if (File.Exists(_filePath))
        {
            var json = await File.ReadAllTextAsync(_filePath, Encoding.UTF8, ct).ConfigureAwait(false);
            var snapshot = JsonSerializer.Deserialize<PersistedSkillStoreSnapshot>(json, NoeJsonConventions.Options)
                ?? throw new InvalidDataException($"Skill store file '{_filePath}' contained null JSON.");

            foreach (var skill in snapshot.Skills)
            {
                _skills[skill.SkillId] = skill;
                _revisions[(skill.SkillId, skill.Digest)] = skill;
            }

            foreach (var rev in snapshot.Revisions)
            {
                _revisions[(rev.SkillId, rev.Digest)] = rev;
            }

            foreach (var pin in snapshot.RunPins)
            {
                if (!_runPins.TryGetValue(pin.RunId, out var runMap))
                {
                    runMap = new Dictionary<SkillId, ResolvedSkillPin>();
                    _runPins[pin.RunId] = runMap;
                }

                runMap[pin.SkillId] = pin;
            }
        }
    }

    private async ValueTask PersistLockedAsync(CancellationToken ct)
    {
        var snapshot = new PersistedSkillStoreSnapshot(
            FormatVersion: 1,
            Skills: _skills.Values
                .OrderBy(static s => s.Name, StringComparer.Ordinal)
                .ThenBy(static s => s.SkillId.Value, StringComparer.Ordinal)
                .ToArray(),
            Revisions: _revisions.Values
                .OrderBy(static s => s.SkillId.Value, StringComparer.Ordinal)
                .ThenBy(static s => s.Digest.Value, StringComparer.Ordinal)
                .ToArray(),
            RunPins: _runPins.Values
                .SelectMany(static m => m.Values)
                .OrderBy(static p => p.RunId.Value, StringComparer.Ordinal)
                .ThenBy(static p => p.Name, StringComparer.Ordinal)
                .ThenBy(static p => p.SkillId.Value, StringComparer.Ordinal)
                .ToArray());

        var json = JsonSerializer.Serialize(snapshot, NoeJsonConventions.Options);
        var tempPath = $"{_filePath}.{Guid.NewGuid():N}.tmp";
        try
        {
            await using (var fs = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 8192, useAsync: true))
            {
                var bytes = Encoding.UTF8.GetBytes(json);
                await fs.WriteAsync(bytes, ct).ConfigureAwait(false);
                await fs.FlushAsync(ct).ConfigureAwait(false);
                fs.Flush(flushToDisk: true);
            }

            File.Move(tempPath, _filePath, overwrite: true);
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
                    // Best-effort cleanup of abandoned temp file.
                }
            }

            throw;
        }
    }

    private sealed record PersistedSkillStoreSnapshot(
        int FormatVersion,
        IReadOnlyList<SkillRecord> Skills,
        IReadOnlyList<SkillRecord> Revisions,
        IReadOnlyList<ResolvedSkillPin> RunPins);
}
