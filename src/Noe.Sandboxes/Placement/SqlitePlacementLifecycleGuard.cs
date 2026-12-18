using System.Data.Common;
using System.Text.Json;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Shared transactional SQLite lifecycle guard invoked inside placement commit transactions to prevent
/// placing work onto sandboxes that have transitioned to draining/deleting/deleted/quarantined, changed
/// generation, or acquired an active <see cref="HoldKind.Evacuation"/> hold (T19-H6).
/// </summary>
internal static class SqlitePlacementLifecycleGuard
{
    private static readonly string[] HoldTableNames = ["lifecycle_holds", "sandbox_holds"];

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
        // 1. Check sandboxes table (when present in the same SQLite DB and when the sandbox row exists)
        if (await TableExistsAsync(conn, tx, "sandboxes", ct).ConfigureAwait(false))
        {
            HashSet<string> sandboxColumns = await GetTableColumnsAsync(conn, tx, "sandboxes", ct).ConfigureAwait(false);
            bool hasMetadataJson = sandboxColumns.Contains("metadata_json");

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = hasMetadataJson
                ? "SELECT state, generation, metadata_json FROM sandboxes WHERE sandbox_id = @sandboxId LIMIT 1;"
                : "SELECT state, generation FROM sandboxes WHERE sandbox_id = @sandboxId LIMIT 1;";
            AddParam(cmd, "@sandboxId", sandboxId.Value);

            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                string rawState = reader.IsDBNull(0) ? string.Empty : reader.GetString(0);
                string normalizedState = rawState.Trim().ToLowerInvariant();
                long actualGeneration = reader.IsDBNull(1) ? 0L : reader.GetInt64(1);
                string? metadataJson = hasMetadataJson && !reader.IsDBNull(2) ? reader.GetString(2) : null;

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
        foreach (string holdTable in HoldTableNames)
        {
            if (!await TableExistsAsync(conn, tx, holdTable, ct).ConfigureAwait(false))
                continue;

            if (await HasActiveEvacuationHoldAsync(conn, tx, holdTable, sandboxId, nowMs, ct).ConfigureAwait(false))
            {
                return GuardResult.Rejected(
                    $"Sandbox '{sandboxId.Value}' has an active HoldKind.Evacuation hold in '{holdTable}'.");
            }
        }

        return GuardResult.Eligible;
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

    private static async ValueTask<bool> HasActiveEvacuationHoldAsync(
        DbConnection conn,
        DbTransaction tx,
        string tableName,
        SandboxId sandboxId,
        long nowMs,
        CancellationToken ct)
    {
        HashSet<string> cols = await GetTableColumnsAsync(conn, tx, tableName, ct).ConfigureAwait(false);
        if (!cols.Contains("sandbox_id") || !cols.Contains("kind"))
            return false;

        var conditions = new List<string>
        {
            "sandbox_id = @sandboxId",
            "(lower(kind) = 'evacuation' OR CAST(kind AS TEXT) = @evacuationEnumInt)"
        };

        if (cols.Contains("state"))
            conditions.Add("lower(state) = 'active'");

        if (cols.Contains("released_at_ms"))
            conditions.Add("released_at_ms IS NULL");

        if (cols.Contains("expires_at_ms"))
            conditions.Add("(expires_at_ms IS NULL OR expires_at_ms > @nowMs)");

        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"SELECT 1 FROM {tableName} WHERE {string.Join(" AND ", conditions)} LIMIT 1;";
        AddParam(cmd, "@sandboxId", sandboxId.Value);
        AddParam(cmd, "@evacuationEnumInt", ((int)HoldKind.Evacuation).ToString(System.Globalization.CultureInfo.InvariantCulture));
        if (cols.Contains("expires_at_ms"))
            AddParam(cmd, "@nowMs", nowMs);

        return await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false) is not null;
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

    private static void AddParam(DbCommand cmd, string name, object? value)
    {
        var param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(param);
    }
}
