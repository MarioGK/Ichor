using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Provider.OpenCode.Probe;

namespace Noe.Provider.OpenCode.Lifecycle;

/// <summary>
/// Persisted ledger record describing a managed <c>opencode serve</c> process.
/// </summary>
public sealed record OpenCodeServerLedgerEntry(
    [property: JsonPropertyName("instanceKey")] string InstanceKey,
    [property: JsonPropertyName("pid")] int Pid,
    [property: JsonPropertyName("pidStartTimeUtc")] DateTimeOffset PidStartTimeUtc,
    [property: JsonPropertyName("baseUrl")] string BaseUrl,
    [property: JsonPropertyName("port")] int Port,
    [property: JsonPropertyName("generation")] OpenCodeGeneration Generation,
    [property: JsonPropertyName("version")] string Version,
    [property: JsonPropertyName("startedAt")] DateTimeOffset StartedAt,
    [property: JsonPropertyName("workingDirectory")] string WorkingDirectory,
    [property: JsonPropertyName("ownerPid")] int? OwnerPid = null,
    [property: JsonPropertyName("ownerPidStartTimeUtc")] DateTimeOffset? OwnerPidStartTimeUtc = null);

/// <summary>
/// Summary of a stale-PID and orphan cleanup pass on <see cref="OpenCodeServerLedger"/>.
/// </summary>
public sealed record OpenCodeLedgerCleanupResult(
    IReadOnlyList<OpenCodeServerLedgerEntry> ActiveEntries,
    IReadOnlyList<OpenCodeServerLedgerEntry> RemovedDeadEntries,
    IReadOnlyList<OpenCodeServerLedgerEntry> RemovedRecycledPidEntries,
    IReadOnlyList<OpenCodeServerLedgerEntry> TerminatedOrphanEntries);

/// <summary>
/// Tracks managed <c>opencode serve</c> instances atomically in a JSON ledger file using staged
/// temp-file renames, and cleans up stale dead-PID records while guarding against killing recycled PIDs
/// via PID start-time verification.
/// </summary>
public sealed class OpenCodeServerLedger : IDisposable
{
    private static readonly JsonSerializerOptions SerializerOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    private sealed class LedgerDocument
    {
        [JsonPropertyName("schemaVersion")]
        public int SchemaVersion { get; set; } = 1;

        [JsonPropertyName("entries")]
        public List<OpenCodeServerLedgerEntry> Entries { get; set; } = [];
    }

    private readonly string _ledgerFilePath;
    private readonly IProcessInspector _processInspector;
    private readonly TimeSpan _startTimeTolerance;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _gate = new(1, 1);

    public OpenCodeServerLedger(
        string ledgerFilePath,
        IProcessInspector? processInspector = null,
        TimeSpan? startTimeTolerance = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(ledgerFilePath);
        _ledgerFilePath = Path.GetFullPath(ledgerFilePath);
        _processInspector = processInspector ?? SystemProcessInspector.Shared;
        _startTimeTolerance = startTimeTolerance ?? TimeSpan.FromSeconds(1);
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public string LedgerFilePath => _ledgerFilePath;

    /// <summary>
    /// Reads all currently recorded ledger entries.
    /// </summary>
    public async Task<IReadOnlyList<OpenCodeServerLedgerEntry>> ReadAllAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var document = await ReadDocumentUnlockedAsync(cancellationToken).ConfigureAwait(false);
            return document.Entries.AsReadOnly();
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>
    /// Atomically records or updates an entry keyed by <see cref="OpenCodeServerLedgerEntry.InstanceKey"/>.
    /// </summary>
    public async Task RecordAsync(OpenCodeServerLedgerEntry entry, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(entry);
        ArgumentException.ThrowIfNullOrWhiteSpace(entry.InstanceKey);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var document = await ReadDocumentUnlockedAsync(cancellationToken).ConfigureAwait(false);
            var existingIndex = document.Entries.FindIndex(
                e => string.Equals(e.InstanceKey, entry.InstanceKey, StringComparison.Ordinal));
            if (existingIndex >= 0)
            {
                document.Entries[existingIndex] = entry;
            }
            else
            {
                document.Entries.Add(entry);
            }

            await WriteDocumentAtomicallyUnlockedAsync(document, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>
    /// Atomically removes an entry by <paramref name="instanceKey"/>.
    /// </summary>
    public async Task<bool> RemoveAsync(string instanceKey, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(instanceKey);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var document = await ReadDocumentUnlockedAsync(cancellationToken).ConfigureAwait(false);
            var removed = document.Entries.RemoveAll(
                e => string.Equals(e.InstanceKey, instanceKey, StringComparison.Ordinal)) > 0;
            if (removed)
            {
                await WriteDocumentAtomicallyUnlockedAsync(document, cancellationToken).ConfigureAwait(false);
            }

            return removed;
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>
    /// Audits all ledger entries against live OS processes, removing dead-PID records and stale
    /// recycled-PID records (never signaling a PID whose start time does not match). When
    /// <paramref name="terminateOrphans"/> is <c>true</c>, live entries whose recorded owner PID is
    /// no longer running are gracefully stopped (<c>SIGTERM</c> then <c>SIGKILL</c>) and removed.
    /// </summary>
    public async Task<OpenCodeLedgerCleanupResult> CleanupStaleAsync(
        bool terminateOrphans = false,
        TimeSpan? terminateGracePeriod = null,
        CancellationToken cancellationToken = default)
    {
        var gracePeriod = terminateGracePeriod ?? TimeSpan.FromSeconds(2);

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var document = await ReadDocumentUnlockedAsync(cancellationToken).ConfigureAwait(false);
            var active = new List<OpenCodeServerLedgerEntry>();
            var removedDead = new List<OpenCodeServerLedgerEntry>();
            var removedRecycled = new List<OpenCodeServerLedgerEntry>();
            var terminatedOrphans = new List<OpenCodeServerLedgerEntry>();

            foreach (var entry in document.Entries)
            {
                cancellationToken.ThrowIfCancellationRequested();

                var observed = _processInspector.Inspect(entry.Pid);
                if (observed is null || !observed.IsAlive || observed.IsZombie)
                {
                    removedDead.Add(entry);
                    continue;
                }

                if (!StartTimesMatch(observed.StartTimeUtc, entry.PidStartTimeUtc))
                {
                    // Recycled PID: NEVER kill it; only discard the stale ledger entry.
                    removedRecycled.Add(entry);
                    continue;
                }

                if (terminateOrphans && IsOwnerDead(entry))
                {
                    var terminated = await TerminateVerifiedProcessAsync(entry.Pid, entry.PidStartTimeUtc, gracePeriod, cancellationToken)
                        .ConfigureAwait(false);
                    if (terminated)
                    {
                        terminatedOrphans.Add(entry);
                        continue;
                    }
                }

                active.Add(entry);
            }

            var dirty = removedDead.Count > 0 || removedRecycled.Count > 0 || terminatedOrphans.Count > 0;
            if (dirty)
            {
                document.Entries = active;
                await WriteDocumentAtomicallyUnlockedAsync(document, cancellationToken).ConfigureAwait(false);
            }

            return new OpenCodeLedgerCleanupResult(
                ActiveEntries: active.AsReadOnly(),
                RemovedDeadEntries: removedDead.AsReadOnly(),
                RemovedRecycledPidEntries: removedRecycled.AsReadOnly(),
                TerminatedOrphanEntries: terminatedOrphans.AsReadOnly());
        }
        finally
        {
            _gate.Release();
        }
    }

    private bool IsOwnerDead(OpenCodeServerLedgerEntry entry)
    {
        if (entry.OwnerPid is not { } ownerPid || entry.OwnerPidStartTimeUtc is not { } ownerStartTimeUtc)
        {
            return false;
        }

        var ownerObserved = _processInspector.Inspect(ownerPid);
        if (ownerObserved is null || !ownerObserved.IsAlive || ownerObserved.IsZombie)
        {
            return true;
        }

        return !StartTimesMatch(ownerObserved.StartTimeUtc, ownerStartTimeUtc);
    }

    private async Task<bool> TerminateVerifiedProcessAsync(
        int pid,
        DateTimeOffset expectedStartTimeUtc,
        TimeSpan gracePeriod,
        CancellationToken cancellationToken)
    {
        // Re-verify start time immediately before signaling to minimize TOCTOU risk.
        var current = _processInspector.Inspect(pid);
        if (current is null || !current.IsAlive || current.IsZombie ||
            !StartTimesMatch(current.StartTimeUtc, expectedStartTimeUtc))
        {
            return true;
        }

        _processInspector.TrySignal(pid, ProcessSignal.Terminate);

        var deadline = _timeProvider.GetUtcNow() + (gracePeriod < TimeSpan.Zero ? TimeSpan.Zero : gracePeriod);
        var pollDelay = TimeSpan.FromMilliseconds(50);

        while (_timeProvider.GetUtcNow() < deadline)
        {
            var check = _processInspector.Inspect(pid);
            if (check is null || !check.IsAlive || check.IsZombie ||
                !StartTimesMatch(check.StartTimeUtc, expectedStartTimeUtc))
            {
                return true;
            }

            await Task.Delay(pollDelay, _timeProvider, cancellationToken).ConfigureAwait(false);
        }

        // Only escalate to SIGKILL if the exact same process (matching start time) is still alive.
        var finalCheck = _processInspector.Inspect(pid);
        if (finalCheck is not null && finalCheck.IsAlive && !finalCheck.IsZombie &&
            StartTimesMatch(finalCheck.StartTimeUtc, expectedStartTimeUtc))
        {
            _processInspector.TrySignal(pid, ProcessSignal.Kill);
            var afterKill = _processInspector.Inspect(pid);
            return afterKill is null || !afterKill.IsAlive || afterKill.IsZombie ||
                   !StartTimesMatch(afterKill.StartTimeUtc, expectedStartTimeUtc);
        }

        return true;
    }

    private bool StartTimesMatch(DateTimeOffset observedUtc, DateTimeOffset recordedUtc)
    {
        var delta = (observedUtc - recordedUtc).Duration();
        return delta <= _startTimeTolerance;
    }

    private async Task<LedgerDocument> ReadDocumentUnlockedAsync(CancellationToken cancellationToken)
    {
        if (!File.Exists(_ledgerFilePath))
        {
            return new LedgerDocument();
        }

        try
        {
            var json = await File.ReadAllTextAsync(_ledgerFilePath, Encoding.UTF8, cancellationToken)
                .ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(json))
            {
                return new LedgerDocument();
            }

            var doc = JsonSerializer.Deserialize<LedgerDocument>(json, SerializerOptions);
            return doc is { Entries: not null } ? doc : new LedgerDocument();
        }
        catch (JsonException)
        {
            return new LedgerDocument();
        }
        catch (FileNotFoundException)
        {
            return new LedgerDocument();
        }
    }

    private async Task WriteDocumentAtomicallyUnlockedAsync(
        LedgerDocument document,
        CancellationToken cancellationToken)
    {
        var directory = Path.GetDirectoryName(_ledgerFilePath);
        if (!string.IsNullOrEmpty(directory))
        {
            Directory.CreateDirectory(directory);
        }

        var tempFileName = $".{Path.GetFileName(_ledgerFilePath)}.{Guid.NewGuid():N}.tmp";
        var tempFilePath = string.IsNullOrEmpty(directory)
            ? tempFileName
            : Path.Combine(directory, tempFileName);

        var payload = JsonSerializer.SerializeToUtf8Bytes(document, SerializerOptions);

        try
        {
            await using (var fs = new FileStream(
                tempFilePath,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                bufferSize: 4096,
                FileOptions.Asynchronous | FileOptions.WriteThrough))
            {
                await fs.WriteAsync(payload, cancellationToken).ConfigureAwait(false);
                await fs.FlushAsync(cancellationToken).ConfigureAwait(false);
            }

            File.Move(tempFilePath, _ledgerFilePath, overwrite: true);
        }
        catch
        {
            try
            {
                if (File.Exists(tempFilePath))
                {
                    File.Delete(tempFilePath);
                }
            }
            catch (IOException)
            {
                // Best-effort cleanup of temp file.
            }

            throw;
        }
    }

    public void Dispose() => _gate.Dispose();
}
