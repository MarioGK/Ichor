using System.Data.Common;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Data;
using Noe.Data.Backup;

namespace Noe.Authority;

internal static class AuthorityQuarantine
{
    // The manual voter switch must never overwrite or remove a restore manifest.
    internal const string ManualMarker = "authority.quarantined";
    internal const string RestoreReason = RestoreQuarantineState.RestoredFromBackupReason;

    internal static bool IsClear(string value) =>
        value == "0" || string.Equals(value, "false", StringComparison.OrdinalIgnoreCase);

    internal static bool ReadDatabase(IWriteUnit unit) => ReadDatabase(unit.Connection, unit.Transaction);

    // A standalone voter may have a restored noe.db even without a registered SQLite writer.
    internal static bool ReadDatabase(string directory)
    {
        var path = Path.Combine(directory, NoeDataPaths.MainDatabase);
        if (!File.Exists(path))
            return false;
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path, Mode = SqliteOpenMode.ReadOnly, Pooling = false
        }.ToString());
        db.Open();
        return ReadDatabase(db, null);
    }

    private static bool ReadDatabase(DbConnection db, DbTransaction? transaction)
    {
        using var query = db.CreateCommand();
        query.Transaction = transaction;
        query.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='authority_local_state'";
        if (query.ExecuteScalar() is null)
            return false;
        query.CommandText = "SELECT value FROM authority_local_state WHERE key IN ('quarantined','restore_quarantined')";
        using var rows = query.ExecuteReader();
        while (rows.Read())
            if (!IsClear(rows.GetString(0)))
                return true;
        return false;
    }

    internal static bool ReadMarker(string? directory) => ReadManualMarker(directory) || ReadRestoreMarker(directory);

    internal static bool ReadManualMarker(string? directory) => !string.IsNullOrEmpty(directory) &&
        File.Exists(Path.Combine(directory, ManualMarker));

    internal static bool ReadRestoreMarker(string? directory)
    {
        if (string.IsNullOrEmpty(directory))
            return false;
        try
        {
            using var file = File.OpenRead(Path.Combine(directory, RestoreQuarantineState.QuarantineFileName));
            using var document = JsonDocument.Parse(file, new() { AllowDuplicateProperties = false });
            var root = document.RootElement;
            return root.ValueKind != JsonValueKind.Object ||
                !root.TryGetProperty("quarantined", out var flag) || flag.ValueKind != JsonValueKind.False ||
                (root.TryGetProperty("authorityClaimDisabled", out var claim) && claim.ValueKind != JsonValueKind.False) ||
                (root.TryGetProperty("externalEffectsDisabled", out var effects) && effects.ValueKind != JsonValueKind.False);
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
}
