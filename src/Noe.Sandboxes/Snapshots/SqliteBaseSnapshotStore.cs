using System.Data.Common;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// SQLite-backed <see cref="IBaseSnapshotStore"/> compatible with <c>noe.db</c>'s <c>base_snapshots</c>
/// and <c>snapshot_dependencies</c> tables and <see cref="ISqliteWriteExecutor"/>, as well as standalone
/// SQLite file paths for isolated tests and CLI tooling.
/// </summary>
public sealed class SqliteBaseSnapshotStore : IBaseSnapshotStore, IAsyncDisposable, IDisposable
{
    private const string SchemaSql = """
        CREATE TABLE IF NOT EXISTS base_snapshots (
            snapshot_id                TEXT PRIMARY KEY,
            stamp_digest               TEXT NOT NULL,
            pool_name                  TEXT NOT NULL,
            mode                       TEXT NOT NULL,
            runtime_type               TEXT NOT NULL,
            region                     TEXT NOT NULL,
            architecture               TEXT NOT NULL,
            disk_gb                    INTEGER NOT NULL,
            stored_bytes               INTEGER NOT NULL,
            template_digest            TEXT NOT NULL,
            setup_script_digest        TEXT NOT NULL,
            noe_version                TEXT NOT NULL,
            cli_versions_json          TEXT NOT NULL,
            template_settings_json     TEXT,
            source_sandbox_external_id TEXT,
            external_snapshot_ref      TEXT,
            state                      TEXT NOT NULL,
            credential_free_verified   INTEGER NOT NULL,
            hygiene_passed             INTEGER NOT NULL,
            authority_term             INTEGER NOT NULL,
            created_at_ms              INTEGER NOT NULL,
            updated_at_ms              INTEGER NOT NULL,
            retired_at_ms              INTEGER
        );
        DROP INDEX IF EXISTS ux_base_snapshots_stamp_digest;
        CREATE UNIQUE INDEX IF NOT EXISTS ux_base_snapshots_pool_stamp_digest
            ON base_snapshots (pool_name, stamp_digest);
        CREATE UNIQUE INDEX IF NOT EXISTS ux_base_snapshots_pool_active
            ON base_snapshots (pool_name)
            WHERE state = 'active';
        CREATE INDEX IF NOT EXISTS ix_base_snapshots_pool_state ON base_snapshots (pool_name, state);

        CREATE TABLE IF NOT EXISTS snapshot_dependencies (
            snapshot_id    TEXT NOT NULL,
            dependent_kind TEXT NOT NULL,
            dependent_id   TEXT NOT NULL,
            authority_term INTEGER NOT NULL,
            created_at_ms  INTEGER NOT NULL,
            released_at_ms INTEGER,
            PRIMARY KEY (snapshot_id, dependent_kind, dependent_id)
        );
        """;

    private readonly ISqliteWriteExecutor? _writeExecutor;
    private readonly SqliteConnection? _ownedConnection;
    private readonly SemaphoreSlim _standaloneGate = new(1, 1);
    private bool _schemaInitialized;
    private bool _disposed;

    public SqliteBaseSnapshotStore(ISqliteWriteExecutor writeExecutor)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
    }

    public SqliteBaseSnapshotStore(string databasePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(databasePath);

        string fullPath = Path.GetFullPath(databasePath);
        string? directory = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(directory))
            Directory.CreateDirectory(directory);

        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = fullPath,
            Pooling = false,
            DefaultTimeout = 5
        }.ToString());
        connection.Open();

        using (var pragma = connection.CreateCommand())
        {
            pragma.CommandText = "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;";
            pragma.ExecuteNonQuery();
        }

        _ownedConnection = connection;
    }

    public ValueTask<BaseSnapshotRecord?> FindActiveByStampAsync(Sha256Digest stampDigest, CancellationToken ct) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT snapshot_id, stamp_digest, pool_name, mode, runtime_type, region, architecture,
                       disk_gb, stored_bytes, template_digest, setup_script_digest, noe_version,
                       cli_versions_json, template_settings_json, source_sandbox_external_id,
                       external_snapshot_ref, state, credential_free_verified, hygiene_passed,
                       authority_term, created_at_ms, updated_at_ms, retired_at_ms
                FROM base_snapshots
                WHERE stamp_digest = @stamp
                  AND state = 'active'
                  AND credential_free_verified = 1
                  AND hygiene_passed = 1
                ORDER BY created_at_ms DESC
                LIMIT 1;
                """;
            AddParam(cmd, "@stamp", stampDigest.Value);

            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            return await reader.ReadAsync(token).ConfigureAwait(false)
                ? ReadRecord(reader)
                : null;
        }, ct);

    public ValueTask<BaseSnapshotRecord?> FindActiveByStampAsync(string poolName, Sha256Digest stampDigest, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(poolName);

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT snapshot_id, stamp_digest, pool_name, mode, runtime_type, region, architecture,
                       disk_gb, stored_bytes, template_digest, setup_script_digest, noe_version,
                       cli_versions_json, template_settings_json, source_sandbox_external_id,
                       external_snapshot_ref, state, credential_free_verified, hygiene_passed,
                       authority_term, created_at_ms, updated_at_ms, retired_at_ms
                FROM base_snapshots
                WHERE pool_name = @pool
                  AND stamp_digest = @stamp
                  AND state = 'active'
                  AND credential_free_verified = 1
                  AND hygiene_passed = 1
                ORDER BY created_at_ms DESC
                LIMIT 1;
                """;
            AddParam(cmd, "@pool", poolName);
            AddParam(cmd, "@stamp", stampDigest.Value);

            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            return await reader.ReadAsync(token).ConfigureAwait(false)
                ? ReadRecord(reader)
                : null;
        }, ct);
    }

    public ValueTask<BaseSnapshotRecord?> GetByIdAsync(SnapshotId snapshotId, CancellationToken ct) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT snapshot_id, stamp_digest, pool_name, mode, runtime_type, region, architecture,
                       disk_gb, stored_bytes, template_digest, setup_script_digest, noe_version,
                       cli_versions_json, template_settings_json, source_sandbox_external_id,
                       external_snapshot_ref, state, credential_free_verified, hygiene_passed,
                       authority_term, created_at_ms, updated_at_ms, retired_at_ms
                FROM base_snapshots
                WHERE snapshot_id = @id;
                """;
            AddParam(cmd, "@id", snapshotId.Value);

            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            return await reader.ReadAsync(token).ConfigureAwait(false)
                ? ReadRecord(reader)
                : null;
        }, ct);

    public ValueTask<IReadOnlyList<BaseSnapshotRecord>> ListAsync(string? poolName, bool includeReaped, CancellationToken ct) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT snapshot_id, stamp_digest, pool_name, mode, runtime_type, region, architecture,
                       disk_gb, stored_bytes, template_digest, setup_script_digest, noe_version,
                       cli_versions_json, template_settings_json, source_sandbox_external_id,
                       external_snapshot_ref, state, credential_free_verified, hygiene_passed,
                       authority_term, created_at_ms, updated_at_ms, retired_at_ms
                FROM base_snapshots
                WHERE (@pool IS NULL OR pool_name = @pool)
                  AND (@includeReaped = 1 OR state <> 'reaped')
                ORDER BY created_at_ms DESC, snapshot_id DESC;
                """;
            AddParam(cmd, "@pool", (object?)poolName ?? DBNull.Value);
            AddParam(cmd, "@includeReaped", includeReaped ? 1 : 0);

            var list = new List<BaseSnapshotRecord>();
            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
                list.Add(ReadRecord(reader));

            return (IReadOnlyList<BaseSnapshotRecord>)list;
        }, ct);

    public async ValueTask SaveAsync(BaseSnapshotRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);

        await ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            await UpsertRecordAsync(conn, tx, record, token).ConfigureAwait(false);
            return true;
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask PromoteActiveAsync(BaseSnapshotRecord activeRecord, DateTimeOffset nowUtc, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(activeRecord);
        if (!activeRecord.Outcome.CredentialFreeVerified || !activeRecord.HygienePassed)
        {
            throw new InvalidOperationException(
                $"Cannot promote snapshot '{activeRecord.Outcome.SnapshotId.Value}' to Active without passing two-child hygiene verification (CredentialFreeVerified={activeRecord.Outcome.CredentialFreeVerified}, HygienePassed={activeRecord.HygienePassed}).");
        }

        DateTimeOffset utcNow = nowUtc.ToUniversalTime();

        await ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using (var supersedeCmd = conn.CreateCommand())
            {
                supersedeCmd.Transaction = tx;
                supersedeCmd.CommandText = """
                    UPDATE base_snapshots
                    SET state = 'superseded',
                        stamp_digest = CASE
                            WHEN instr(stamp_digest, '#') > 0 THEN stamp_digest
                            ELSE stamp_digest || '#' || snapshot_id
                        END,
                        updated_at_ms = @nowMs,
                        retired_at_ms = COALESCE(retired_at_ms, @nowMs)
                    WHERE pool_name = @pool
                      AND state = 'active'
                      AND snapshot_id <> @id;
                    """;
                AddParam(supersedeCmd, "@nowMs", utcNow.ToUnixTimeMilliseconds());
                AddParam(supersedeCmd, "@pool", activeRecord.PoolName);
                AddParam(supersedeCmd, "@id", activeRecord.Outcome.SnapshotId.Value);
                await supersedeCmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            }

            BaseSnapshotRecord promoted = activeRecord with
            {
                State = BaseSnapshotState.Active,
                UpdatedAtUtc = utcNow,
                RetiredAtUtc = null
            };
            await UpsertRecordAsync(conn, tx, promoted, token).ConfigureAwait(false);
            return true;
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask UpdateStateAsync(
        SnapshotId snapshotId,
        BaseSnapshotState newState,
        DateTimeOffset nowUtc,
        DateTimeOffset? retiredAtUtc = null,
        SnapshotHygieneReport? hygieneReport = null,
        CancellationToken ct = default)
    {
        DateTimeOffset utcNow = nowUtc.ToUniversalTime();

        await ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE base_snapshots
                SET state = @state,
                    stamp_digest = CASE
                        WHEN @archiveStamp = 1 AND instr(stamp_digest, '#') = 0 THEN stamp_digest || '#' || snapshot_id
                        ELSE stamp_digest
                    END,
                    updated_at_ms = @nowMs,
                    retired_at_ms = COALESCE(@retiredAtMs, retired_at_ms),
                    hygiene_passed = COALESCE(@hygienePassed, hygiene_passed),
                    credential_free_verified = CASE
                        WHEN @hygieneFailed = 1 THEN 0
                        ELSE credential_free_verified
                    END
                WHERE snapshot_id = @id;
                """;
            AddParam(cmd, "@state", FormatState(newState));
            AddParam(cmd, "@archiveStamp", newState != BaseSnapshotState.Active ? 1 : 0);
            AddParam(cmd, "@nowMs", utcNow.ToUnixTimeMilliseconds());
            AddParam(cmd, "@retiredAtMs", retiredAtUtc is { } r ? r.ToUniversalTime().ToUnixTimeMilliseconds() : DBNull.Value);
            AddParam(cmd, "@hygienePassed", hygieneReport is not null ? (hygieneReport.Passed ? 1 : 0) : DBNull.Value);
            AddParam(cmd, "@hygieneFailed", hygieneReport is { Passed: false } ? 1 : 0);
            AddParam(cmd, "@id", snapshotId.Value);
            await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            return true;
        }, ct).ConfigureAwait(false);
    }

    public ValueTask<bool> RecordHygieneVerificationAsync(
        SnapshotId snapshotId,
        BaseSnapshotState expectedState,
        SnapshotHygieneReport hygieneReport,
        DateTimeOffset nowUtc,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(hygieneReport);
        long nowMs = nowUtc.ToUniversalTime().ToUnixTimeMilliseconds();
        string expectedStateWire = FormatState(expectedState);

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;

            if (hygieneReport.Passed)
            {
                // R-REVPN M17: Update ONLY hygiene columns keyed on (snapshot_id, expected_state).
                // Never write or restore `state`, preventing resurrection of concurrently superseded/retired rows.
                cmd.CommandText = """
                    UPDATE base_snapshots
                    SET hygiene_passed = 1,
                        credential_free_verified = 1,
                        updated_at_ms = @nowMs
                    WHERE snapshot_id = @id
                      AND state = @expectedState;
                    """;
                AddParam(cmd, "@nowMs", nowMs);
                AddParam(cmd, "@id", snapshotId.Value);
                AddParam(cmd, "@expectedState", expectedStateWire);

                return await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false) > 0;
            }

            // Failed hygiene: transition building/active -> failed_hygiene ONLY if state still matches expectedState.
            // If concurrently superseded/deprecated/reaped, preserve current state while clearing verification flags.
            if (expectedState is BaseSnapshotState.Building or BaseSnapshotState.Active)
            {
                cmd.CommandText = """
                    UPDATE base_snapshots
                    SET state = 'failed_hygiene',
                        stamp_digest = CASE
                            WHEN instr(stamp_digest, '#') = 0 THEN stamp_digest || '#' || snapshot_id
                            ELSE stamp_digest
                        END,
                        retired_at_ms = COALESCE(retired_at_ms, @nowMs),
                        hygiene_passed = 0,
                        credential_free_verified = 0,
                        updated_at_ms = @nowMs
                    WHERE snapshot_id = @id
                      AND state = @expectedState;
                    """;
                AddParam(cmd, "@nowMs", nowMs);
                AddParam(cmd, "@id", snapshotId.Value);
                AddParam(cmd, "@expectedState", expectedStateWire);

                if (await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false) > 0)
                    return true;
            }

            await using var clearCmd = conn.CreateCommand();
            clearCmd.Transaction = tx;
            clearCmd.CommandText = """
                UPDATE base_snapshots
                SET hygiene_passed = 0,
                    credential_free_verified = 0,
                    updated_at_ms = @nowMs
                WHERE snapshot_id = @id;
                """;
            AddParam(clearCmd, "@nowMs", nowMs);
            AddParam(clearCmd, "@id", snapshotId.Value);
            await clearCmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            return false;
        }, ct);
    }

    public async ValueTask AddDependencyAsync(SnapshotDependency dependency, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(dependency);

        await ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO snapshot_dependencies (
                    snapshot_id, dependent_kind, dependent_id, authority_term, created_at_ms, released_at_ms
                ) VALUES (
                    @snapshotId, @kind, @dependentId, @term, @createdAtMs, @releasedAtMs
                )
                ON CONFLICT (snapshot_id, dependent_kind, dependent_id) DO UPDATE SET
                    authority_term = excluded.authority_term,
                    created_at_ms  = excluded.created_at_ms,
                    released_at_ms = excluded.released_at_ms;
                """;
            AddParam(cmd, "@snapshotId", dependency.SnapshotId.Value);
            AddParam(cmd, "@kind", dependency.DependentKind);
            AddParam(cmd, "@dependentId", dependency.DependentId);
            AddParam(cmd, "@term", dependency.AuthorityTerm.Value);
            AddParam(cmd, "@createdAtMs", dependency.CreatedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds());
            AddParam(cmd, "@releasedAtMs", dependency.ReleasedAtUtc is { } rel ? rel.ToUniversalTime().ToUnixTimeMilliseconds() : DBNull.Value);
            await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            return true;
        }, ct).ConfigureAwait(false);
    }

    public ValueTask<bool> ReleaseDependencyAsync(
        SnapshotId snapshotId,
        string dependentKind,
        string dependentId,
        DateTimeOffset releasedAtUtc,
        CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dependentKind);
        ArgumentException.ThrowIfNullOrWhiteSpace(dependentId);

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE snapshot_dependencies
                SET released_at_ms = @releasedAtMs
                WHERE snapshot_id = @snapshotId
                  AND dependent_kind = @kind
                  AND dependent_id = @dependentId
                  AND released_at_ms IS NULL;
                """;
            AddParam(cmd, "@releasedAtMs", releasedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds());
            AddParam(cmd, "@snapshotId", snapshotId.Value);
            AddParam(cmd, "@kind", dependentKind);
            AddParam(cmd, "@dependentId", dependentId);
            int affected = await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            return affected > 0;
        }, ct);
    }

    public ValueTask<IReadOnlyList<SnapshotDependency>> GetActiveDependenciesAsync(SnapshotId snapshotId, CancellationToken ct) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT snapshot_id, dependent_kind, dependent_id, authority_term, created_at_ms, released_at_ms
                FROM snapshot_dependencies
                WHERE snapshot_id = @snapshotId
                  AND released_at_ms IS NULL
                ORDER BY created_at_ms ASC;
                """;
            AddParam(cmd, "@snapshotId", snapshotId.Value);

            var list = new List<SnapshotDependency>();
            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                list.Add(new SnapshotDependency(
                    SnapshotId: new SnapshotId(reader.GetString(0)),
                    DependentKind: reader.GetString(1),
                    DependentId: reader.GetString(2),
                    CreatedAtUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(4)),
                    ReleasedAtUtc: reader.IsDBNull(5) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(5)),
                    AuthorityTerm: new AuthorityTerm(reader.GetInt64(3))));
            }

            return (IReadOnlyList<SnapshotDependency>)list;
        }, ct);

    public void Dispose()
    {
        if (_disposed)
            return;
        _disposed = true;
        _ownedConnection?.Dispose();
        _standaloneGate.Dispose();
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed)
            return;
        _disposed = true;
        if (_ownedConnection is not null)
            await _ownedConnection.DisposeAsync().ConfigureAwait(false);
        _standaloneGate.Dispose();
    }

    private static async ValueTask UpsertRecordAsync(
        DbConnection conn,
        DbTransaction tx,
        BaseSnapshotRecord record,
        CancellationToken ct)
    {
        // RMERGE-M10: Active rows own the exact immutable canonical stamp_digest so exact-digest lookup
        // never loses an active snapshot during a rebuild. Non-active rows (building/quarantined/failed_hygiene/
        // superseded/deprecated/reaped) are keyed by "{stampDigest}#{snapshotId}" so they never collide with or
        // mutate an active row under ux_base_snapshots_stamp_digest.
        string persistedStampDigest = record.State == BaseSnapshotState.Active
            ? record.Outcome.StampDigest.Value
            : $"{record.Outcome.StampDigest.Value}#{record.Outcome.SnapshotId.Value}";

        if (record.State == BaseSnapshotState.Active)
        {
            // Archive only non-active legacy rows in the SAME pool that may still occupy the bare stamp_digest slot;
            // never mutate rows in another pool or another active row outside PromoteActiveAsync's atomic supersession (R-REVPN M16).
            await using var archiveNonActive = conn.CreateCommand();
            archiveNonActive.Transaction = tx;
            archiveNonActive.CommandText = """
                UPDATE base_snapshots
                SET stamp_digest = stamp_digest || '#' || snapshot_id
                WHERE pool_name = @pool
                  AND stamp_digest = @stamp
                  AND snapshot_id <> @id
                  AND state <> 'active';
                """;
            AddParam(archiveNonActive, "@pool", record.PoolName);
            AddParam(archiveNonActive, "@stamp", record.Outcome.StampDigest.Value);
            AddParam(archiveNonActive, "@id", record.Outcome.SnapshotId.Value);
            await archiveNonActive.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        string cliVersionsJson = JsonSerializer.Serialize(record.Stamp.CliVersions, NoeJsonConventions.Options);
        string? templateSettingsJson = record.Stamp.TemplateSettings is { Count: > 0 }
            ? JsonSerializer.Serialize(record.Stamp.TemplateSettings, NoeJsonConventions.Options)
            : null;

        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO base_snapshots (
                snapshot_id, stamp_digest, pool_name, mode, runtime_type, region, architecture,
                disk_gb, stored_bytes, template_digest, setup_script_digest, noe_version,
                cli_versions_json, template_settings_json, source_sandbox_external_id,
                external_snapshot_ref, state, credential_free_verified, hygiene_passed,
                authority_term, created_at_ms, updated_at_ms, retired_at_ms
            ) VALUES (
                @snapshotId, @stampDigest, @poolName, @mode, @runtimeType, @region, @architecture,
                @diskGb, @storedBytes, @templateDigest, @setupScriptDigest, @noeVersion,
                @cliVersionsJson, @templateSettingsJson, @sourceExternalId,
                @externalRef, @state, @credentialFreeVerified, @hygienePassed,
                @authorityTerm, @createdAtMs, @updatedAtMs, @retiredAtMs
            )
            ON CONFLICT (snapshot_id) DO UPDATE SET
                stamp_digest               = excluded.stamp_digest,
                pool_name                  = excluded.pool_name,
                mode                       = excluded.mode,
                runtime_type               = excluded.runtime_type,
                region                     = excluded.region,
                architecture               = excluded.architecture,
                disk_gb                    = excluded.disk_gb,
                stored_bytes               = excluded.stored_bytes,
                template_digest            = excluded.template_digest,
                setup_script_digest        = excluded.setup_script_digest,
                noe_version                = excluded.noe_version,
                cli_versions_json          = excluded.cli_versions_json,
                template_settings_json     = excluded.template_settings_json,
                source_sandbox_external_id = excluded.source_sandbox_external_id,
                external_snapshot_ref      = excluded.external_snapshot_ref,
                state                      = excluded.state,
                credential_free_verified   = excluded.credential_free_verified,
                hygiene_passed             = excluded.hygiene_passed,
                authority_term             = excluded.authority_term,
                updated_at_ms              = excluded.updated_at_ms,
                retired_at_ms              = excluded.retired_at_ms;
            """;

        AddParam(cmd, "@snapshotId", record.Outcome.SnapshotId.Value);
        AddParam(cmd, "@stampDigest", persistedStampDigest);
        AddParam(cmd, "@poolName", record.PoolName);
        AddParam(cmd, "@mode", record.Outcome.Mode == SnapshotMode.Full ? "full" : "filesystem");
        AddParam(cmd, "@runtimeType", FormatRuntimeType(record.Outcome.RuntimeType));
        AddParam(cmd, "@region", record.Outcome.Region);
        AddParam(cmd, "@architecture", record.Stamp.Architecture);
        AddParam(cmd, "@diskGb", record.Outcome.DiskGb);
        AddParam(cmd, "@storedBytes", record.Outcome.StoredBytes);
        AddParam(cmd, "@templateDigest", record.Stamp.TemplateDigest.Value);
        AddParam(cmd, "@setupScriptDigest", record.Stamp.SetupScriptDigest.Value);
        AddParam(cmd, "@noeVersion", record.Stamp.NoeVersion);
        AddParam(cmd, "@cliVersionsJson", cliVersionsJson);
        AddParam(cmd, "@templateSettingsJson", (object?)templateSettingsJson ?? DBNull.Value);
        AddParam(cmd, "@sourceExternalId", record.Outcome.SourceSandboxExternalId.Value);
        AddParam(cmd, "@externalRef", (object?)record.Outcome.ExternalSnapshotRef ?? DBNull.Value);
        AddParam(cmd, "@state", FormatState(record.State));
        AddParam(cmd, "@credentialFreeVerified", record.Outcome.CredentialFreeVerified ? 1 : 0);
        AddParam(cmd, "@hygienePassed", record.HygienePassed ? 1 : 0);
        AddParam(cmd, "@authorityTerm", record.AuthorityTerm.Value);
        AddParam(cmd, "@createdAtMs", record.Outcome.CreatedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds());
        AddParam(cmd, "@updatedAtMs", record.UpdatedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds());
        AddParam(cmd, "@retiredAtMs", record.RetiredAtUtc is { } retired ? retired.ToUniversalTime().ToUnixTimeMilliseconds() : DBNull.Value);

        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static BaseSnapshotRecord ReadRecord(DbDataReader reader)
    {
        SnapshotId snapshotId = new(reader.GetString(0));
        string rawStamp = reader.GetString(1);
        int hashIdx = rawStamp.IndexOf('#');
        Sha256Digest stampDigest = new(hashIdx >= 0 ? rawStamp[..hashIdx] : rawStamp);
        string poolName = reader.GetString(2);
        SnapshotMode mode = string.Equals(reader.GetString(3), "full", StringComparison.OrdinalIgnoreCase)
            ? SnapshotMode.Full
            : SnapshotMode.Filesystem;
        SandboxPoolType runtimeType = ParseRuntimeType(reader.GetString(4));
        string region = reader.GetString(5);
        string architecture = reader.GetString(6);
        int diskGb = reader.GetInt32(7);
        long storedBytes = reader.GetInt64(8);
        Sha256Digest templateDigest = new(reader.GetString(9));
        Sha256Digest setupScriptDigest = new(reader.GetString(10));
        string noeVersion = reader.GetString(11);

        var cliVersions = JsonSerializer.Deserialize<Dictionary<string, string>>(reader.GetString(12), NoeJsonConventions.Options)
            ?? new Dictionary<string, string>(StringComparer.Ordinal);
        Dictionary<string, string>? templateSettings = reader.IsDBNull(13)
            ? null
            : JsonSerializer.Deserialize<Dictionary<string, string>>(reader.GetString(13), NoeJsonConventions.Options);

        SandboxExternalId sourceExternalId = reader.IsDBNull(14) || string.IsNullOrWhiteSpace(reader.GetString(14))
            ? SandboxExternalId.New()
            : new SandboxExternalId(reader.GetString(14));
        string? externalRef = reader.IsDBNull(15) ? null : reader.GetString(15);
        BaseSnapshotState state = ParseState(reader.GetString(16));
        bool credentialFreeVerified = reader.GetInt32(17) != 0;
        bool hygienePassed = reader.GetInt32(18) != 0;
        AuthorityTerm authorityTerm = new(reader.GetInt64(19));
        DateTimeOffset createdAtUtc = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(20));
        DateTimeOffset updatedAtUtc = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(21));
        DateTimeOffset? retiredAtUtc = reader.IsDBNull(22) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(22));

        var stamp = new SnapshotStamp(
            TemplateDigest: templateDigest,
            SetupScriptDigest: setupScriptDigest,
            NoeVersion: noeVersion,
            CliVersions: cliVersions,
            Region: region,
            RuntimeType: runtimeType,
            DiskGb: diskGb,
            Architecture: architecture,
            TemplateSettings: templateSettings);

        var outcome = new SnapshotOutcome(
            SnapshotId: snapshotId,
            SourceSandboxExternalId: sourceExternalId,
            Mode: mode,
            RuntimeType: runtimeType,
            Region: region,
            DiskGb: diskGb,
            StoredBytes: storedBytes,
            StampDigest: stampDigest,
            CredentialFreeVerified: credentialFreeVerified,
            CreatedAtUtc: createdAtUtc,
            ExternalSnapshotRef: externalRef);

        return new BaseSnapshotRecord(
            Outcome: outcome,
            PoolName: poolName,
            Stamp: stamp,
            State: state,
            HygienePassed: hygienePassed,
            UpdatedAtUtc: updatedAtUtc,
            RetiredAtUtc: retiredAtUtc,
            AuthorityTerm: authorityTerm);
    }

    private async ValueTask<T> ExecuteInTransactionAsync<T>(
        Func<DbConnection, DbTransaction, CancellationToken, ValueTask<T>> operation,
        CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);

        bool schemaRan = false;

        if (_writeExecutor is not null)
        {
            T result = await _writeExecutor.ExecuteAsync(
                async (unit, token) =>
                {
                    if (!Volatile.Read(ref _schemaInitialized))
                    {
                        await ExecuteSchemaDdl_NoLockAsync(unit.Connection, unit.Transaction, token).ConfigureAwait(false);
                        schemaRan = true;
                    }

                    return await operation(unit.Connection, unit.Transaction, token).ConfigureAwait(false);
                },
                ct).ConfigureAwait(false);

            if (schemaRan)
                Volatile.Write(ref _schemaInitialized, true);

            return result;
        }

        await _standaloneGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var tx = _ownedConnection!.BeginTransaction(deferred: false);
            if (!Volatile.Read(ref _schemaInitialized))
            {
                await ExecuteSchemaDdl_NoLockAsync(_ownedConnection, tx, ct).ConfigureAwait(false);
                schemaRan = true;
            }

            T result = await operation(_ownedConnection, tx, ct).ConfigureAwait(false);
            await tx.CommitAsync(ct).ConfigureAwait(false);

            if (schemaRan)
                Volatile.Write(ref _schemaInitialized, true);

            return result;
        }
        finally
        {
            _standaloneGate.Release();
        }
    }

    private static ValueTask EnsureSchema_NoLockAsync(DbConnection conn, DbTransaction tx, CancellationToken ct) =>
        ValueTask.CompletedTask;

    private static async ValueTask ExecuteSchemaDdl_NoLockAsync(DbConnection conn, DbTransaction tx, CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = SchemaSql;
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static void AddParam(DbCommand cmd, string name, object value)
    {
        var param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value;
        cmd.Parameters.Add(param);
    }

    private static string FormatRuntimeType(SandboxPoolType runtimeType) =>
        runtimeType switch
        {
            SandboxPoolType.Default => "default",
            SandboxPoolType.Vm => "vm",
            SandboxPoolType.Performance => "performance",
            _ => "default"
        };

    private static SandboxPoolType ParseRuntimeType(string? value) =>
        value?.Trim().ToLowerInvariant() switch
        {
            "vm" => SandboxPoolType.Vm,
            "performance" => SandboxPoolType.Performance,
            _ => SandboxPoolType.Default
        };

    private static string FormatState(BaseSnapshotState state) =>
        state switch
        {
            BaseSnapshotState.Building => "building",
            BaseSnapshotState.Active => "active",
            BaseSnapshotState.Superseded => "superseded",
            BaseSnapshotState.Quarantined => "quarantined",
            BaseSnapshotState.FailedHygiene => "failed_hygiene",
            BaseSnapshotState.Deprecated => "deprecated",
            BaseSnapshotState.ReapPending => "reap_pending",
            BaseSnapshotState.Reaped => "reaped",
            _ => "building"
        };

    private static BaseSnapshotState ParseState(string? value) =>
        value?.Trim().ToLowerInvariant() switch
        {
            "active" => BaseSnapshotState.Active,
            "superseded" => BaseSnapshotState.Superseded,
            "quarantined" => BaseSnapshotState.Quarantined,
            "failed_hygiene" => BaseSnapshotState.FailedHygiene,
            "deprecated" => BaseSnapshotState.Deprecated,
            "reap_pending" => BaseSnapshotState.ReapPending,
            "reaped" => BaseSnapshotState.Reaped,
            _ => BaseSnapshotState.Building
        };
}
