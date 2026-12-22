using System.Data.Common;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Authority.ModeA;
using Noe.Authority.ModeB;
using Noe.Data.Backup;
using Noe.Primitives;

namespace Noe.Execution.Admission;

/// <summary>Transactional execution readiness outcome evaluated inside the writer transaction.</summary>
public enum ExecutionReadinessStatus
{
    Ready,
    Quarantined,
    ProjectionsIncomplete,
    StaleTerm,
    NotReady,
}

/// <summary>Result of checking whether local execution may admit, dispatch, or complete commands.</summary>
public readonly record struct ExecutionReadinessResult(ExecutionReadinessStatus Status, string? Reason = null)
{
    public bool IsReady => Status == ExecutionReadinessStatus.Ready;

    public static ExecutionReadinessResult Ready { get; } = new(ExecutionReadinessStatus.Ready);

    public static ExecutionReadinessResult Blocked(ExecutionReadinessStatus status, string reason) =>
        status == ExecutionReadinessStatus.Ready
            ? throw new ArgumentException("Blocked readiness status cannot be Ready.", nameof(status))
            : new(status, reason);
}

/// <summary>
/// Transactional readiness and authority-term guard consulted inside the borrowed <see cref="IWriteUnit"/>
/// during command admission, dispatch, and completion. Implementations must never re-enter the SQLite writer.
/// </summary>
public interface IExecutionReadinessGuard
{
    /// <summary>
    /// Reads the authoritative term transactionally from <paramref name="unit"/> when available.
    /// Return <see langword="false"/> to fall back to the configured term callback.
    /// </summary>
    bool TryGetCurrentTerm(IWriteUnit unit, out AuthorityTerm term)
    {
        term = default;
        return false;
    }

    /// <summary>
    /// Evaluates whether <paramref name="threadId"/> may execute under <paramref name="term"/> inside
    /// <paramref name="unit"/>, observing restore quarantine, authority projection readiness, and same-batch
    /// term transitions without blocking legitimate offline execution by non-authority thread owners.
    /// </summary>
    ExecutionReadinessResult CheckReadiness(IWriteUnit unit, ThreadId threadId, AuthorityTerm term);
}

/// <summary>
/// Default SQLite-backed <see cref="IExecutionReadinessGuard"/>. Inspects <c>authority_local_state</c>,
/// <c>authority_log</c>, <c>authority_terms</c>, restore/manual quarantine marker files, and optional
/// <see cref="IAuthorityLog"/> state inside the caller's <see cref="IWriteUnit"/> without requiring the local
/// peer to currently hold cluster authority (preserving offline execution by non-authority thread owners).
/// </summary>
public sealed class SqliteExecutionReadinessGuard(
    IAuthorityLog? authorityLog = null,
    string? dataDirectory = null) : IExecutionReadinessGuard
{
    private const string ManualQuarantineMarker = "authority.quarantined";
    private const string CombinedLocalStateSql = """
        SELECT key, value FROM authority_local_state
        WHERE key IN ('quarantined', 'restore_quarantined', 'applied_projection_index', 'highest_observed_epoch')
        """;
    private const string CombinedAuthorityTermsSql = """
        SELECT
            (SELECT term FROM authority_terms WHERE ended_at_ms IS NULL ORDER BY term DESC LIMIT 1),
            EXISTS (SELECT 1 FROM authority_terms LIMIT 1)
        """;

    private static readonly ConditionalWeakTable<DbConnection, ConnectionSchemaCache> SchemaCaches = new();
    private readonly DirectoryMarkerCache? _explicitMarkerCache =
        !string.IsNullOrEmpty(dataDirectory) ? new DirectoryMarkerCache(dataDirectory) : null;

    public bool TryGetCurrentTerm(IWriteUnit unit, out AuthorityTerm term)
    {
        ArgumentNullException.ThrowIfNull(unit);
        var schema = GetAuthoritySchema(unit);
        if (schema.HasAuthorityTerms && TryReadOpenAuthorityTerm(unit, out var openTerm))
        {
            term = openTerm;
            return true;
        }

        if (authorityLog is QuorumAuthorityLog quorum)
        {
            term = quorum.CurrentTerm;
            return true;
        }

        term = default;
        return false;
    }

    public ExecutionReadinessResult CheckReadiness(IWriteUnit unit, ThreadId threadId, AuthorityTerm term)
    {
        ArgumentNullException.ThrowIfNull(unit);

        if (authorityLog is AnchorAuthorityLog { IsQuarantined: true } or QuorumAuthorityLog { IsQuarantined: true })
            return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.Quarantined, "Quarantined");

        var cache = GetConnectionCache(unit.Connection);
        var schema = cache.GetAuthoritySchema(unit);

        // Read all key/value entries from authority_local_state in a single query.
        LocalStateSnapshot localState = default;
        if (schema.HasAuthorityLocalState)
        {
            if (schema.HasLocalStateQuarantinedCol && ReadLegacyQuarantinedColumn(unit))
                return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.Quarantined, "Quarantined");

            if (schema.HasLocalStateKeyCol && schema.HasLocalStateValueCol)
            {
                localState = ReadLocalStateSnapshot(unit);
                if (localState.IsQuarantined)
                    return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.Quarantined, "Quarantined");
            }
        }

        var markerCache = _explicitMarkerCache ?? cache.GetOrResolveMarkerCache(unit.Connection);
        if (markerCache is not null && markerCache.IsQuarantined())
            return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.Quarantined, "Quarantined");

        if (!AreProjectionsReady(unit, schema, localState))
            return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.ProjectionsIncomplete, "ProjectionsIncomplete");

        if (schema.HasAuthorityTerms)
        {
            var (hasOpenTerm, openTerm, hasAnyRow) = ReadAuthorityTermsState(unit);
            if (hasOpenTerm)
            {
                if (openTerm != term)
                    return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.StaleTerm, "StaleTerm");
            }
            else if (hasAnyRow)
            {
                return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.NotReady, "NoActiveAuthorityTerm");
            }
        }
        else if (authorityLog is QuorumAuthorityLog quorum && quorum.CurrentTerm != term)
        {
            return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.StaleTerm, "StaleTerm");
        }

        if (localState.HighestObservedEpoch is { } highestRaw
            && AuthorityTerm.TryParse(highestRaw, out var highest)
            && highest > term)
        {
            return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.StaleTerm, "StaleTerm");
        }

        return ExecutionReadinessResult.Ready;
    }

    private bool AreProjectionsReady(IWriteUnit unit, AuthoritySchemaSnapshot schema, LocalStateSnapshot localState)
    {
        if (authorityLog is QuorumAuthorityLog { ProjectionsReady: false })
            return false;

        if (authorityLog is AnchorAuthorityLog { ProjectionsReady: false })
            return false;

        if (schema.HasAuthorityLocalState && schema.HasAuthorityLog)
        {
            long maxLogIndex = ReadMaxAuthorityLogIndex(unit);
            if (localState.AppliedProjectionIndex is { } appliedText)
            {
                if (!long.TryParse(appliedText, NumberStyles.Integer, CultureInfo.InvariantCulture, out long applied)
                    || applied < 0
                    || applied != maxLogIndex)
                {
                    return false;
                }
            }
            else if (maxLogIndex > 0)
            {
                return false;
            }
        }

        return true;
    }

    private static bool ReadLegacyQuarantinedColumn(IWriteUnit unit)
    {
        using var colQuery = SqliteCommandReceiptStore.Command(unit,
            "SELECT CAST(quarantined AS TEXT) FROM authority_local_state LIMIT 1");
        object? scalar = colQuery.ExecuteScalar();
        return scalar is not null && (scalar is not string value || !IsQuarantineClear(value));
    }

    private static LocalStateSnapshot ReadLocalStateSnapshot(IWriteUnit unit)
    {
        bool quarantined = false;
        string? appliedProjectionIndex = null;
        string? highestObservedEpoch = null;

        using var query = SqliteCommandReceiptStore.Command(unit, CombinedLocalStateSql);
        using var reader = query.ExecuteReader();
        while (reader.Read())
        {
            string key = reader.GetString(0);
            switch (key)
            {
                case "quarantined":
                case "restore_quarantined":
                    if (reader.IsDBNull(1))
                    {
                        quarantined = true;
                    }
                    else
                    {
                        string flag = Convert.ToString(reader.GetValue(1), CultureInfo.InvariantCulture) ?? string.Empty;
                        if (!IsQuarantineClear(flag))
                            quarantined = true;
                    }
                    break;
                case "applied_projection_index":
                    if (!reader.IsDBNull(1) && reader.GetValue(1) is string applied)
                        appliedProjectionIndex = applied;
                    break;
                case "highest_observed_epoch":
                    if (!reader.IsDBNull(1) && reader.GetValue(1) is string epoch)
                        highestObservedEpoch = epoch;
                    break;
            }
        }

        return new LocalStateSnapshot(quarantined, appliedProjectionIndex, highestObservedEpoch);
    }

    private static bool TryReadOpenAuthorityTerm(IWriteUnit unit, out AuthorityTerm term)
    {
        term = default;
        using var query = SqliteCommandReceiptStore.Command(unit,
            "SELECT term FROM authority_terms WHERE ended_at_ms IS NULL ORDER BY term DESC LIMIT 1");
        if (query.ExecuteScalar() is long value)
        {
            term = new AuthorityTerm(value);
            return true;
        }
        return false;
    }

    private static (bool HasOpenTerm, AuthorityTerm OpenTerm, bool HasAnyRow) ReadAuthorityTermsState(IWriteUnit unit)
    {
        using var query = SqliteCommandReceiptStore.Command(unit, CombinedAuthorityTermsSql);
        using var reader = query.ExecuteReader();
        if (!reader.Read())
            return (false, default, false);

        if (!reader.IsDBNull(0))
            return (true, new AuthorityTerm(reader.GetInt64(0)), true);

        bool hasAny = !reader.IsDBNull(1) && reader.GetInt64(1) != 0;
        return (false, default, hasAny);
    }

    private static long ReadMaxAuthorityLogIndex(IWriteUnit unit)
    {
        using var query = SqliteCommandReceiptStore.Command(unit,
            "SELECT coalesce(max(log_index), 0) FROM authority_log");
        return query.ExecuteScalar() is long value ? value : 0;
    }

    private static bool IsQuarantineClear(string value) =>
        value == "0" || string.Equals(value, "false", StringComparison.OrdinalIgnoreCase);

    private static ConnectionSchemaCache GetConnectionCache(DbConnection connection) =>
        SchemaCaches.GetValue(connection, static _ => new ConnectionSchemaCache());

    private static AuthoritySchemaSnapshot GetAuthoritySchema(IWriteUnit unit) =>
        GetConnectionCache(unit.Connection).GetAuthoritySchema(unit);

    internal static bool HasTable(IWriteUnit unit, string tableName) =>
        GetConnectionCache(unit.Connection).HasTable(unit, tableName);

    internal static bool HasAnyRow(IWriteUnit unit, string tableName)
    {
        using var query = SqliteCommandReceiptStore.Command(unit, $"SELECT 1 FROM {tableName} LIMIT 1");
        return query.ExecuteScalar() is not null;
    }

    internal static bool HasColumn(IWriteUnit unit, string tableName, string columnName) =>
        GetConnectionCache(unit.Connection).HasColumn(unit, tableName, columnName);

    private readonly record struct LocalStateSnapshot(
        bool IsQuarantined,
        string? AppliedProjectionIndex,
        string? HighestObservedEpoch);

    private readonly record struct AuthoritySchemaSnapshot(
        bool HasAuthorityLocalState,
        bool HasLocalStateQuarantinedCol,
        bool HasLocalStateKeyCol,
        bool HasLocalStateValueCol,
        bool HasAuthorityLog,
        bool HasAuthorityTerms);

    /// <summary>
    /// Per-connection schema table/column cache validated against SQLite's O(1) header
    /// <c>PRAGMA schema_version</c> so DDL changes (e.g. DROP/CREATE TABLE in tests)
    /// immediately invalidate stale entries while steady-state reads perform zero metadata queries.
    /// </summary>
    private sealed class ConnectionSchemaCache
    {
        private readonly Lock _gate = new();
        private readonly Dictionary<string, bool> _tables = new(StringComparer.Ordinal);
        private readonly Dictionary<(string Table, string Column), bool> _columns = new();
        private long _schemaVersion = long.MinValue;
        private bool _hasAuthoritySnapshot;
        private AuthoritySchemaSnapshot _authoritySnapshot;
        private bool _dataDirectoryResolved;
        private DirectoryMarkerCache? _markerCache;

        public DirectoryMarkerCache? GetOrResolveMarkerCache(DbConnection connection)
        {
            lock (_gate)
            {
                if (_dataDirectoryResolved)
                    return _markerCache;

                string? resolved = null;
                string? dataSource = connection.DataSource;
                if (!string.IsNullOrWhiteSpace(dataSource)
                    && dataSource != ":memory:"
                    && !dataSource.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
                {
                    try
                    {
                        resolved = Path.GetDirectoryName(dataSource);
                    }
                    catch (ArgumentException)
                    {
                        resolved = null;
                    }
                }

                _markerCache = !string.IsNullOrEmpty(resolved) ? new DirectoryMarkerCache(resolved) : null;
                _dataDirectoryResolved = true;
                return _markerCache;
            }
        }

        public AuthoritySchemaSnapshot GetAuthoritySchema(IWriteUnit unit)
        {
            lock (_gate)
            {
                EnsureSchemaVersionCurrentLocked(unit);
                if (_hasAuthoritySnapshot)
                    return _authoritySnapshot;

                bool hasLocalState = HasTableLocked(unit, "authority_local_state");
                bool hasQuarantinedCol = hasLocalState && HasColumnLocked(unit, "authority_local_state", "quarantined");
                bool hasKeyCol = hasLocalState && HasColumnLocked(unit, "authority_local_state", "key");
                bool hasValueCol = hasLocalState && HasColumnLocked(unit, "authority_local_state", "value");
                bool hasLog = HasTableLocked(unit, "authority_log");
                bool hasTerms = HasTableLocked(unit, "authority_terms");

                _authoritySnapshot = new AuthoritySchemaSnapshot(
                    hasLocalState, hasQuarantinedCol, hasKeyCol, hasValueCol, hasLog, hasTerms);
                _hasAuthoritySnapshot = true;
                return _authoritySnapshot;
            }
        }

        public bool HasTable(IWriteUnit unit, string tableName)
        {
            lock (_gate)
            {
                EnsureSchemaVersionCurrentLocked(unit);
                return HasTableLocked(unit, tableName);
            }
        }

        public bool HasColumn(IWriteUnit unit, string tableName, string columnName)
        {
            lock (_gate)
            {
                EnsureSchemaVersionCurrentLocked(unit);
                return HasColumnLocked(unit, tableName, columnName);
            }
        }

        private void EnsureSchemaVersionCurrentLocked(IWriteUnit unit)
        {
            if (unit.Connection is not SqliteConnection)
            {
                // Non-SQLite mock connections: do not assume schema_version pragma exists.
                _tables.Clear();
                _columns.Clear();
                _hasAuthoritySnapshot = false;
                return;
            }

            long version = ReadSchemaVersion(unit);
            if (version != _schemaVersion)
            {
                _tables.Clear();
                _columns.Clear();
                _hasAuthoritySnapshot = false;
                _schemaVersion = version;
            }
        }

        private bool HasTableLocked(IWriteUnit unit, string tableName)
        {
            if (_tables.TryGetValue(tableName, out bool exists))
                return exists;

            using var query = SqliteCommandReceiptStore.Command(unit,
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $name LIMIT 1", ("$name", tableName));
            exists = query.ExecuteScalar() is not null;
            _tables[tableName] = exists;
            return exists;
        }

        private bool HasColumnLocked(IWriteUnit unit, string tableName, string columnName)
        {
            var key = (tableName, columnName);
            if (_columns.TryGetValue(key, out bool exists))
                return exists;

            using var query = SqliteCommandReceiptStore.Command(unit,
                $"SELECT 1 FROM pragma_table_info('{tableName}') WHERE name = $col LIMIT 1", ("$col", columnName));
            exists = query.ExecuteScalar() is not null;
            _columns[key] = exists;
            return exists;
        }

        private static long ReadSchemaVersion(IWriteUnit unit)
        {
            using var query = SqliteCommandReceiptStore.Command(unit, "PRAGMA schema_version");
            object? scalar = query.ExecuteScalar();
            return scalar is long value ? value : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
        }
    }

    /// <summary>
    /// Caches pre-combined quarantine marker paths and parsed <c>restore-quarantine.json</c>
    /// state keyed by file existence, byte length, and last-write timestamp. Avoids
    /// <see cref="File.OpenRead"/> / <see cref="FileNotFoundException"/> on the hot path
    /// while reacting immediately whenever marker files are created, modified, or deleted.
    /// </summary>
    private sealed class DirectoryMarkerCache(string directory)
    {
        private static readonly TimeSpan CoarseMtimeGuard = TimeSpan.FromSeconds(2);

        private enum RestoreMarkerState
        {
            Missing,
            Quarantined,
            Cleared,
        }

        private readonly string _manualMarkerPath = Path.Combine(directory, ManualQuarantineMarker);
        private readonly string _restoreMarkerPath = Path.Combine(directory, RestoreQuarantineState.QuarantineFileName);
        private readonly Lock _gate = new();
        private bool _cachedExists;
        private long _cachedLength = -1;
        private long _cachedLastWriteTicks = long.MinValue;
        private bool _cachedQuarantined;

        public bool IsQuarantined()
        {
            if (File.Exists(_manualMarkerPath))
                return true;

            var info = new FileInfo(_restoreMarkerPath);
            if (!info.Exists)
            {
                InvalidateCache();
                return false;
            }

            long length;
            DateTime lastWriteTimeUtc;
            try
            {
                length = info.Length;
                lastWriteTimeUtc = info.LastWriteTimeUtc;
            }
            catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
            {
                InvalidateCache();
                return false;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                return true;
            }

            long lastWriteTicks = lastWriteTimeUtc.Ticks;
            lock (_gate)
            {
                if (_cachedExists && _cachedLength == length && _cachedLastWriteTicks == lastWriteTicks)
                    return _cachedQuarantined;
            }

            var state = ParseRestoreMarker(_restoreMarkerPath);
            if (state == RestoreMarkerState.Missing)
            {
                InvalidateCache();
                return false;
            }

            bool quarantined = state == RestoreMarkerState.Quarantined;
            if ((DateTime.UtcNow - lastWriteTimeUtc) >= CoarseMtimeGuard)
            {
                lock (_gate)
                {
                    _cachedExists = true;
                    _cachedLength = length;
                    _cachedLastWriteTicks = lastWriteTicks;
                    _cachedQuarantined = quarantined;
                }
            }
            else
            {
                InvalidateCache();
            }

            return quarantined;
        }

        private void InvalidateCache()
        {
            lock (_gate)
            {
                if (_cachedExists)
                {
                    _cachedExists = false;
                    _cachedLength = -1;
                    _cachedLastWriteTicks = long.MinValue;
                    _cachedQuarantined = false;
                }
            }
        }

        private static RestoreMarkerState ParseRestoreMarker(string path)
        {
            try
            {
                using var file = File.OpenRead(path);
                using var document = JsonDocument.Parse(file, new JsonDocumentOptions { AllowDuplicateProperties = false });
                var root = document.RootElement;
                bool isQuarantined = root.ValueKind != JsonValueKind.Object
                    || !root.TryGetProperty("quarantined", out var flag) || flag.ValueKind != JsonValueKind.False
                    || (root.TryGetProperty("authorityClaimDisabled", out var claim) && claim.ValueKind != JsonValueKind.False)
                    || (root.TryGetProperty("externalEffectsDisabled", out var effects) && effects.ValueKind != JsonValueKind.False);
                return isQuarantined ? RestoreMarkerState.Quarantined : RestoreMarkerState.Cleared;
            }
            catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
            {
                return RestoreMarkerState.Missing;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
            {
                return RestoreMarkerState.Quarantined;
            }
        }
    }
}
