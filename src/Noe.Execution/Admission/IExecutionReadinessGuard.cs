using System.Data.Common;
using System.Globalization;
using System.Text.Json;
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

    public bool TryGetCurrentTerm(IWriteUnit unit, out AuthorityTerm term)
    {
        ArgumentNullException.ThrowIfNull(unit);
        if (TryReadOpenAuthorityTerm(unit, out var openTerm))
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

        if (IsQuarantined(unit))
            return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.Quarantined, "Quarantined");

        if (!AreProjectionsReady(unit))
            return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.ProjectionsIncomplete, "ProjectionsIncomplete");

        if (HasTable(unit, "authority_terms"))
        {
            if (TryReadOpenAuthorityTerm(unit, out var openTerm))
            {
                if (openTerm != term)
                    return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.StaleTerm, "StaleTerm");
            }
            else if (HasAnyRow(unit, "authority_terms"))
            {
                return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.NotReady, "NoActiveAuthorityTerm");
            }
        }
        else if (authorityLog is QuorumAuthorityLog quorum && quorum.CurrentTerm != term)
        {
            return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.StaleTerm, "StaleTerm");
        }

        if (TryReadHighestObservedEpoch(unit, out var highest) && highest > term)
            return ExecutionReadinessResult.Blocked(ExecutionReadinessStatus.StaleTerm, "StaleTerm");

        return ExecutionReadinessResult.Ready;
    }

    private bool IsQuarantined(IWriteUnit unit)
    {
        if (authorityLog is AnchorAuthorityLog { IsQuarantined: true } or QuorumAuthorityLog { IsQuarantined: true })
            return true;

        if (ReadDatabaseQuarantine(unit))
            return true;

        string? directory = ResolveDataDirectory(unit);
        return ReadMarkerQuarantine(directory);
    }

    private bool AreProjectionsReady(IWriteUnit unit)
    {
        if (authorityLog is QuorumAuthorityLog { ProjectionsReady: false })
            return false;

        if (authorityLog is AnchorAuthorityLog { ProjectionsReady: false })
            return false;

        bool hasLocalState = HasTable(unit, "authority_local_state");
        bool hasLog = HasTable(unit, "authority_log");
        if (hasLocalState && hasLog)
        {
            long maxLogIndex = ReadMaxAuthorityLogIndex(unit);
            if (TryReadLocalStateValue(unit, "applied_projection_index", out var appliedText))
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

    private static bool ReadDatabaseQuarantine(IWriteUnit unit)
    {
        if (!HasTable(unit, "authority_local_state"))
            return false;

        if (HasColumn(unit, "authority_local_state", "quarantined"))
        {
            using var colQuery = SqliteCommandReceiptStore.Command(unit,
                "SELECT CAST(quarantined AS TEXT) FROM authority_local_state LIMIT 1");
            object? scalar = colQuery.ExecuteScalar();
            if (scalar is not null && (scalar is not string value || !IsQuarantineClear(value)))
                return true;
        }

        if (HasColumn(unit, "authority_local_state", "key") && HasColumn(unit, "authority_local_state", "value"))
        {
            using var kvQuery = SqliteCommandReceiptStore.Command(unit,
                "SELECT value FROM authority_local_state WHERE key IN ('quarantined', 'restore_quarantined')");
            using var reader = kvQuery.ExecuteReader();
            while (reader.Read())
            {
                if (reader.IsDBNull(0))
                    return true;
                string flag = Convert.ToString(reader.GetValue(0), CultureInfo.InvariantCulture) ?? string.Empty;
                if (!IsQuarantineClear(flag))
                    return true;
            }
        }

        return false;
    }

    private static bool TryReadOpenAuthorityTerm(IWriteUnit unit, out AuthorityTerm term)
    {
        term = default;
        if (!HasTable(unit, "authority_terms"))
            return false;

        using var query = SqliteCommandReceiptStore.Command(unit,
            "SELECT term FROM authority_terms WHERE ended_at_ms IS NULL ORDER BY term DESC LIMIT 1");
        if (query.ExecuteScalar() is long value)
        {
            term = new AuthorityTerm(value);
            return true;
        }
        return false;
    }

    private static bool TryReadHighestObservedEpoch(IWriteUnit unit, out AuthorityTerm highest)
    {
        highest = default;
        if (!TryReadLocalStateValue(unit, "highest_observed_epoch", out var raw))
            return false;
        if (AuthorityTerm.TryParse(raw, out var parsed))
        {
            highest = parsed;
            return true;
        }
        return false;
    }

    private static bool TryReadLocalStateValue(IWriteUnit unit, string key, out string value)
    {
        value = string.Empty;
        if (!HasTable(unit, "authority_local_state")
            || !HasColumn(unit, "authority_local_state", "key")
            || !HasColumn(unit, "authority_local_state", "value"))
        {
            return false;
        }

        using var query = SqliteCommandReceiptStore.Command(unit,
            "SELECT value FROM authority_local_state WHERE key = $key", ("$key", key));
        if (query.ExecuteScalar() is string raw)
        {
            value = raw;
            return true;
        }
        return false;
    }

    private static long ReadMaxAuthorityLogIndex(IWriteUnit unit)
    {
        using var query = SqliteCommandReceiptStore.Command(unit,
            "SELECT coalesce(max(log_index), 0) FROM authority_log");
        return query.ExecuteScalar() is long value ? value : 0;
    }

    private string? ResolveDataDirectory(IWriteUnit unit)
    {
        if (!string.IsNullOrEmpty(dataDirectory))
            return dataDirectory;

        string? dataSource = unit.Connection.DataSource;
        if (string.IsNullOrWhiteSpace(dataSource) || dataSource == ":memory:" || dataSource.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
            return null;

        try
        {
            return Path.GetDirectoryName(dataSource);
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    private static bool ReadMarkerQuarantine(string? directory)
    {
        if (string.IsNullOrEmpty(directory))
            return false;
        if (File.Exists(Path.Combine(directory, ManualQuarantineMarker)))
            return true;

        try
        {
            using var file = File.OpenRead(Path.Combine(directory, RestoreQuarantineState.QuarantineFileName));
            using var document = JsonDocument.Parse(file, new JsonDocumentOptions { AllowDuplicateProperties = false });
            var root = document.RootElement;
            return root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("quarantined", out var flag) || flag.ValueKind != JsonValueKind.False
                || (root.TryGetProperty("authorityClaimDisabled", out var claim) && claim.ValueKind != JsonValueKind.False)
                || (root.TryGetProperty("externalEffectsDisabled", out var effects) && effects.ValueKind != JsonValueKind.False);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            return false;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            return true;
        }
    }

    private static bool IsQuarantineClear(string value) =>
        value == "0" || string.Equals(value, "false", StringComparison.OrdinalIgnoreCase);

    internal static bool HasTable(IWriteUnit unit, string tableName)
    {
        using var query = SqliteCommandReceiptStore.Command(unit,
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $name LIMIT 1", ("$name", tableName));
        return query.ExecuteScalar() is not null;
    }

    internal static bool HasAnyRow(IWriteUnit unit, string tableName)
    {
        using var query = SqliteCommandReceiptStore.Command(unit, $"SELECT 1 FROM {tableName} LIMIT 1");
        return query.ExecuteScalar() is not null;
    }

    internal static bool HasColumn(IWriteUnit unit, string tableName, string columnName)
    {
        using var query = SqliteCommandReceiptStore.Command(unit,
            $"SELECT 1 FROM pragma_table_info('{tableName}') WHERE name = $col LIMIT 1", ("$col", columnName));
        return query.ExecuteScalar() is not null;
    }
}
