using System.Text.Json;
using Noe.Contracts.Sandboxes;

namespace Noe.Host.Cli.Domain;

internal sealed partial class LocalCliStore
{
    internal ValueTask<DomainCliResult<IReadOnlyList<EventHandlerView>>> Handlers(string? project, CancellationToken ct) =>
        Query("handlers", db =>
        {
            var versions = HasTable(db, "handler_versions");
            return $"""
                SELECT h.handler_id,h.name,h.project_id,h.status,h.consecutive_failures,
                       {(versions ? "v.subscribed_event_types_json" : "NULL")}
                FROM handlers h
                {(versions ? "LEFT JOIN handler_versions v ON v.handler_version_id=h.active_version_id" : "")}
                WHERE $filter IS NULL OR h.project_id=$filter ORDER BY h.name,h.handler_id
                """;
        }, r => new EventHandlerView(r.GetString(0), r.GetString(1), r.GetString(2),
            r.IsDBNull(5) ? [] : JsonSerializer.Deserialize<string[]>(r.GetString(5)) ?? [],
            r.GetString(3) == "active", r.GetInt32(4)), ct, project);

    internal ValueTask<DomainCliResult<IReadOnlyList<EventRunView>>> Runs(string? handler, int limit, CancellationToken ct) =>
        Query("handler_runs", db =>
        {
            // InitialCreate predates the execution store's event_type migration.
            using var columns = db.CreateCommand();
            columns.CommandText = "SELECT 1 FROM pragma_table_info('handler_runs') WHERE name='event_type'";
            var type = columns.ExecuteScalar() is null ? "''" : "event_type";
            return $"""
                SELECT handler_run_id,event_id,handler_id,{type},status,started_at_ms,completed_at_ms,error_message
                FROM handler_runs WHERE $filter IS NULL OR handler_id=$filter
                ORDER BY started_at_ms DESC,handler_run_id LIMIT $limit
                """;
        }, r => new EventRunView(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
            r.GetString(4), Time(r, 5), r.IsDBNull(6) ? null : Time(r, 6), Optional(r, 7)), ct, handler, limit);

    internal ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> Effects(string? status, int limit, CancellationToken ct) =>
        Query("effects", _ => """
            SELECT effect_id,intent_key,effect_kind,effect_state,planned_term,dispatched_term,attempts,
                   project_id,correlation_id,failure_reason,receipt_json,created_at_ms,updated_at_ms
            FROM effects WHERE $filter IS NULL OR effect_state=$filter COLLATE NOCASE
            ORDER BY updated_at_ms DESC,effect_id LIMIT $limit
            """, r => new LedgerEffectView(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                r.GetInt64(4), r.IsDBNull(5) ? null : r.GetInt64(5), r.GetInt32(6), r.GetString(7),
                r.GetString(8), Optional(r, 9), Optional(r, 10), Time(r, 11), Time(r, 12)), ct, status, limit);

    internal ValueTask<DomainCliResult<IReadOnlyList<SandboxView>>> Sandboxes(string? pool, CancellationToken ct) =>
        Query("sandboxes", _ => """
            SELECT sandbox_id,external_id,pool,runtime_type,region,shape,disk_gb,state,
                   auto_sleep,auto_wake,auto_delete_seconds,updated_at_ms
            FROM sandboxes WHERE $filter IS NULL OR pool=$filter ORDER BY updated_at_ms DESC,sandbox_id
            """, r => new SandboxView(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3),
                r.GetString(4), r.GetString(5), r.GetInt32(6), r.GetString(7), r.GetBoolean(8), r.GetBoolean(9),
                r.IsDBNull(10) ? null : r.GetInt32(10), Time(r, 11)), ct, pool, agent37: true);

    internal ValueTask<DomainCliResult<IReadOnlyList<ImageSnapshotView>>> Images(CancellationToken ct) =>
        Query("base_snapshots", _ => """
            SELECT snapshot_id,source_sandbox_external_id,mode,runtime_type,region,disk_gb,stored_bytes,
                   stamp_digest,credential_free_verified,created_at_ms
            FROM base_snapshots ORDER BY created_at_ms DESC,snapshot_id
            """, r => new ImageSnapshotView(r.GetString(0), Optional(r, 1) ?? "", r.GetString(2), r.GetString(3),
                r.GetString(4), r.GetInt32(5), r.GetInt64(6), SandboxCostEstimate.ComputeStorageUsd(r.GetInt64(6)),
                r.GetString(7), r.GetBoolean(8), Time(r, 9)), ct, agent37: true);
}
