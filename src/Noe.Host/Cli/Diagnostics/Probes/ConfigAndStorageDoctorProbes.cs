using System.Globalization;
using Microsoft.Data.Sqlite;
using Noe.Host.Config;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Check 1: Validates <c>noe.toml</c> loading and semantic invariants via <see cref="NoeConfigLoader"/> and <see cref="NoeConfigValidator"/>.</summary>
public sealed class ConfigSchemaDoctorProbe : INoeDoctorProbe
{
    public string Id => DoctorCheckIds.ConfigSchema;
    public string Category => "config";
    public string Title => "Configuration Schema & Invariants";
    public int Order => 1;

    public ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        IReadOnlyList<NoeConfigError> errors = context.ConfigLoadResult is not null
            ? context.ConfigLoadResult.Errors
            : NoeConfigValidator.Validate(context.Config, context.ConfigPath ?? NoePaths.ConfigFileName);

        var source = context.ConfigLoadResult?.SourcePath ?? context.ConfigPath ?? "defaults";
        var details = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["source"] = source,
            ["nodeName"] = context.Config.Node.Name,
            ["role"] = NoeTomlNames.NodeRole.Name(context.Config.Node.Role),
            ["authorityMode"] = NoeTomlNames.AuthorityMode.Name(context.Config.Authority.Mode),
            ["errorCount"] = errors.Count.ToString(CultureInfo.InvariantCulture),
        };

        if (errors.Count > 0)
        {
            for (var i = 0; i < Math.Min(errors.Count, 5); i++)
            {
                details[$"error[{i}]"] = errors[i].ToString();
            }

            return ValueTask.FromResult(new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"Configuration validation failed with {errors.Count} error(s): {errors[0]}",
                "Fix the reported keys in noe.toml and re-run 'noe doctor'.",
                0,
                details));
        }

        return ValueTask.FromResult(new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"Configuration valid ({source}; role={details["role"]}, authority={details["authorityMode"]}).",
            null,
            0,
            details));
    }
}

/// <summary>Check 2: Runs read-only <c>PRAGMA quick_check</c> on <c>noe.db</c> and optional <c>noe-stream.db</c>.</summary>
public sealed class SqliteIntegrityDoctorProbe : INoeDoctorProbe
{
    private const int SqliteInterruptErrorCode = 9;

    public string Id => DoctorCheckIds.SqliteIntegrity;
    public string Category => "storage";
    public string Title => "SQLite Database Integrity";
    public int Order => 2;

    public async ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        var mainPath = context.Paths.MainDatabase;
        var streamPath = context.Paths.StreamDatabase;
        var mainExists = File.Exists(mainPath);
        var streamExists = File.Exists(streamPath);

        if (!mainExists && !streamExists)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Skip,
                $"No SQLite databases found under '{context.Paths.Root}'.",
                null,
                0,
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["mainDb"] = "absent",
                    ["streamDb"] = "absent",
                });
        }

        var details = new Dictionary<string, string>(StringComparer.Ordinal);
        var failures = new List<string>();

        if (mainExists)
        {
            var (ok, message) = await CheckDatabaseReadOnlyAsync(mainPath, ct).ConfigureAwait(false);
            details["mainDb"] = ok ? "ok" : message;
            if (!ok)
            {
                failures.Add($"noe.db: {message}");
            }
        }
        else
        {
            details["mainDb"] = "absent";
        }

        if (streamExists)
        {
            var (ok, message) = await CheckDatabaseReadOnlyAsync(streamPath, ct).ConfigureAwait(false);
            details["streamDb"] = ok ? "ok" : message;
            if (!ok)
            {
                failures.Add($"noe-stream.db: {message}");
            }
        }
        else
        {
            details["streamDb"] = "absent";
        }

        if (failures.Count > 0)
        {
            return new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Fail,
                $"SQLite integrity check failed: {string.Join("; ", failures)}",
                "Stop Noe and run 'noe restore --from <verified-backup> --target <empty-dir>' to recover cleanly.",
                0,
                details);
        }

        var checkedList = mainExists && streamExists
            ? "noe.db and noe-stream.db"
            : mainExists ? "noe.db" : "noe-stream.db";

        return new DoctorCheckResult(
            Id,
            Category,
            Title,
            DoctorCheckStatus.Pass,
            $"Read-only PRAGMA quick_check passed for {checkedList}.",
            null,
            0,
            details);
    }

    private static async ValueTask<(bool Ok, string Message)> CheckDatabaseReadOnlyAsync(string path, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        try
        {
            var fullPath = Path.GetFullPath(path);
            var hasSidecar = File.Exists(fullPath + "-wal") || File.Exists(fullPath + "-shm");
            var dataSource = hasSidecar
                ? fullPath
                : $"{new Uri(fullPath).AbsoluteUri}?mode=ro&immutable=1";

            var cs = new SqliteConnectionStringBuilder
            {
                DataSource = dataSource,
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false,
                DefaultTimeout = 5,
            }.ToString();

            await using var conn = new SqliteConnection(cs);
            await conn.OpenAsync(ct).ConfigureAwait(false);

            using var interruptRegistration = ct.Register(static state =>
            {
                try
                {
                    var connection = (SqliteConnection)state!;
                    if (connection.Handle is { IsInvalid: false, IsClosed: false } handle)
                    {
                        SQLitePCL.raw.sqlite3_interrupt(handle);
                    }
                }
                catch
                {
                    // Best-effort interrupt during cancellation.
                }
            }, conn);

            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "PRAGMA quick_check;";

            var rows = new List<string>();
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                rows.Add(reader.GetString(0));
            }

            if (rows.Count == 1 && string.Equals(rows[0], "ok", StringComparison.OrdinalIgnoreCase))
            {
                return (true, "ok");
            }

            return (false, rows.Count == 0 ? "empty quick_check result" : string.Join("; ", rows));
        }
        catch (SqliteException ex) when (ex.SqliteErrorCode == SqliteInterruptErrorCode && ct.IsCancellationRequested)
        {
            throw new OperationCanceledException(ct);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex) when (ex is SqliteException or IOException or UnauthorizedAccessException)
        {
            return (false, ex.Message);
        }
    }
}
