using System.Data.Common;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Transactional SQLite-backed <see cref="IPlacementStore"/> that reads and writes active placement
/// reservations against <c>noe.db</c>'s <c>placement_reservations</c> table and an idempotently created
/// companion <c>placement_reservation_meta</c> table for idempotency keys, request fingerprints, decision
/// metadata, and linked budget lease IDs (§5.11, §10.9, S03, RMERGE-H13).
/// </summary>
public sealed class SqlitePlacementStore : IPlacementStore, IAsyncDisposable, IDisposable
{
    private const string SchemaSql = """
        CREATE TABLE IF NOT EXISTS placement_reservations (
            reservation_id            TEXT PRIMARY KEY,
            sandbox_id                TEXT,
            host_peer_id              TEXT,
            project_id                TEXT NOT NULL,
            thread_id                 TEXT NOT NULL,
            trust_group               TEXT NOT NULL,
            turn_slots                INTEGER NOT NULL,
            estimated_ram_mb          INTEGER NOT NULL,
            estimated_disk_growth_gib REAL NOT NULL,
            reserved_budget_usd       TEXT NOT NULL,
            state                     TEXT NOT NULL,
            authority_term            INTEGER NOT NULL,
            owner_epoch               INTEGER NOT NULL,
            created_at_ms             INTEGER NOT NULL,
            expires_at_ms             INTEGER NOT NULL,
            released_at_ms            INTEGER
        );
        CREATE INDEX IF NOT EXISTS ix_placement_reservations_expires_at
            ON placement_reservations (expires_at_ms);
        CREATE INDEX IF NOT EXISTS ix_placement_reservations_project_thread
            ON placement_reservations (project_id, thread_id);
        CREATE INDEX IF NOT EXISTS ix_placement_reservations_sandbox_state
            ON placement_reservations (sandbox_id, state);

        CREATE TABLE IF NOT EXISTS placement_reservation_meta (
            reservation_id        TEXT PRIMARY KEY,
            idempotency_key       TEXT NOT NULL,
            request_fingerprint   TEXT NOT NULL,
            candidate_kind        TEXT,
            pool_name             TEXT,
            runtime_type          TEXT NOT NULL,
            requires_wake         INTEGER NOT NULL,
            requires_provisioning INTEGER NOT NULL,
            reason                TEXT NOT NULL,
            budget_reservation_id TEXT
        );
        CREATE INDEX IF NOT EXISTS ix_placement_reservation_meta_idem
            ON placement_reservation_meta (idempotency_key);
        """;

    private const string SelectColumnsSql = """
        SELECT r.reservation_id,
               r.sandbox_id,
               r.host_peer_id,
               r.project_id,
               r.thread_id,
               r.trust_group,
               r.turn_slots,
               r.estimated_ram_mb,
               r.estimated_disk_growth_gib,
               r.reserved_budget_usd,
               r.state,
               r.authority_term,
               r.owner_epoch,
               r.created_at_ms,
               r.expires_at_ms,
               r.released_at_ms,
               m.idempotency_key,
               m.request_fingerprint,
               m.candidate_kind,
               m.pool_name,
               m.runtime_type,
               m.requires_wake,
               m.requires_provisioning,
               m.reason,
               m.budget_reservation_id
        FROM placement_reservations AS r
        LEFT JOIN placement_reservation_meta AS m
               ON m.reservation_id = r.reservation_id
        """;

    private readonly ISqliteWriteExecutor? _writeExecutor;
    private readonly SqliteConnection? _ownedConnection;
    private readonly SemaphoreSlim _atomicGate = new(1, 1);
    private readonly SemaphoreSlim _standaloneGate = new(1, 1);
    private bool _schemaInitialized;
    private bool _disposed;

    /// <summary>
    /// Creates a SQLite placement store integrated with <c>noe.db</c>'s <see cref="ISqliteWriteExecutor"/>.
    /// </summary>
    public SqlitePlacementStore(ISqliteWriteExecutor writeExecutor)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
    }

    /// <summary>
    /// Creates a standalone file-backed SQLite placement store (compatible with databases initialized via <c>NoeDbInitializer</c>).
    /// </summary>
    public SqlitePlacementStore(string databasePath)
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

    public async ValueTask<T> ExecuteAtomicAsync<T>(Func<CancellationToken, ValueTask<T>> operation, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(operation);
        ObjectDisposedException.ThrowIf(_disposed, this);

        await _atomicGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await operation(ct).ConfigureAwait(false);
        }
        finally
        {
            _atomicGate.Release();
        }
    }

    public ValueTask<IReadOnlyList<StoredPlacementReservation>> ReclaimExpiredAsync(DateTimeOffset nowUtc, CancellationToken ct)
    {
        DateTimeOffset utcNow = nowUtc.ToUniversalTime();
        long nowMs = utcNow.ToUnixTimeMilliseconds();

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            var expired = new List<StoredPlacementReservation>();
            await using (var selectCmd = conn.CreateCommand())
            {
                selectCmd.Transaction = tx;
                selectCmd.CommandText = SelectColumnsSql + """

                    WHERE r.state = 'active'
                      AND r.expires_at_ms <= @nowMs
                    ORDER BY r.created_at_ms ASC;
                    """;
                AddParam(selectCmd, "@nowMs", nowMs);

                await using var reader = await selectCmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    expired.Add(ReadRecord(reader) with
                    {
                        IsReleased = true,
                        ReleasedAtUtc = utcNow
                    });
                }
            }

            if (expired.Count == 0)
                return (IReadOnlyList<StoredPlacementReservation>)[];

            await using (var updateCmd = conn.CreateCommand())
            {
                updateCmd.Transaction = tx;
                updateCmd.CommandText = """
                    UPDATE placement_reservations
                    SET state = 'expired',
                        released_at_ms = @nowMs
                    WHERE state = 'active'
                      AND expires_at_ms <= @nowMs;
                    """;
                AddParam(updateCmd, "@nowMs", nowMs);
                await updateCmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            }

            return (IReadOnlyList<StoredPlacementReservation>)expired;
        }, ct);
    }

    public ValueTask<StoredPlacementReservation?> TryGetActiveByIdempotencyKeyAsync(
        string idempotencyKey,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(idempotencyKey);
        long nowMs = nowUtc.ToUniversalTime().ToUnixTimeMilliseconds();

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = SelectColumnsSql + """

                WHERE r.state = 'active'
                  AND r.expires_at_ms > @nowMs
                  AND (
                      m.idempotency_key = @idem
                      OR (
                          m.reservation_id IS NULL
                          AND ('place:' || r.project_id || ':' || r.thread_id || ':' || CAST(r.authority_term AS TEXT)) = @idem
                      )
                  )
                ORDER BY r.created_at_ms DESC
                LIMIT 1;
                """;
            AddParam(cmd, "@nowMs", nowMs);
            AddParam(cmd, "@idem", idempotencyKey);

            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            return await reader.ReadAsync(token).ConfigureAwait(false)
                ? ReadRecord(reader)
                : null;
        }, ct);
    }

    public ValueTask<StoredPlacementReservation?> TryGetByIdAsync(LeaseId reservationId, CancellationToken ct) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            return await ReadById_NoLockAsync(conn, tx, reservationId, token).ConfigureAwait(false);
        }, ct);

    public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveAsync(DateTimeOffset nowUtc, CancellationToken ct)
    {
        long nowMs = nowUtc.ToUniversalTime().ToUnixTimeMilliseconds();

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = SelectColumnsSql + """

                WHERE r.state = 'active'
                  AND r.expires_at_ms > @nowMs
                ORDER BY r.created_at_ms ASC;
                """;
            AddParam(cmd, "@nowMs", nowMs);

            var results = new List<StoredPlacementReservation>();
            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
                results.Add(ReadRecord(reader));

            return (IReadOnlyList<StoredPlacementReservation>)results;
        }, ct);
    }

    public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForSandboxAsync(
        SandboxId sandboxId,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        long nowMs = nowUtc.ToUniversalTime().ToUnixTimeMilliseconds();

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = SelectColumnsSql + """

                WHERE r.state = 'active'
                  AND r.expires_at_ms > @nowMs
                  AND r.sandbox_id = @sandboxId
                ORDER BY r.created_at_ms ASC;
                """;
            AddParam(cmd, "@nowMs", nowMs);
            AddParam(cmd, "@sandboxId", sandboxId.Value);

            var results = new List<StoredPlacementReservation>();
            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
                results.Add(ReadRecord(reader));

            return (IReadOnlyList<StoredPlacementReservation>)results;
        }, ct);
    }

    public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForHostAsync(
        PeerId hostPeerId,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        long nowMs = nowUtc.ToUniversalTime().ToUnixTimeMilliseconds();

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = SelectColumnsSql + """

                WHERE r.state = 'active'
                  AND r.expires_at_ms > @nowMs
                  AND r.host_peer_id = @hostPeerId
                ORDER BY r.created_at_ms ASC;
                """;
            AddParam(cmd, "@nowMs", nowMs);
            AddParam(cmd, "@hostPeerId", hostPeerId.Value);

            var results = new List<StoredPlacementReservation>();
            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
                results.Add(ReadRecord(reader));

            return (IReadOnlyList<StoredPlacementReservation>)results;
        }, ct);
    }

    public ValueTask<bool> TryCommitAsync(StoredPlacementReservation record, DateTimeOffset nowUtc, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        long nowMs = nowUtc.ToUniversalTime().ToUnixTimeMilliseconds();

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using (var existsIdCmd = conn.CreateCommand())
            {
                existsIdCmd.Transaction = tx;
                existsIdCmd.CommandText = "SELECT 1 FROM placement_reservations WHERE reservation_id = @id LIMIT 1;";
                AddParam(existsIdCmd, "@id", record.Reservation.ReservationId.Value);
                if (await existsIdCmd.ExecuteScalarAsync(token).ConfigureAwait(false) is not null)
                    return false;
            }

            await using (var existsIdemCmd = conn.CreateCommand())
            {
                existsIdemCmd.Transaction = tx;
                existsIdemCmd.CommandText = """
                    SELECT 1
                    FROM placement_reservations AS r
                    INNER JOIN placement_reservation_meta AS m
                            ON m.reservation_id = r.reservation_id
                    WHERE m.idempotency_key = @idem
                      AND r.state = 'active'
                      AND r.expires_at_ms > @nowMs
                    LIMIT 1;
                    """;
                AddParam(existsIdemCmd, "@idem", record.IdempotencyKey);
                AddParam(existsIdemCmd, "@nowMs", nowMs);
                if (await existsIdemCmd.ExecuteScalarAsync(token).ConfigureAwait(false) is not null)
                    return false;
            }

            SandboxReservation r = record.Reservation;

            // Transactional lifecycle guard (T19-H6): recheck sandbox state, generation, and active evacuation holds
            // inside the same SQLite write transaction before committing the reservation.
            if (r.SandboxId is { } targetSandboxId)
            {
                var lifecycleCheck = await SqlitePlacementLifecycleGuard
                    .VerifySandboxEligible_NoLockAsync(conn, tx, targetSandboxId, record.ExpectedSandboxGeneration, nowMs, token)
                    .ConfigureAwait(false);
                if (!lifecycleCheck.IsEligible)
                    return false;
            }

            // Transactional capacity & trust-group isolation revalidation (R-REVPN H3):
            // re-query active non-expired reservations for the chosen sandbox or BYO host inside the
            // BEGIN IMMEDIATE / ISqliteWriteExecutor transaction so concurrent store instances cannot overbook
            // or violate trust-group isolation.
            if (r.SandboxId is { } capacitySandboxId)
            {
                IReadOnlyList<SandboxReservation> freshActive = await ReadActiveReservationsForSandbox_NoLockAsync(
                    conn, tx, capacitySandboxId, nowMs, token).ConfigureAwait(false);
                if (!SandboxPlacementScorer.CanCommitAgainstActiveReservations(r, record.CommitConstraints, freshActive))
                    return false;
            }
            else if (r.HostPeerId is { } capacityHostPeerId)
            {
                IReadOnlyList<SandboxReservation> freshActive = await ReadActiveReservationsForHost_NoLockAsync(
                    conn, tx, capacityHostPeerId, nowMs, token).ConfigureAwait(false);
                if (!SandboxPlacementScorer.CanCommitAgainstActiveReservations(r, record.CommitConstraints, freshActive))
                    return false;
            }

            await using (var insertCmd = conn.CreateCommand())
            {
                insertCmd.Transaction = tx;
                insertCmd.CommandText = """
                    INSERT INTO placement_reservations (
                        reservation_id,
                        sandbox_id,
                        host_peer_id,
                        project_id,
                        thread_id,
                        trust_group,
                        turn_slots,
                        estimated_ram_mb,
                        estimated_disk_growth_gib,
                        reserved_budget_usd,
                        state,
                        authority_term,
                        owner_epoch,
                        created_at_ms,
                        expires_at_ms,
                        released_at_ms
                    ) VALUES (
                        @reservationId,
                        @sandboxId,
                        @hostPeerId,
                        @projectId,
                        @threadId,
                        @trustGroup,
                        @turnSlots,
                        @estimatedRamMb,
                        @estimatedDiskGrowthGiB,
                        @reservedBudgetUsd,
                        'active',
                        @authorityTerm,
                        @ownerEpoch,
                        @createdAtMs,
                        @expiresAtMs,
                        NULL
                    );
                    """;
                AddParam(insertCmd, "@reservationId", r.ReservationId.Value);
                AddParam(insertCmd, "@sandboxId", r.SandboxId?.Value);
                AddParam(insertCmd, "@hostPeerId", r.HostPeerId?.Value);
                AddParam(insertCmd, "@projectId", r.ProjectId.Value);
                AddParam(insertCmd, "@threadId", r.ThreadId.Value);
                AddParam(insertCmd, "@trustGroup", FormatTrustGroup(r.TrustGroup));
                AddParam(insertCmd, "@turnSlots", r.TurnSlots);
                AddParam(insertCmd, "@estimatedRamMb", r.EstimatedRamMb);
                AddParam(insertCmd, "@estimatedDiskGrowthGiB", r.EstimatedDiskGrowthGiB);
                AddParam(insertCmd, "@reservedBudgetUsd", FormatDecimal(r.ReservedBudgetUsd));
                AddParam(insertCmd, "@authorityTerm", r.AuthorityTerm.Value);
                AddParam(insertCmd, "@ownerEpoch", r.OwnerEpoch.Value);
                AddParam(insertCmd, "@createdAtMs", r.CreatedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds());
                AddParam(insertCmd, "@expiresAtMs", r.ExpiresAtUtc.ToUniversalTime().ToUnixTimeMilliseconds());
                await insertCmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            }

            await using (var metaCmd = conn.CreateCommand())
            {
                metaCmd.Transaction = tx;
                metaCmd.CommandText = """
                    INSERT INTO placement_reservation_meta (
                        reservation_id,
                        idempotency_key,
                        request_fingerprint,
                        candidate_kind,
                        pool_name,
                        runtime_type,
                        requires_wake,
                        requires_provisioning,
                        reason,
                        budget_reservation_id
                    ) VALUES (
                        @reservationId,
                        @idempotencyKey,
                        @requestFingerprint,
                        @candidateKind,
                        @poolName,
                        @runtimeType,
                        @requiresWake,
                        @requiresProvisioning,
                        @reason,
                        @budgetReservationId
                    );
                    """;
                AddParam(metaCmd, "@reservationId", r.ReservationId.Value);
                AddParam(metaCmd, "@idempotencyKey", record.IdempotencyKey);
                AddParam(metaCmd, "@requestFingerprint", record.RequestFingerprint);
                AddParam(metaCmd, "@candidateKind", record.Decision.CandidateKind?.ToString());
                AddParam(metaCmd, "@poolName", record.PoolName);
                AddParam(metaCmd, "@runtimeType", FormatRuntimeType(record.RuntimeType));
                AddParam(metaCmd, "@requiresWake", record.Decision.RequiresWake ? 1 : 0);
                AddParam(metaCmd, "@requiresProvisioning", record.Decision.RequiresProvisioning ? 1 : 0);
                AddParam(metaCmd, "@reason", record.Decision.Reason);
                AddParam(metaCmd, "@budgetReservationId", record.BudgetReservationId?.Value);
                await metaCmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            }

            return true;
        }, ct);
    }

    public ValueTask<StoredPlacementReservation?> ReleaseAsync(
        LeaseId reservationId,
        DateTimeOffset releasedAtUtc,
        CancellationToken ct)
    {
        DateTimeOffset utcReleasedAt = releasedAtUtc.ToUniversalTime();
        long releasedMs = utcReleasedAt.ToUnixTimeMilliseconds();

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            StoredPlacementReservation? existing = await ReadById_NoLockAsync(conn, tx, reservationId, token).ConfigureAwait(false);
            if (existing is null || existing.IsReleased)
                return null;

            bool wasActive = !existing.Reservation.IsExpired(utcReleasedAt);
            string targetState = wasActive ? "released" : "expired";

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE placement_reservations
                SET state = @state,
                    released_at_ms = @releasedAtMs
                WHERE reservation_id = @id
                  AND state = 'active';
                """;
            AddParam(cmd, "@state", targetState);
            AddParam(cmd, "@releasedAtMs", releasedMs);
            AddParam(cmd, "@id", reservationId.Value);
            int affected = await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);

            if (affected == 0 || !wasActive)
                return null;

            return existing with
            {
                IsReleased = true,
                ReleasedAtUtc = utcReleasedAt
            };
        }, ct);
    }

    public ValueTask<bool> ExtendAsync(
        LeaseId reservationId,
        TimeSpan additionalTtl,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        if (additionalTtl <= TimeSpan.Zero)
            return ValueTask.FromResult(false);

        DateTimeOffset utcNow = nowUtc.ToUniversalTime();
        long nowMs = utcNow.ToUnixTimeMilliseconds();

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            StoredPlacementReservation? existing = await ReadById_NoLockAsync(conn, tx, reservationId, token).ConfigureAwait(false);
            if (existing is null || !existing.IsActive(utcNow))
                return false;

            long expectedExpiresAtMs = existing.Reservation.ExpiresAtUtc.ToUniversalTime().ToUnixTimeMilliseconds();
            long newExpiresAtMs = (existing.Reservation.ExpiresAtUtc + additionalTtl).ToUniversalTime().ToUnixTimeMilliseconds();
            if (newExpiresAtMs <= expectedExpiresAtMs)
                return false;

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE placement_reservations
                SET expires_at_ms = @newExpiresAtMs
                WHERE reservation_id = @id
                  AND state = 'active'
                  AND expires_at_ms = @expectedExpiresAtMs
                  AND expires_at_ms > @nowMs;
                """;
            AddParam(cmd, "@newExpiresAtMs", newExpiresAtMs);
            AddParam(cmd, "@id", reservationId.Value);
            AddParam(cmd, "@expectedExpiresAtMs", expectedExpiresAtMs);
            AddParam(cmd, "@nowMs", nowMs);

            return await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false) > 0;
        }, ct);
    }

    public ValueTask<bool> TryExtendExactAsync(
        LeaseId reservationId,
        DateTimeOffset expectedExpiresAtUtc,
        DateTimeOffset newExpiresAtUtc,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        long expectedExpiresAtMs = expectedExpiresAtUtc.ToUniversalTime().ToUnixTimeMilliseconds();
        long newExpiresAtMs = newExpiresAtUtc.ToUniversalTime().ToUnixTimeMilliseconds();
        long nowMs = nowUtc.ToUniversalTime().ToUnixTimeMilliseconds();

        if (newExpiresAtMs <= expectedExpiresAtMs || expectedExpiresAtMs <= nowMs)
            return ValueTask.FromResult(false);

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE placement_reservations
                SET expires_at_ms = @newExpiresAtMs
                WHERE reservation_id = @id
                  AND state = 'active'
                  AND expires_at_ms = @expectedExpiresAtMs
                  AND expires_at_ms > @nowMs;
                """;
            AddParam(cmd, "@newExpiresAtMs", newExpiresAtMs);
            AddParam(cmd, "@id", reservationId.Value);
            AddParam(cmd, "@expectedExpiresAtMs", expectedExpiresAtMs);
            AddParam(cmd, "@nowMs", nowMs);

            return await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false) > 0;
        }, ct);
    }

    public void Dispose()
    {
        if (_disposed)
            return;

        _disposed = true;
        _ownedConnection?.Dispose();
        _standaloneGate.Dispose();
        _atomicGate.Dispose();
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed)
            return;

        _disposed = true;
        if (_ownedConnection is not null)
            await _ownedConnection.DisposeAsync().ConfigureAwait(false);
        _standaloneGate.Dispose();
        _atomicGate.Dispose();
    }

    private static async ValueTask<IReadOnlyList<SandboxReservation>> ReadActiveReservationsForSandbox_NoLockAsync(
        DbConnection conn,
        DbTransaction tx,
        SandboxId sandboxId,
        long nowMs,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = SelectColumnsSql + """

            WHERE r.state = 'active'
              AND r.expires_at_ms > @nowMs
              AND r.sandbox_id = @sandboxId
            ORDER BY r.created_at_ms ASC;
            """;
        AddParam(cmd, "@nowMs", nowMs);
        AddParam(cmd, "@sandboxId", sandboxId.Value);

        var results = new List<SandboxReservation>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
            results.Add(ReadRecord(reader).Reservation);

        return results;
    }

    private static async ValueTask<IReadOnlyList<SandboxReservation>> ReadActiveReservationsForHost_NoLockAsync(
        DbConnection conn,
        DbTransaction tx,
        PeerId hostPeerId,
        long nowMs,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = SelectColumnsSql + """

            WHERE r.state = 'active'
              AND r.expires_at_ms > @nowMs
              AND r.sandbox_id IS NULL
              AND r.host_peer_id = @hostPeerId
            ORDER BY r.created_at_ms ASC;
            """;
        AddParam(cmd, "@nowMs", nowMs);
        AddParam(cmd, "@hostPeerId", hostPeerId.Value);

        var results = new List<SandboxReservation>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
            results.Add(ReadRecord(reader).Reservation);

        return results;
    }

    private static async ValueTask<StoredPlacementReservation?> ReadById_NoLockAsync(
        DbConnection conn,
        DbTransaction tx,
        LeaseId reservationId,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = SelectColumnsSql + """

            WHERE r.reservation_id = @id
            LIMIT 1;
            """;
        AddParam(cmd, "@id", reservationId.Value);

        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        return await reader.ReadAsync(ct).ConfigureAwait(false)
            ? ReadRecord(reader)
            : null;
    }

    private static StoredPlacementReservation ReadRecord(DbDataReader reader)
    {
        LeaseId reservationId = new(reader.GetString(0));
        SandboxId? sandboxId = reader.IsDBNull(1) ? null : new SandboxId(reader.GetString(1));
        PeerId? hostPeerId = reader.IsDBNull(2) ? null : new PeerId(reader.GetString(2));
        ProjectId projectId = new(reader.GetString(3));
        ThreadId threadId = new(reader.GetString(4));
        TrustGroup trustGroup = ParseTrustGroup(reader.GetString(5));
        int turnSlots = reader.GetInt32(6);
        long estimatedRamMb = reader.GetInt64(7);
        double estimatedDiskGrowthGiB = reader.GetDouble(8);
        decimal reservedBudgetUsd = ReadDecimal(reader, 9);
        string state = reader.GetString(10);
        AuthorityTerm authorityTerm = new(reader.GetInt64(11));
        OwnerEpoch ownerEpoch = new(reader.GetInt64(12));
        DateTimeOffset createdAtUtc = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(13));
        DateTimeOffset expiresAtUtc = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(14));
        DateTimeOffset? releasedAtUtc = reader.IsDBNull(15) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(15));

        string idempotencyKey = reader.IsDBNull(16)
            ? $"place:{projectId.Value}:{threadId.Value}:{authorityTerm.Value.ToString(CultureInfo.InvariantCulture)}"
            : reader.GetString(16);
        string requestFingerprint = reader.IsDBNull(17) ? string.Empty : reader.GetString(17);
        PlacementCandidateKind? candidateKind = reader.IsDBNull(18)
            ? InferCandidateKind(sandboxId, hostPeerId)
            : ParseCandidateKind(reader.GetString(18), sandboxId, hostPeerId);
        string? poolName = reader.IsDBNull(19) ? null : reader.GetString(19);
        SandboxPoolType runtimeType = reader.IsDBNull(20) ? SandboxPoolType.Default : ParseRuntimeType(reader.GetString(20));
        bool requiresWake = !reader.IsDBNull(21) && reader.GetInt32(21) != 0;
        bool requiresProvisioning = reader.IsDBNull(22)
            ? sandboxId is null && hostPeerId is null
            : reader.GetInt32(22) != 0;
        string reason = reader.IsDBNull(23)
            ? "Recovered active placement reservation from SQLite."
            : reader.GetString(23);
        LeaseId? budgetReservationId = reader.IsDBNull(24) ? null : new LeaseId(reader.GetString(24));

        var reservation = new SandboxReservation(
            ReservationId: reservationId,
            SandboxId: sandboxId,
            HostPeerId: hostPeerId,
            ProjectId: projectId,
            ThreadId: threadId,
            TrustGroup: trustGroup,
            TurnSlots: turnSlots,
            EstimatedRamMb: estimatedRamMb,
            EstimatedDiskGrowthGiB: estimatedDiskGrowthGiB,
            ReservedBudgetUsd: reservedBudgetUsd,
            AuthorityTerm: authorityTerm,
            OwnerEpoch: ownerEpoch,
            CreatedAtUtc: createdAtUtc,
            ExpiresAtUtc: expiresAtUtc);

        var decision = new PlacementDecision(
            IsPlaced: true,
            CandidateKind: candidateKind,
            SandboxId: sandboxId,
            HostPeerId: hostPeerId,
            PoolName: poolName,
            RequiresWake: requiresWake,
            RequiresProvisioning: requiresProvisioning,
            Reservation: reservation,
            Reason: reason,
            DenialCode: null);

        bool isReleased = !string.Equals(state, "active", StringComparison.OrdinalIgnoreCase);

        return new StoredPlacementReservation(
            Reservation: reservation,
            IdempotencyKey: idempotencyKey,
            RequestFingerprint: requestFingerprint,
            Decision: decision,
            RuntimeType: runtimeType,
            PoolName: poolName,
            BudgetReservationId: budgetReservationId,
            IsReleased: isReleased,
            ReleasedAtUtc: releasedAtUtc);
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

            // R-REVPN M13: Mark schema initialized ONLY after the enclosing write transaction commits successfully.
            if (schemaRan)
                Volatile.Write(ref _schemaInitialized, true);

            return result;
        }

        await _standaloneGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            // R-REVPN H3: Use BEGIN IMMEDIATE (deferred: false) so concurrent SqlitePlacementStore instances
            // serialize write transactions cleanly via busy_timeout without read-to-write upgrade deadlocks.
            await using var tx = _ownedConnection!.BeginTransaction(deferred: false);
            if (!Volatile.Read(ref _schemaInitialized))
            {
                await ExecuteSchemaDdl_NoLockAsync(_ownedConnection, tx, ct).ConfigureAwait(false);
                schemaRan = true;
            }

            T result = await operation(_ownedConnection, tx, ct).ConfigureAwait(false);
            await tx.CommitAsync(ct).ConfigureAwait(false);

            // R-REVPN M13: Mark schema initialized ONLY after CommitAsync succeeds.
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

    private static void AddParam(DbCommand cmd, string name, object? value)
    {
        var param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(param);
    }

    private static string FormatDecimal(decimal value) => value.ToString("G", CultureInfo.InvariantCulture);

    private static decimal ReadDecimal(DbDataReader reader, int ordinal)
    {
        object raw = reader.GetValue(ordinal);
        return raw switch
        {
            decimal d => d,
            string s => decimal.Parse(s, NumberStyles.Number, CultureInfo.InvariantCulture),
            long l => l,
            int i => i,
            double dbl => Convert.ToDecimal(dbl, CultureInfo.InvariantCulture),
            _ => Convert.ToDecimal(raw, CultureInfo.InvariantCulture)
        };
    }

    private static string FormatTrustGroup(TrustGroup trustGroup) =>
        trustGroup switch
        {
            TrustGroup.Public => "public",
            TrustGroup.Sensitive => "sensitive",
            _ => "private"
        };

    private static TrustGroup ParseTrustGroup(string? value) =>
        value?.Trim().ToLowerInvariant() switch
        {
            "public" => TrustGroup.Public,
            "sensitive" => TrustGroup.Sensitive,
            _ => TrustGroup.Private
        };

    private static string FormatRuntimeType(SandboxPoolType runtimeType) =>
        runtimeType switch
        {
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

    private static PlacementCandidateKind InferCandidateKind(SandboxId? sandboxId, PeerId? hostPeerId) =>
        sandboxId is not null
            ? PlacementCandidateKind.AwakeSandboxWithRoom
            : hostPeerId is not null
                ? PlacementCandidateKind.AwakeByoHost
                : PlacementCandidateKind.NewSandbox;

    private static PlacementCandidateKind ParseCandidateKind(string? value, SandboxId? sandboxId, PeerId? hostPeerId) =>
        Enum.TryParse<PlacementCandidateKind>(value, ignoreCase: true, out var parsed)
            ? parsed
            : InferCandidateKind(sandboxId, hostPeerId);
}
