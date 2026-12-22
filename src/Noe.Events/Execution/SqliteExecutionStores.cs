using System.Data.Common;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Data.Writers;
using Noe.Events.Replay;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using DurableCallResult = Noe.Contracts.Policy.CallResult;
using LedgerCallIdentity = Noe.Primitives.CallIdentity;
using LedgerValidation = Noe.Contracts.Policy.StoredValidation;

namespace Noe.Events.Execution;

/// <summary>
/// DDL of the durable event-execution tables on <c>noe.db</c>. Column names follow the D03 entity configurations
/// (<c>handlers</c>, <c>handler_versions</c>, <c>handler_runs</c>, <c>wait_subscriptions</c>) plus the execution
/// columns V03 needs (inline script source, pinned digests, attempt, persisted event, wait result).
/// </summary>
/// <remarks>
/// The host's EF Core migration (<c>InitialCreate</c>, run by <c>NoeDbInitializer</c> first) already creates these four
/// tables without V03's execution columns and without column defaults, so every <c>CREATE TABLE IF NOT EXISTS</c> here
/// is then a no-op (RNEW4-B1). <see cref="Apply"/> therefore reconciles: it creates missing tables, adds every missing
/// V03 column with a safe default (<see cref="UpgradeColumns"/>), then creates the indexes; and the stores pass every
/// <c>NOT NULL</c> column explicitly instead of relying on a default the migrated table lacks.
/// </remarks>
public static class DurableEventsSchemaSql
{
    public const string CreateTables = """
        CREATE TABLE IF NOT EXISTS handlers (
            handler_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            name TEXT NOT NULL,
            source TEXT NOT NULL,
            status TEXT NOT NULL,
            active_version_id TEXT,
            default_routing TEXT NOT NULL DEFAULT 'react',
            consecutive_failures INTEGER NOT NULL DEFAULT 0,
            granted_capabilities_json TEXT,
            authority_term INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            disabled_at_ms INTEGER
        ) STRICT;

        CREATE TABLE IF NOT EXISTS handler_versions (
            handler_version_id TEXT PRIMARY KEY,
            handler_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            name TEXT NOT NULL,
            version INTEGER NOT NULL,
            source TEXT NOT NULL,
            status TEXT NOT NULL,
            script_digest TEXT NOT NULL,
            script_cas_ref TEXT NOT NULL,
            transpiled_cas_ref TEXT,
            script_source TEXT NOT NULL,
            manifest_digest TEXT NOT NULL,
            subscribed_event_types_json TEXT NOT NULL,
            capabilities_json TEXT NOT NULL,
            filters_json TEXT NOT NULL,
            default_routing TEXT NOT NULL DEFAULT 'react',
            type_checked INTEGER NOT NULL DEFAULT 0,
            approved_by_user_id TEXT,
            authority_term INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            activated_at_ms INTEGER
        ) STRICT;

        CREATE TABLE IF NOT EXISTS handler_runs (
            handler_run_id TEXT PRIMARY KEY,
            handler_id TEXT NOT NULL,
            handler_version_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            status TEXT NOT NULL,
            authority_term INTEGER NOT NULL DEFAULT 0,
            deterministic_seed INTEGER NOT NULL DEFAULT 0,
            deterministic_clock_ms INTEGER NOT NULL,
            host_calls_used INTEGER NOT NULL DEFAULT 0,
            cpu_ms INTEGER NOT NULL DEFAULT 0,
            wall_ms INTEGER NOT NULL DEFAULT 0,
            response_bytes INTEGER NOT NULL DEFAULT 0,
            replayed INTEGER NOT NULL DEFAULT 0,
            error_code TEXT,
            error_message TEXT,
            started_at_ms INTEGER NOT NULL,
            completed_at_ms INTEGER,
            attempt INTEGER NOT NULL DEFAULT 0,
            handler_index INTEGER NOT NULL,
            event_type TEXT NOT NULL,
            event_json TEXT NOT NULL,
            subject TEXT NOT NULL,
            ordering_key TEXT NOT NULL,
            script_digest TEXT NOT NULL,
            manifest_digest TEXT NOT NULL,
            policy_digest TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS wait_subscriptions (
            wait_id TEXT PRIMARY KEY,
            wait_key TEXT NOT NULL,
            handler_run_id TEXT NOT NULL,
            handler_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            filters_json TEXT NOT NULL,
            step_key TEXT,
            item_key TEXT,
            call_identity TEXT,
            state TEXT NOT NULL CHECK (state IN ('waiting','matched','timed_out','cancelled')),
            matched_event_id TEXT,
            result_json TEXT,
            timeout_seconds INTEGER NOT NULL,
            authority_term INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL,
            resolved_at_ms INTEGER
        ) STRICT;
        """;

    public const string CreateIndexes = """
        CREATE UNIQUE INDEX IF NOT EXISTS ux_handlers_project_name ON handlers(project_id, name);

        CREATE UNIQUE INDEX IF NOT EXISTS ux_handler_versions_handler_version ON handler_versions(handler_id, version);
        CREATE INDEX IF NOT EXISTS ix_handler_versions_script_digest ON handler_versions(script_digest);
        CREATE INDEX IF NOT EXISTS ix_handler_versions_project ON handler_versions(project_id);

        CREATE INDEX IF NOT EXISTS ix_handler_runs_handler_started ON handler_runs(handler_id, started_at_ms);
        CREATE INDEX IF NOT EXISTS ix_handler_runs_event_id ON handler_runs(event_id);
        CREATE INDEX IF NOT EXISTS ix_handler_runs_status ON handler_runs(status);

        CREATE UNIQUE INDEX IF NOT EXISTS ux_wait_subscriptions_wait_key ON wait_subscriptions(wait_key);
        CREATE INDEX IF NOT EXISTS ix_wait_subscriptions_event_state ON wait_subscriptions(event_type, state);
        CREATE INDEX IF NOT EXISTS ix_wait_subscriptions_state_expires ON wait_subscriptions(state, expires_at_ms);
        CREATE INDEX IF NOT EXISTS ix_wait_subscriptions_handler_run_id ON wait_subscriptions(handler_run_id);
        """;

    /// <summary>The whole DDL for a fresh database; an existing (migrated) one needs <see cref="Apply"/>.</summary>
    public const string Create = CreateTables + "\n" + CreateIndexes;

    /// <summary>
    /// The V03 execution columns the EF Core <c>InitialCreate</c> tables lack, as <c>ALTER TABLE … ADD COLUMN</c>
    /// definitions. SQLite needs a non-null default to add a <c>NOT NULL</c> column to an existing table.
    /// </summary>
    public static IReadOnlyList<(string Table, string Column, string Definition)> UpgradeColumns { get; } =
    [
        ("handler_versions", "name", "TEXT NOT NULL DEFAULT ''"),
        ("handler_versions", "script_source", "TEXT NOT NULL DEFAULT ''"),
        ("handler_versions", "default_routing", "TEXT NOT NULL DEFAULT 'react'"),
        ("handler_versions", "updated_at_ms", "INTEGER NOT NULL DEFAULT 0"),
        ("handler_runs", "attempt", "INTEGER NOT NULL DEFAULT 0"),
        ("handler_runs", "handler_index", "INTEGER NOT NULL DEFAULT 0"),
        ("handler_runs", "event_type", "TEXT NOT NULL DEFAULT ''"),
        ("handler_runs", "event_json", "TEXT NOT NULL DEFAULT '{}'"),
        ("handler_runs", "subject", "TEXT NOT NULL DEFAULT ''"),
        ("handler_runs", "ordering_key", "TEXT NOT NULL DEFAULT ''"),
        ("handler_runs", "script_digest", "TEXT NOT NULL DEFAULT ''"),
        ("handler_runs", "manifest_digest", "TEXT NOT NULL DEFAULT ''"),
        ("handler_runs", "policy_digest", "TEXT NOT NULL DEFAULT ''"),
        ("handler_runs", "updated_at_ms", "INTEGER NOT NULL DEFAULT 0"),
        ("wait_subscriptions", "handler_id", "TEXT NOT NULL DEFAULT ''"),
        ("wait_subscriptions", "result_json", "TEXT"),
        ("wait_subscriptions", "timeout_seconds", "INTEGER NOT NULL DEFAULT 0"),
    ];

    /// <summary>
    /// Idempotently bring the tables to V03's shape on <paramref name="connection"/>: create missing tables, add missing
    /// columns, create indexes. Safe on a fresh database, on V03's own tables and on EF-migrated ones.
    /// </summary>
    public static void Apply(DbConnection connection, DbTransaction? transaction)
    {
        ArgumentNullException.ThrowIfNull(connection);
        Execute(connection, transaction, CreateTables);
        foreach (var group in UpgradeColumns.GroupBy(static c => c.Table, StringComparer.Ordinal))
        {
            var existing = Columns(connection, transaction, group.Key);
            foreach (var (table, column, definition) in group)
            {
                if (!existing.Contains(column))
                {
                    Execute(connection, transaction, $"ALTER TABLE {table} ADD COLUMN {column} {definition}");
                }
            }
        }

        Execute(connection, transaction, CreateIndexes);
    }

    private static HashSet<string> Columns(DbConnection connection, DbTransaction? transaction, string table)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = $"SELECT name FROM pragma_table_info('{table}')";
        using var reader = command.ExecuteReader();
        var columns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        while (reader.Read())
        {
            columns.Add(reader.GetString(0));
        }

        return columns;
    }

    private static void Execute(DbConnection connection, DbTransaction? transaction, string sql)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }
}

/// <summary>
/// Creates or reconciles the durable event-execution tables (idempotent); register after the <c>noe.db</c> writer. As a
/// hosted service it resolves the writer only when it starts (RNEW4-L12): resolving <see cref="ISqliteWriteExecutor"/>
/// opens the writer and takes <c>noe.db.lock</c>, which must wait for <c>NoeDbInitializer</c>, not happen whenever the
/// host constructs its hosted services.
/// </summary>
public sealed class DurableEventsSchemaInitializer : IHostedService
{
    private readonly Func<ISqliteWriteExecutor> _writer;

    public DurableEventsSchemaInitializer(ISqliteWriteExecutor writer)
    {
        ArgumentNullException.ThrowIfNull(writer);
        _writer = () => writer;
    }

    /// <summary>Resolve the writer through <paramref name="writer"/> on first use, not at construction.</summary>
    public DurableEventsSchemaInitializer(Func<ISqliteWriteExecutor> writer)
    {
        ArgumentNullException.ThrowIfNull(writer);
        _writer = writer;
    }

    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        await _writer().ExecuteAsync((unit, _) =>
        {
            DurableEventsSchemaSql.Apply(unit.Connection, unit.Transaction);
            return ValueTask.FromResult(true);
        }, ct).ConfigureAwait(false);
    }

    public Task StartAsync(CancellationToken cancellationToken) => InitializeAsync(cancellationToken).AsTask();

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}

/// <summary>SQLite <see cref="IHandlerRegistryStore"/> on the D04 writer (the registry's durable hook).</summary>
public sealed class SqliteHandlerRegistryStore(ISqliteWriteExecutor writer, TimeProvider? timeProvider = null) : IHandlerRegistryStore
{
    private const string Columns = """
        handler_version_id, handler_id, project_id, name, version, source, status, script_digest, script_source,
        manifest_digest, subscribed_event_types_json, capabilities_json, filters_json, default_routing, type_checked,
        created_at_ms, updated_at_ms
        """;

    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;

    public ValueTask RegisterVersionAsync(HandlerVersionRecord record, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        return Execute(unit =>
        {
            var existing = Read(unit, "WHERE handler_version_id = $id", ("$id", record.VersionId.Value)).FirstOrDefault();
            if (existing is not null)
            {
                if (existing.ScriptDigest != record.ScriptDigest || existing.ManifestDigest != record.ManifestDigest
                    || existing.HandlerId != record.HandlerId || !string.Equals(existing.ScriptSource, record.ScriptSource, StringComparison.Ordinal))
                {
                    throw new HandlerVersionImmutableException(record.VersionId);
                }

                return 0;
            }

            var created = record.CreatedAt.ToUnixTimeMilliseconds();
            var updated = record.UpdatedAt.ToUnixTimeMilliseconds();
            EnsureHandler(unit, record, created);

            // Every NOT NULL column is passed explicitly: an EF-migrated table has no column defaults (RNEW4-B1).
            using var insert = SqlUnit.Command(unit, """
                INSERT INTO handler_versions (handler_version_id, handler_id, project_id, name, version, source, status,
                    script_digest, script_cas_ref, script_source, manifest_digest, subscribed_event_types_json,
                    capabilities_json, filters_json, default_routing, type_checked, authority_term, created_at_ms, updated_at_ms)
                VALUES ($id, $handler, $project, $name, $version, $source, $status, $script, $cas, $text, $manifest,
                    $types, $caps, $filters, $routing, $checked, 0, $created, $updated)
                """, ("$id", record.VersionId.Value), ("$handler", record.HandlerId.Value), ("$project", record.ProjectId.Value),
                ("$name", record.Name), ("$version", record.Version), ("$source", SqlText.Source(record.Source)),
                ("$status", SqlText.HandlerStatus(record.Status)), ("$script", record.ScriptDigest.Value),
                ("$cas", "inline:sha256:" + record.ScriptDigest.Value), ("$text", record.ScriptSource),
                ("$manifest", record.ManifestDigest.Value), ("$types", SqlText.StringArray(record.SubscribedEventTypes)),
                ("$caps", SqlText.StringArray(record.Capabilities)), ("$filters", SqlText.Filters(record.Filters)),
                ("$routing", SqlText.Routing(record.DefaultRouting)), ("$checked", record.TypeChecked), ("$created", created), ("$updated", updated));
            insert.ExecuteNonQuery();
            return 1;
        }, ct).AsVoid();
    }

    /// <summary>
    /// Insert the version's <c>handlers</c> row once. Every NOT NULL column is passed explicitly (an EF-migrated table has
    /// no defaults), and a conflict on either uniqueness rule — the id, or <c>ux_handlers_project_name</c> — is a no-op
    /// checked afterwards: the same handler registering again keeps its row; another handler holding the project's name
    /// is a <see cref="HandlerNameConflictException"/> rather than a raw constraint failure (RNEW4-B1).
    /// </summary>
    private static void EnsureHandler(IWriteUnit unit, HandlerVersionRecord record, long createdAtMs)
    {
        using (var insert = SqlUnit.Command(unit, """
            INSERT INTO handlers (handler_id, project_id, name, source, status, active_version_id, default_routing,
                consecutive_failures, granted_capabilities_json, authority_term, created_at_ms, updated_at_ms, disabled_at_ms)
            VALUES ($handler, $project, $name, $source, 'draft', NULL, $routing, 0, NULL, 0, $now, $now, NULL)
            ON CONFLICT DO NOTHING
            """, ("$handler", record.HandlerId.Value), ("$project", record.ProjectId.Value), ("$name", record.Name),
            ("$source", SqlText.Source(record.Source)), ("$routing", SqlText.Routing(record.DefaultRouting)), ("$now", createdAtMs)))
        {
            if (insert.ExecuteNonQuery() == 1)
            {
                return;
            }
        }

        using (var own = SqlUnit.Command(unit, "SELECT 1 FROM handlers WHERE handler_id = $handler", ("$handler", record.HandlerId.Value)))
        {
            if (own.ExecuteScalar() is not null)
            {
                return;
            }
        }

        using var holder = SqlUnit.Command(unit, "SELECT handler_id FROM handlers WHERE project_id = $project AND name = $name",
            ("$project", record.ProjectId.Value), ("$name", record.Name));
        var existing = holder.ExecuteScalar() as string
            ?? throw new InvalidOperationException($"Handler '{record.HandlerId.Value}' could not be registered.");
        throw new HandlerNameConflictException(record.ProjectId, record.Name, record.HandlerId, new HandlerId(existing));
    }

    public ValueTask<HandlerVersionRecord?> GetVersionAsync(HandlerVersionId versionId, CancellationToken ct = default) =>
        Execute(unit => Read(unit, "WHERE handler_version_id = $id", ("$id", versionId.Value)).FirstOrDefault(), ct);

    public ValueTask<HandlerVersionRecord?> GetActiveVersionAsync(HandlerId handlerId, CancellationToken ct = default) =>
        Execute(unit => Read(unit, "WHERE handler_version_id = (SELECT active_version_id FROM handlers WHERE handler_id = $id)",
            ("$id", handlerId.Value)).FirstOrDefault(), ct);

    public ValueTask ActivateAsync(HandlerVersionId versionId, CancellationToken ct = default) =>
        Execute(unit =>
        {
            var now = _time.GetUtcNow().ToUnixTimeMilliseconds();
            using var version = SqlUnit.Command(unit, """
                UPDATE handler_versions SET status = 'active', activated_at_ms = $now, updated_at_ms = $now
                WHERE handler_version_id = $id RETURNING handler_id
                """, ("$id", versionId.Value), ("$now", now));
            var handlerId = version.ExecuteScalar() as string ?? throw new KeyNotFoundException($"Unknown handler version '{versionId.Value}'.");
            using var handler = SqlUnit.Command(unit, """
                UPDATE handlers SET active_version_id = $version, status = 'active', updated_at_ms = $now WHERE handler_id = $handler
                """, ("$version", versionId.Value), ("$handler", handlerId), ("$now", now));
            return handler.ExecuteNonQuery();
        }, ct).AsVoid();

    public ValueTask SetStatusAsync(HandlerVersionId versionId, EventHandlerStatus status, CancellationToken ct = default) =>
        Execute(unit =>
        {
            using var command = SqlUnit.Command(unit, """
                UPDATE handler_versions SET status = $status, updated_at_ms = $now WHERE handler_version_id = $id
                """, ("$id", versionId.Value), ("$status", SqlText.HandlerStatus(status)), ("$now", _time.GetUtcNow().ToUnixTimeMilliseconds()));
            return command.ExecuteNonQuery() == 1 ? 1 : throw new KeyNotFoundException($"Unknown handler version '{versionId.Value}'.");
        }, ct).AsVoid();

    public ValueTask<IReadOnlyList<HandlerVersionRecord>> ListVersionsAsync(ProjectId projectId, CancellationToken ct = default) =>
        Execute<IReadOnlyList<HandlerVersionRecord>>(unit => Read(unit, "WHERE project_id = $project ORDER BY handler_id, version",
            ("$project", projectId.Value)), ct);

    public ValueTask<IReadOnlyDictionary<HandlerId, HandlerVersionRecord>> ListActiveVersionsAsync(ProjectId projectId, CancellationToken ct = default) =>
        Execute<IReadOnlyDictionary<HandlerId, HandlerVersionRecord>>(unit =>
        {
            var list = Read(unit,
                "WHERE project_id = $project AND handler_version_id IN (SELECT active_version_id FROM handlers WHERE project_id = $project AND active_version_id IS NOT NULL)",
                ("$project", projectId.Value));
            var active = new Dictionary<HandlerId, HandlerVersionRecord>(list.Count);
            for (var i = 0; i < list.Count; i++)
            {
                active[list[i].HandlerId] = list[i];
            }

            return active;
        }, ct);

    private static List<HandlerVersionRecord> Read(IWriteUnit unit, string where, params ReadOnlySpan<(string Name, object? Value)> args)
    {
        using var command = SqlUnit.Command(unit, $"SELECT {Columns} FROM handler_versions {where}", args);
        using var reader = command.ExecuteReader();
        var list = new List<HandlerVersionRecord>();
        while (reader.Read())
        {
            list.Add(new HandlerVersionRecord
            {
                VersionId = new HandlerVersionId(reader.GetString(0)),
                HandlerId = new HandlerId(reader.GetString(1)),
                ProjectId = new ProjectId(reader.GetString(2)),
                Name = reader.GetString(3),
                Version = reader.GetInt32(4),
                Source = SqlText.ParseSource(reader.GetString(5)),
                Status = SqlText.ParseHandlerStatus(reader.GetString(6)),
                ScriptDigest = new Sha256Digest(reader.GetString(7)),
                ScriptSource = reader.GetString(8),
                ManifestDigest = new Sha256Digest(reader.GetString(9)),
                SubscribedEventTypes = SqlText.ParseStringArray(reader.GetString(10)),
                Capabilities = SqlText.ParseStringArray(reader.GetString(11)),
                Filters = SqlText.ParseFilters(reader.GetString(12)),
                DefaultRouting = SqlText.ParseRouting(reader.GetString(13)),
                TypeChecked = reader.GetInt64(14) != 0,
                CreatedAt = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(15)),
                UpdatedAt = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(16)),
            });
        }

        return list;
    }

    private ValueTask<T> Execute<T>(Func<IWriteUnit, T> operation, CancellationToken ct) => SqlUnit.Execute(writer, operation, ct);
}

/// <summary>SQLite <see cref="IHandlerRunStore"/> (<c>handler_runs</c>).</summary>
public sealed class SqliteHandlerRunStore(ISqliteWriteExecutor writer) : IHandlerRunStore
{
    private const string Columns = """
        handler_run_id, handler_id, handler_version_id, event_id, project_id, status, authority_term, deterministic_seed,
        deterministic_clock_ms, host_calls_used, cpu_ms, wall_ms, response_bytes, replayed, error_code, error_message,
        started_at_ms, completed_at_ms, attempt, handler_index, event_type, event_json, subject, ordering_key,
        script_digest, manifest_digest, policy_digest, updated_at_ms
        """;

    public ValueTask<bool> CreateAsync(HandlerRunState run, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(run);
        return SqlUnit.Execute(writer, unit =>
        {
            using var command = SqlUnit.Command(unit, $"""
                INSERT INTO handler_runs ({Columns})
                VALUES ($id, $handler, $version, $event, $project, $status, $term, $seed, $clock, $calls, $cpu, $wall, $bytes,
                    $replayed, $code, $message, $started, $completed, $attempt, $index, $type, $json, $subject, $ordering,
                    $script, $manifest, $policy, $updated)
                ON CONFLICT (handler_run_id) DO NOTHING
                """, Parameters(run));
            return command.ExecuteNonQuery() == 1;
        }, ct);
    }

    public ValueTask<HandlerRunState?> GetAsync(HandlerRunId runId, CancellationToken ct = default) =>
        SqlUnit.Execute(writer, unit => Read(unit, "WHERE handler_run_id = $id", ("$id", runId.Value)).FirstOrDefault(), ct);

    public ValueTask UpdateAsync(HandlerRunState run, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(run);
        return SqlUnit.Execute(writer, unit =>
        {
            using var command = SqlUnit.Command(unit, """
                UPDATE handler_runs SET status = $status, authority_term = $term, host_calls_used = $calls, cpu_ms = $cpu,
                    wall_ms = $wall, response_bytes = $bytes, replayed = $replayed, error_code = $code, error_message = $message,
                    completed_at_ms = $completed, attempt = $attempt, script_digest = $script, manifest_digest = $manifest,
                    policy_digest = $policy, event_json = $json, updated_at_ms = $updated
                WHERE handler_run_id = $id
                """, Parameters(run));
            return command.ExecuteNonQuery() == 1 ? 1 : throw new KeyNotFoundException($"Unknown handler run '{run.RunId.Value}'.");
        }, ct).AsVoid();
    }

    public ValueTask<IReadOnlyList<HandlerRunState>> ListByStatusAsync(EventHandlerRunStatus status, CancellationToken ct = default) =>
        SqlUnit.Execute<IReadOnlyList<HandlerRunState>>(writer, unit => Read(unit, "WHERE status = $status ORDER BY started_at_ms, handler_run_id",
            ("$status", SqlText.RunStatus(status))), ct);

    public ValueTask<HandlerRunState?> FindByEventAsync(EventId eventId, HandlerVersionId? versionId = null, CancellationToken ct = default) =>
        SqlUnit.Execute(writer, unit => Read(unit, """
            WHERE event_id = $event AND ($version IS NULL OR handler_version_id = $version)
            ORDER BY started_at_ms DESC, handler_run_id DESC LIMIT 1
            """, ("$event", eventId.Value), ("$version", versionId?.Value)).FirstOrDefault(), ct);

    private static (string, object?)[] Parameters(HandlerRunState run) =>
    [
        ("$id", run.RunId.Value), ("$handler", run.HandlerId.Value), ("$version", run.VersionId.Value), ("$event", run.EventId.Value),
        ("$project", run.ProjectId.Value), ("$status", SqlText.RunStatus(run.Status)), ("$term", run.AuthorityTerm.Value),
        ("$seed", run.Seed), ("$clock", run.ClockMs), ("$calls", run.HostCallsUsed), ("$cpu", run.CpuMs), ("$wall", run.WallMs),
        ("$bytes", run.ResponseBytes), ("$replayed", run.Replayed), ("$code", run.ErrorCode), ("$message", run.ErrorMessage),
        ("$started", run.StartedAtMs), ("$completed", run.CompletedAtMs), ("$attempt", run.Attempt), ("$index", run.HandlerIndex),
        ("$type", run.EventType), ("$json", run.EventJson), ("$subject", run.Subject), ("$ordering", run.OrderingKey),
        ("$script", run.ScriptDigest.Value), ("$manifest", run.ManifestDigest.Value), ("$policy", run.PolicyDigest.Value),
        ("$updated", run.UpdatedAtMs),
    ];

    private static List<HandlerRunState> Read(IWriteUnit unit, string where, params ReadOnlySpan<(string Name, object? Value)> args)
    {
        using var command = SqlUnit.Command(unit, $"SELECT {Columns} FROM handler_runs {where}", args);
        using var reader = command.ExecuteReader();
        var list = new List<HandlerRunState>();
        while (reader.Read())
        {
            list.Add(new HandlerRunState
            {
                RunId = new HandlerRunId(reader.GetString(0)),
                HandlerId = new HandlerId(reader.GetString(1)),
                VersionId = new HandlerVersionId(reader.GetString(2)),
                EventId = new EventId(reader.GetString(3)),
                ProjectId = new ProjectId(reader.GetString(4)),
                Status = SqlText.ParseRunStatus(reader.GetString(5)),
                AuthorityTerm = new AuthorityTerm(reader.GetInt64(6)),
                Seed = reader.GetInt64(7),
                ClockMs = reader.GetInt64(8),
                HostCallsUsed = reader.GetInt32(9),
                CpuMs = reader.GetInt64(10),
                WallMs = reader.GetInt64(11),
                ResponseBytes = reader.GetInt64(12),
                Replayed = reader.GetInt64(13) != 0,
                ErrorCode = SqlUnit.NullableString(reader, 14),
                ErrorMessage = SqlUnit.NullableString(reader, 15),
                StartedAtMs = reader.GetInt64(16),
                CompletedAtMs = SqlUnit.NullableInt64(reader, 17),
                Attempt = reader.GetInt32(18),
                HandlerIndex = reader.GetInt32(19),
                EventType = reader.GetString(20),
                EventJson = reader.GetString(21),
                Subject = reader.GetString(22),
                OrderingKey = reader.GetString(23),
                ScriptDigest = new Sha256Digest(reader.GetString(24)),
                ManifestDigest = new Sha256Digest(reader.GetString(25)),
                PolicyDigest = new Sha256Digest(reader.GetString(26)),
                UpdatedAtMs = reader.GetInt64(27),
            });
        }

        return list;
    }
}

/// <summary>SQLite <see cref="IWaitSubscriptionStore"/> (<c>wait_subscriptions</c>).</summary>
public sealed class SqliteWaitSubscriptionStore(ISqliteWriteExecutor writer) : IWaitSubscriptionStore
{
    private const string Columns = """
        wait_id, wait_key, handler_run_id, handler_id, project_id, event_type, filters_json, step_key, item_key,
        call_identity, state, matched_event_id, result_json, timeout_seconds, authority_term, created_at_ms,
        expires_at_ms, resolved_at_ms
        """;

    public ValueTask<WaitSubscription> AddAsync(WaitSubscription subscription, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(subscription);
        return SqlUnit.Execute(writer, unit =>
        {
            using (var insert = SqlUnit.Command(unit, $"""
                INSERT INTO wait_subscriptions ({Columns})
                VALUES ($id, $key, $run, $handler, $project, $type, $filters, $step, $item, $call, $state, $matched, $result,
                    $timeout, $term, $created, $expires, $resolved)
                ON CONFLICT (wait_key) DO NOTHING
                """, ("$id", subscription.WaitId), ("$key", subscription.WaitKey), ("$run", subscription.HandlerRunId.Value),
                ("$handler", subscription.HandlerId.Value), ("$project", subscription.ProjectId.Value), ("$type", subscription.EventType),
                ("$filters", subscription.Predicate is null ? "{}" : Hashing.CanonicalJson(subscription.Predicate)),
                ("$step", subscription.StepKey), ("$item", subscription.ItemKey), ("$call", subscription.CallIdentity.Value),
                ("$state", SqlText.WaitState(subscription.State)), ("$matched", subscription.MatchedEventId), ("$result", subscription.ResultJson),
                ("$timeout", subscription.TimeoutSeconds), ("$term", subscription.AuthorityTerm.Value), ("$created", subscription.CreatedAtMs),
                ("$expires", subscription.TimeoutAtMs), ("$resolved", subscription.ResolvedAtMs)))
            {
                insert.ExecuteNonQuery();
            }

            return Read(unit, "WHERE wait_key = $key", ("$key", subscription.WaitKey)).Single();
        }, ct);
    }

    public ValueTask<WaitSubscription?> GetAsync(string waitId, CancellationToken ct = default) =>
        SqlUnit.Execute(writer, unit => Read(unit, "WHERE wait_id = $id", ("$id", waitId)).FirstOrDefault(), ct);

    public ValueTask<WaitSubscription?> GetByKeyAsync(string waitKey, CancellationToken ct = default) =>
        SqlUnit.Execute(writer, unit => Read(unit, "WHERE wait_key = $key", ("$key", waitKey)).FirstOrDefault(), ct);

    public ValueTask<IReadOnlyList<WaitSubscription>> ListWaitingAsync(string eventType, CancellationToken ct = default) =>
        SqlUnit.Execute<IReadOnlyList<WaitSubscription>>(writer, unit => Read(unit,
            "WHERE event_type = $type AND state = 'waiting' ORDER BY created_at_ms, wait_id", ("$type", eventType)), ct);

    public ValueTask<IReadOnlyList<WaitSubscription>> ListByStateAsync(WaitSubscriptionState state, CancellationToken ct = default) =>
        SqlUnit.Execute<IReadOnlyList<WaitSubscription>>(writer, unit => Read(unit,
            "WHERE state = $state ORDER BY created_at_ms, wait_id", ("$state", SqlText.WaitState(state))), ct);

    public ValueTask<IReadOnlyList<WaitSubscription>> ListByRunAsync(HandlerRunId runId, CancellationToken ct = default) =>
        SqlUnit.Execute<IReadOnlyList<WaitSubscription>>(writer, unit => Read(unit,
            "WHERE handler_run_id = $run ORDER BY created_at_ms, wait_id", ("$run", runId.Value)), ct);

    public ValueTask<bool> TryResolveAsync(string waitId, WaitSubscriptionState state, string resultJson, string? matchedEventId, long resolvedAtMs, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(resultJson);
        return SqlUnit.Execute(writer, unit =>
        {
            using var command = SqlUnit.Command(unit, """
                UPDATE wait_subscriptions SET state = $state, result_json = $result, matched_event_id = $matched, resolved_at_ms = $now
                WHERE wait_id = $id AND state = 'waiting'
                """, ("$id", waitId), ("$state", SqlText.WaitState(state)), ("$result", resultJson), ("$matched", matchedEventId), ("$now", resolvedAtMs));
            return command.ExecuteNonQuery() == 1;
        }, ct);
    }

    private static List<WaitSubscription> Read(IWriteUnit unit, string where, params ReadOnlySpan<(string Name, object? Value)> args)
    {
        using var command = SqlUnit.Command(unit, $"SELECT {Columns} FROM wait_subscriptions {where}", args);
        using var reader = command.ExecuteReader();
        var list = new List<WaitSubscription>();
        while (reader.Read())
        {
            var filters = JsonNode.Parse(reader.GetString(6)) as JsonObject;
            list.Add(new WaitSubscription
            {
                WaitId = reader.GetString(0),
                WaitKey = reader.GetString(1),
                HandlerRunId = new HandlerRunId(reader.GetString(2)),
                HandlerId = new HandlerId(reader.GetString(3)),
                ProjectId = new ProjectId(reader.GetString(4)),
                EventType = reader.GetString(5),
                Predicate = filters is { Count: > 0 } ? filters : null,
                StepKey = SqlUnit.NullableString(reader, 7) ?? string.Empty,
                ItemKey = SqlUnit.NullableString(reader, 8),
                CallIdentity = new LedgerCallIdentity(reader.GetString(9)),
                State = SqlText.ParseWaitState(reader.GetString(10)),
                MatchedEventId = SqlUnit.NullableString(reader, 11),
                ResultJson = SqlUnit.NullableString(reader, 12),
                TimeoutSeconds = reader.GetInt64(13),
                AuthorityTerm = new AuthorityTerm(reader.GetInt64(14)),
                CreatedAtMs = reader.GetInt64(15),
                TimeoutAtMs = reader.GetInt64(16),
                ResolvedAtMs = SqlUnit.NullableInt64(reader, 17),
            });
        }

        return list;
    }
}

/// <summary>
/// Reads D07's <c>handler_calls</c> rows of one run (requires the run-aware <c>BeginCallAsync</c> overload; the table and
/// columns are <c>Noe.Ledger</c>'s <c>LedgerSchemaSql</c>). These are read-only replay queries: with the <c>noe.db</c>
/// read pool they run on a <c>Mode=ReadOnly</c> connection and never queue behind the writer's <c>BEGIN IMMEDIATE</c>
/// (RNEW4-L11); without one (a writer-only or in-memory setup) they fall back to the writer.
/// </summary>
public sealed class SqliteLedgerCallReader(ISqliteWriteExecutor writer, SqliteReadConnectionPool? readPool = null) : ILedgerCallReader
{
    private const string Query = """
        SELECT call_identity, handler_run_id, operation, input_digest, script_digest, manifest_digest, policy_digest,
            resumable, completed, result_json
        FROM handler_calls WHERE handler_run_id = $run ORDER BY created_at_ms, call_identity
        """;

    /// <summary>Whether reads use a read-only connection rather than the writer.</summary>
    public bool ReadsReadOnly => readPool is not null;

    public async ValueTask<IReadOnlyList<RecordedCall>> ListByRunAsync(HandlerRunId runId, CancellationToken ct = default)
    {
        if (readPool is null)
        {
            return await SqlUnit.Execute<IReadOnlyList<RecordedCall>>(writer, unit =>
            {
                using var command = SqlUnit.Command(unit, Query, ("$run", runId.Value));
                return Read(command);
            }, ct).ConfigureAwait(false);
        }

        await using var connection = await readPool.OpenAsync(ct).ConfigureAwait(false);
        await using var readOnly = connection.CreateCommand();
        readOnly.CommandText = Query;
        readOnly.Parameters.AddWithValue("$run", runId.Value);
        return Read(readOnly);
    }

    private static List<RecordedCall> Read(DbCommand command)
    {
        using var reader = command.ExecuteReader();
        var list = new List<RecordedCall>();
        while (reader.Read())
        {
            list.Add(new RecordedCall(
                new LedgerCallIdentity(reader.GetString(0)),
                reader.GetString(1),
                new LedgerValidation(reader.GetString(2), new Sha256Digest(reader.GetString(3)), new Sha256Digest(reader.GetString(4)),
                    new Sha256Digest(reader.GetString(5)), new Sha256Digest(reader.GetString(6))),
                reader.GetInt64(7) != 0,
                reader.GetInt64(8) != 0,
                StoredResult(SqlUnit.NullableString(reader, 9))));
        }

        return list;
    }

    /// <summary>
    /// D07 stores the serialized <see cref="DurableCallResult"/> (<c>{"effectId":…,"resultJson":"…"}</c>); the replay
    /// debugger needs its <see cref="DurableCallResult.ResultJson"/>, the call's durable outcome envelope.
    /// </summary>
    private static string? StoredResult(string? column)
    {
        if (column is null)
        {
            return null;
        }

        var result = JsonSerializer.Deserialize<DurableCallResult>(column, NoeJsonConventions.Options)
            ?? throw new InvalidDataException("Missing durable call result.");
        return result.ResultJson;
    }
}

/// <summary>Command helpers for <see cref="IWriteUnit"/>.</summary>
internal static class SqlUnit
{
    public static ValueTask<T> Execute<T>(ISqliteWriteExecutor writer, Func<IWriteUnit, T> operation, CancellationToken ct) =>
        writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            return ValueTask.FromResult(operation(unit));
        }, ct);

    public static DbCommand Command(IWriteUnit unit, string sql, params ReadOnlySpan<(string Name, object? Value)> args)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        foreach (var (name, value) in args)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value switch
            {
                null => DBNull.Value,
                bool flag => flag ? 1L : 0L,
                _ => value,
            };
            command.Parameters.Add(parameter);
        }

        return command;
    }

    public static string? NullableString(DbDataReader reader, int ordinal) => reader.IsDBNull(ordinal) ? null : reader.GetString(ordinal);

    public static long? NullableInt64(DbDataReader reader, int ordinal) => reader.IsDBNull(ordinal) ? null : reader.GetInt64(ordinal);

    public static async ValueTask AsVoid<T>(this ValueTask<T> task) => await task.ConfigureAwait(false);
}

/// <summary>Text encodings of the execution enums and lists.</summary>
internal static class SqlText
{
    public static string RunStatus(EventHandlerRunStatus status) => status switch
    {
        EventHandlerRunStatus.Queued => "queued",
        EventHandlerRunStatus.Running => "running",
        EventHandlerRunStatus.Waiting => "waiting",
        EventHandlerRunStatus.Completed => "completed",
        EventHandlerRunStatus.Failed => "failed",
        EventHandlerRunStatus.Interrupted => "interrupted",
        EventHandlerRunStatus.Skipped => "skipped",
        _ => throw new ArgumentOutOfRangeException(nameof(status), status, null),
    };

    public static EventHandlerRunStatus ParseRunStatus(string value) => value switch
    {
        "queued" => EventHandlerRunStatus.Queued,
        "running" => EventHandlerRunStatus.Running,
        "waiting" => EventHandlerRunStatus.Waiting,
        "completed" => EventHandlerRunStatus.Completed,
        "failed" => EventHandlerRunStatus.Failed,
        "interrupted" => EventHandlerRunStatus.Interrupted,
        "skipped" => EventHandlerRunStatus.Skipped,
        _ => throw new InvalidDataException($"Unknown handler run status '{value}'."),
    };

    public static string HandlerStatus(EventHandlerStatus status) => status switch
    {
        EventHandlerStatus.Draft => "draft",
        EventHandlerStatus.Active => "active",
        EventHandlerStatus.Disabled => "disabled",
        EventHandlerStatus.AutoDisabled => "auto_disabled",
        EventHandlerStatus.ApprovalRequired => "approval_required",
        EventHandlerStatus.TranspiledNotTypeChecked => "transpiled_not_type_checked",
        _ => throw new ArgumentOutOfRangeException(nameof(status), status, null),
    };

    public static EventHandlerStatus ParseHandlerStatus(string value) => value switch
    {
        "draft" => EventHandlerStatus.Draft,
        "active" => EventHandlerStatus.Active,
        "disabled" => EventHandlerStatus.Disabled,
        "auto_disabled" => EventHandlerStatus.AutoDisabled,
        "approval_required" => EventHandlerStatus.ApprovalRequired,
        "transpiled_not_type_checked" => EventHandlerStatus.TranspiledNotTypeChecked,
        _ => throw new InvalidDataException($"Unknown handler status '{value}'."),
    };

    public static string Source(EventHandlerSource source) => source switch
    {
        EventHandlerSource.Repository => "repository",
        EventHandlerSource.Drive => "drive",
        EventHandlerSource.Bot => "bot",
        _ => throw new ArgumentOutOfRangeException(nameof(source), source, null),
    };

    public static EventHandlerSource ParseSource(string value) => value switch
    {
        "repository" => EventHandlerSource.Repository,
        "drive" => EventHandlerSource.Drive,
        "bot" => EventHandlerSource.Bot,
        _ => throw new InvalidDataException($"Unknown handler source '{value}'."),
    };

    public static string Routing(EventRouting routing) => routing switch
    {
        EventRouting.React => "react",
        EventRouting.Context => "context",
        EventRouting.Ignore => "ignore",
        _ => throw new ArgumentOutOfRangeException(nameof(routing), routing, null),
    };

    public static EventRouting ParseRouting(string value) => value switch
    {
        "react" => EventRouting.React,
        "context" => EventRouting.Context,
        "ignore" => EventRouting.Ignore,
        _ => throw new InvalidDataException($"Unknown routing '{value}'."),
    };

    public static string WaitState(WaitSubscriptionState state) => state switch
    {
        WaitSubscriptionState.Waiting => "waiting",
        WaitSubscriptionState.Matched => "matched",
        WaitSubscriptionState.TimedOut => "timed_out",
        WaitSubscriptionState.Cancelled => "cancelled",
        _ => throw new ArgumentOutOfRangeException(nameof(state), state, null),
    };

    public static WaitSubscriptionState ParseWaitState(string value) => value switch
    {
        "waiting" => WaitSubscriptionState.Waiting,
        "matched" => WaitSubscriptionState.Matched,
        "timed_out" => WaitSubscriptionState.TimedOut,
        "cancelled" => WaitSubscriptionState.Cancelled,
        _ => throw new InvalidDataException($"Unknown wait state '{value}'."),
    };

    public static string StringArray(IEnumerable<string> values) =>
        new JsonArray([.. values.Select(static v => (JsonNode?)JsonValue.Create(v))]).ToJsonString();

    public static IReadOnlyList<string> ParseStringArray(string json) =>
        JsonNode.Parse(json) is JsonArray array ? [.. array.Select(static n => n!.GetValue<string>())] : [];

    public static string Filters(IEnumerable<EventFilter> filters) =>
        new JsonArray([.. filters.Select(static f => (JsonNode?)new JsonObject { ["pointer"] = f.Pointer, ["expectedJson"] = f.ExpectedJson })]).ToJsonString();

    public static IReadOnlyList<EventFilter> ParseFilters(string json) =>
        JsonNode.Parse(json) is JsonArray array
            ? [.. array.OfType<JsonObject>().Select(static o => new EventFilter(o["pointer"]!.GetValue<string>(), o["expectedJson"]!.GetValue<string>()))]
            : [];
}
