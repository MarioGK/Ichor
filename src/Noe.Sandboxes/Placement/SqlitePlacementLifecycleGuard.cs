using System.Data.Common;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using static Noe.Sandboxes.SqliteSandboxStoreBase;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Shared transactional SQLite lifecycle guard invoked inside placement commit transactions to prevent
/// placing work onto sandboxes that have transitioned to draining/deleting/deleted/quarantined, changed
/// generation, or acquired an active <see cref="HoldKind.Evacuation"/> hold (T19-H6).
/// </summary>
internal static class SqlitePlacementLifecycleGuard
{
    private const int SqliteErrorCode = 1; // SQLITE_ERROR
    private static readonly string[] HoldTableNames = ["lifecycle_holds", "sandbox_holds"];
    private static readonly string EvacuationEnumText = ((int)HoldKind.Evacuation).ToString(CultureInfo.InvariantCulture);
    private static readonly int EvacuationEnumInt = (int)HoldKind.Evacuation;
    private static readonly ConditionalWeakTable<DbConnection, ConnectionSchemaCapabilities> SchemaCache = new();

    public readonly record struct GuardResult(bool IsEligible, string? RejectionReason)
    {
        public static GuardResult Eligible => new(true, null);
        public static GuardResult Rejected(string reason) => new(false, reason);
    }

    public static async ValueTask<GuardResult> VerifySandboxEligible_NoLockAsync(
        DbConnection conn,
        DbTransaction tx,
        SandboxId sandboxId,
        JournalGeneration? expectedGeneration,
        long nowMs,
        CancellationToken ct)
    {
        ConnectionSchemaCapabilities capabilities = await GetCapabilitiesAsync(
            conn, tx, forceRefresh: false, ct).ConfigureAwait(false);
        try
        {
            return await VerifyWithCapabilitiesAsync(
                conn, tx, capabilities, sandboxId, expectedGeneration, nowMs, ct).ConfigureAwait(false);
        }
        catch (SqliteException ex) when (ex.SqliteErrorCode == SqliteErrorCode)
        {
            SchemaCache.Remove(conn);
            capabilities = await GetCapabilitiesAsync(conn, tx, forceRefresh: true, ct).ConfigureAwait(false);
            return await VerifyWithCapabilitiesAsync(
                conn, tx, capabilities, sandboxId, expectedGeneration, nowMs, ct).ConfigureAwait(false);
        }
    }

    private static async ValueTask<GuardResult> VerifyWithCapabilitiesAsync(
        DbConnection conn,
        DbTransaction tx,
        ConnectionSchemaCapabilities capabilities,
        SandboxId sandboxId,
        JournalGeneration? expectedGeneration,
        long nowMs,
        CancellationToken ct)
    {
        // 1. Check sandboxes table (when present in the same SQLite DB and when the sandbox row exists)
        if (capabilities.SandboxesSelectSql is { } sandboxesSql)
        {
            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = sandboxesSql;
            AddParam(cmd, "@sandboxId", sandboxId.Value);

            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                string rawState = reader.IsDBNull(0) ? string.Empty : reader.GetString(0);
                string normalizedState = rawState.Trim().ToLowerInvariant();
                long actualGeneration = reader.IsDBNull(1) ? 0L : reader.GetInt64(1);
                string? metadataJson = capabilities.SandboxesHasMetadataJson && !reader.IsDBNull(2)
                    ? reader.GetString(2)
                    : null;

                if (IsDisallowedState(normalizedState))
                {
                    return GuardResult.Rejected(
                        $"Sandbox '{sandboxId.Value}' is in non-placeable lifecycle state '{rawState}'.");
                }

                if (HasEvacuatingOrQuarantinedMetadata(metadataJson))
                {
                    return GuardResult.Rejected(
                        $"Sandbox '{sandboxId.Value}' is marked evacuating or quarantined in metadata.");
                }

                if (expectedGeneration is { Value: > 0 } expected && actualGeneration != expected.Value)
                {
                    return GuardResult.Rejected(
                        $"Sandbox '{sandboxId.Value}' generation changed (expected {expected.Value}, actual {actualGeneration}).");
                }
            }
        }

        // 2. Check active HoldKind.Evacuation holds in lifecycle_holds and/or sandbox_holds when present
        foreach (HoldTableQuery holdQuery in capabilities.HoldTableQueries)
        {
            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = holdQuery.Sql;
            AddParam(cmd, "@sandboxId", sandboxId.Value);
            AddParam(cmd, "@evacuationEnumText", EvacuationEnumText);
            AddParam(cmd, "@evacuationEnumInt", EvacuationEnumInt);
            if (holdQuery.HasExpiresAtMs)
                AddParam(cmd, "@nowMs", nowMs);

            if (await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false) is not null)
            {
                return GuardResult.Rejected(
                    $"Sandbox '{sandboxId.Value}' has an active HoldKind.Evacuation hold in '{holdQuery.TableName}'.");
            }
        }

        return GuardResult.Eligible;
    }

    private static async ValueTask<ConnectionSchemaCapabilities> GetCapabilitiesAsync(
        DbConnection conn,
        DbTransaction tx,
        bool forceRefresh,
        CancellationToken ct)
    {
        long? currentSchemaVersion = await ReadSchemaVersionAsync(conn, tx, ct).ConfigureAwait(false);
        if (!forceRefresh &&
            currentSchemaVersion is { } version &&
            SchemaCache.TryGetValue(conn, out ConnectionSchemaCapabilities? cached) &&
            cached.SchemaVersion == version)
        {
            return cached;
        }

        string? sandboxesSql = null;
        bool sandboxesHasMetadataJson = false;

        if (await TableExistsAsync(conn, tx, "sandboxes", ct).ConfigureAwait(false))
        {
            HashSet<string> sandboxColumns = await GetTableColumnsAsync(conn, tx, "sandboxes", ct).ConfigureAwait(false);
            sandboxesHasMetadataJson = sandboxColumns.Contains("metadata_json");
            sandboxesSql = sandboxesHasMetadataJson
                ? "SELECT state, generation, metadata_json FROM sandboxes WHERE sandbox_id = @sandboxId LIMIT 1;"
                : "SELECT state, generation FROM sandboxes WHERE sandbox_id = @sandboxId LIMIT 1;";
        }

        List<HoldTableQuery>? holdQueries = null;
        foreach (string holdTable in HoldTableNames)
        {
            if (!await TableExistsAsync(conn, tx, holdTable, ct).ConfigureAwait(false))
                continue;

            HashSet<string> cols = await GetTableColumnsAsync(conn, tx, holdTable, ct).ConfigureAwait(false);
            if (!cols.Contains("sandbox_id") || !cols.Contains("kind"))
                continue;

            // Keep equality predicates on (sandbox_id, state) free of lower(...) so SQLite uses
            // ix_lifecycle_holds_sandbox_state (sandbox_id, state) directly.
            var conditions = new List<string>(5)
            {
                "sandbox_id = @sandboxId"
            };

            if (cols.Contains("state"))
                conditions.Add("state = 'active'");

            conditions.Add("kind IN ('Evacuation', 'evacuation', @evacuationEnumText, @evacuationEnumInt)");

            if (cols.Contains("released_at_ms"))
                conditions.Add("released_at_ms IS NULL");

            bool hasExpiresAtMs = cols.Contains("expires_at_ms");
            if (hasExpiresAtMs)
                conditions.Add("(expires_at_ms IS NULL OR expires_at_ms > @nowMs)");

            string sql = $"SELECT 1 FROM {holdTable} WHERE {string.Join(" AND ", conditions)} LIMIT 1;";
            holdQueries ??= new List<HoldTableQuery>(HoldTableNames.Length);
            holdQueries.Add(new HoldTableQuery(holdTable, sql, hasExpiresAtMs));
        }

        var capabilities = new ConnectionSchemaCapabilities(
            currentSchemaVersion ?? long.MinValue,
            sandboxesSql,
            sandboxesHasMetadataJson,
            holdQueries is null ? [] : holdQueries.ToArray());

        if (currentSchemaVersion.HasValue)
            SchemaCache.AddOrUpdate(conn, capabilities);

        return capabilities;
    }

    private static async ValueTask<long?> ReadSchemaVersionAsync(
        DbConnection conn,
        DbTransaction tx,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "PRAGMA schema_version;";
        object? scalar = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
        return scalar is null or DBNull
            ? null
            : scalar is long value
                ? value
                : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
    }

    private static bool IsDisallowedState(string normalizedState) =>
        normalizedState is "draining" or "deleting" or "deleted" or "quarantined" or "failed" or "stopping" or "stopped";

    private static bool HasEvacuatingOrQuarantinedMetadata(string? metadataJson)
    {
        if (string.IsNullOrWhiteSpace(metadataJson))
            return false;

        try
        {
            using var doc = JsonDocument.Parse(metadataJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
                return false;

            foreach (JsonProperty prop in doc.RootElement.EnumerateObject())
            {
                if (!string.Equals(prop.Name, "quarantined", StringComparison.OrdinalIgnoreCase) &&
                    !string.Equals(prop.Name, "evacuating", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                if (prop.Value.ValueKind == JsonValueKind.True)
                    return true;

                if (prop.Value.ValueKind == JsonValueKind.String)
                {
                    string? str = prop.Value.GetString()?.Trim();
                    if (string.Equals(str, "true", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(str, "1", StringComparison.Ordinal))
                    {
                        return true;
                    }
                }
            }
        }
        catch (JsonException)
        {
            // Ignore malformed metadata JSON; state and hold checks still apply.
        }

        return false;
    }

    private static async ValueTask<bool> TableExistsAsync(
        DbConnection conn,
        DbTransaction tx,
        string tableName,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = @name LIMIT 1;";
        AddParam(cmd, "@name", tableName);
        return await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false) is not null;
    }

    private static async ValueTask<HashSet<string>> GetTableColumnsAsync(
        DbConnection conn,
        DbTransaction tx,
        string tableName,
        CancellationToken ct)
    {
        var cols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"PRAGMA table_info({tableName});";
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            if (!reader.IsDBNull(1))
                cols.Add(reader.GetString(1));
        }

        return cols;
    }

    private sealed record HoldTableQuery(string TableName, string Sql, bool HasExpiresAtMs);

    private sealed class ConnectionSchemaCapabilities(
        long schemaVersion,
        string? sandboxesSelectSql,
        bool sandboxesHasMetadataJson,
        HoldTableQuery[] holdTableQueries)
    {
        public long SchemaVersion { get; } = schemaVersion;
        public string? SandboxesSelectSql { get; } = sandboxesSelectSql;
        public bool SandboxesHasMetadataJson { get; } = sandboxesHasMetadataJson;
        public HoldTableQuery[] HoldTableQueries { get; } = holdTableQueries;
    }
}
