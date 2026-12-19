# SQLite `EXPLAIN QUERY PLAN` Audit & Warm-Restart Analysis (`noe.db` v2 & `noe-stream.db`)

- **Packet:** Phase D Packet O01
- **SQLite Engine:** `3.53.4` (bundled via `Microsoft.Data.Sqlite` / `SQLitePCLRaw` on `.NET 11.0.0`, Linux x64)
- **Schema Audited:** `noe.db` migrated by `NoeDbInitializer` to schema **v2** (`PRAGMA user_version = 2`, migrations `20261218000001_InitialCreate` + `20261218000002_AddAlignedStoreColumns`), `noe-stream.db` initialized via `StreamSchemaSql.InitializeStreamDbAsync`, plus runtime-initialized companion store tables (`OplogSchemaSql`, `MultiplayerSchemaInitializer`, `DurableEventsSchemaSql.Apply`, `GitHubIngressSchemaSql.ReplayIndex`, `thread_transfer_snapshots`, `sandbox_lifecycle`).
- **Cardinality Methodology:** Seeded realistic multi-state rows (2,000 `effects` with 2% active / 98% settled, 500 `queue_items`, 1,000 `stream_events`, 500 `command_receipts`, 500 `handler_runs`, 500 `oplog` + 200 `oplog_sync_leases`, 500 `authority_log`, 200 `threads`/`thread_owners`/`thread_transfers`, 500 `aside_messages`/`journal_refs` + 100 `promoted_messages`, 500 `github_inbox_deliveries`/`inbox_receipts`, 200 `provider_grants`, 100 `sandbox_lifecycle`) followed by `ANALYZE;`.

---

## 1. Executive Summary

| Metric / Area | Outcome |
|---|---|
| Tables / store groups audited | **15** (`effects`, `queue_items`, `stream_events`, `command_receipts`, `handler_runs`, `oplog_sync_leases`, `authority_log`, `thread_owners`, `thread_transfers`, `messages` [`aside_messages`, `promoted_messages`, `journal_refs`], `threads`, `github_inbox_deliveries`, `inbox_receipts`, `provider_grants`, `sandbox_lifecycle`) |
| Queries audited via real `EXPLAIN QUERY PLAN` | **53** production queries (52 seeded + `ANALYZE`, plus 1 pre-`EnsureSchemaAsync` v2-only check on `github_inbox_deliveries`) |
| `effects` recovery (`ListUnsettledAsync`, `ModeAStore.VerifyRecovery`) | **SEARCH** (`ix_effects_state_updated`) — **no full-table `SCAN`** |
| Genuine full-table `SCAN`s found | **6** distinct queries across `thread_transfers` (hot admission check + startup backfill), `provider_grants` (`ListProviderGrantsAsync`), `oplog_sync_leases` (expiry sweep), `sandbox_lifecycle` (`ReconcileDeadlinesAsync`), `queue_items` (`PurgeCompleted`), and `stream_events` (`PruneEventsSql`) |
| Covering-index `SCAN`s found | **2** (`effects` `LOWER(effect_state)` restore count; `github_inbox_deliveries` `GetActivePayloadDigestsAsync` retention sweep) |
| Post-migration additive index in `NoeDbInitializer` | **Intentionally omitted** (see §4: `effects` recovery is already `SEARCH`, `oplog_sync_leases` is created lazily outside EF migrations, and `NoeDbContextSchemaV2Tests.Down_reverts_to_the_exact_v1_schema_and_the_database_upgrades_again` asserts exact v1 index-set equality after `AddAlignedStoreColumns.Down`) |
| Warm-restart `NoeDbInitializer.InitializeAsync` (`ShortRun`, `--inProcess`) | **30.716 ms → 3.728 ms** (**8.24× faster, −87.9%**); **272,380 B → 12,934 B** (**21.06× less allocation, −95.3%**) |

---

## 2. Per-Table `EXPLAIN QUERY PLAN` Audit

Legend: **SEARCH** = indexed point/range lookup; **COVERING** = satisfied from index without table lookup; **SCAN** = full table or full index scan; **TEMP B-TREE** = extra sort/materialization.

### 2.1 `effects` (`noe.db`, EF v1 + v2)

Existing indexes: `sqlite_autoindex_effects_1 (effect_id)`, `ux_effects_intent_key (intent_key)`, `ix_effects_state_updated (effect_state, updated_at_ms)`, `ix_effects_project_kind (project_id, effect_kind)`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 1a | `SqliteExecutionLedger.GetEffect` | `WHERE effect_id = $id` | **SEARCH** | `SEARCH effects USING INDEX sqlite_autoindex_effects_1 (effect_id=?)` |
| 1b | `SqliteExecutionLedger.Plan` / `SqliteTransferStore.ValidateFollowerEvidenceAsync` | `WHERE intent_key = $key` | **SEARCH** | `SEARCH effects USING INDEX ux_effects_intent_key (intent_key=?)` |
| 1c | `SqliteExecutionLedger.ListUnsettledAsync` (recovery) | `WHERE effect_state IN ('planned','dispatched','outcome_unknown') ORDER BY updated_at_ms, effect_id` | **SEARCH** (+ TEMP B-TREE) | `SEARCH effects USING INDEX ix_effects_state_updated (effect_state=?)` / `USE TEMP B-TREE FOR ORDER BY` |
| 1d | `ModeAStore.VerifyRecovery` (no term) | `WHERE effect_state IN ('planned','dispatched') LIMIT 1` | **SEARCH (COVERING)** | `SEARCH effects USING COVERING INDEX ix_effects_state_updated (effect_state=?)` |
| 1e | `ModeAStore.VerifyRecovery` (with `beforeTerm`) | `WHERE (effect_state='planned' AND planned_term < $before) OR (effect_state='dispatched' AND coalesce(dispatched_term, planned_term) < $before) LIMIT 1` | **SEARCH (MULTI-INDEX OR)** | `MULTI-INDEX OR` → 2× `SEARCH effects USING INDEX ix_effects_state_updated (effect_state=?)` |
| 1f | `RestoreDrillRunner` / `RestoreService` | `WHERE LOWER(effect_state) IN ('planned', 'dispatched')` | **SCAN (COVERING INDEX)** | `SCAN effects USING COVERING INDEX ix_effects_state_updated` |
| 1g | `SandboxEvacuationService.HasActiveIntent` | `WHERE intent_key = ? AND effect_kind = ? AND planned_term = ? AND (...)` | **SEARCH** | `SEARCH effects USING INDEX ux_effects_intent_key (intent_key=?)` |

**Assessment:** `effects` recovery (`1c`, `1d`, `1e`) does **not** scan the table; all three use `ix_effects_state_updated`. The `TEMP B-TREE` on `1c` sorts only the small unsettled subset (active rows) because `effect_state IN (...)` probes three index ranges. A candidate partial index `ix_effects_unsettled ON effects(updated_at_ms, effect_id) WHERE effect_state IN ('planned','dispatched','outcome_unknown')` was tested against SQLite 3.53.4 and was not selected over `ix_effects_state_updated` for `1c`/`1d`/`1e`. In `1f`, `LOWER(effect_state)` prevents a range search (covering-index scan only during restore/drill).

---

### 2.2 `queue_items` (`noe.db`, raw `STRICT` SQL)

Existing indexes: `INTEGER PRIMARY KEY (id)`, `ix_queue_dispatch (queue_name, lane, priority DESC, seq, visible_at_ms, ordering_key) WHERE status = 'ready'`, `ix_queue_leased (queue_name, ordering_key) WHERE status = 'leased' AND ordering_key IS NOT NULL`, `ix_queue_group_head (queue_name, ordering_key, seq) WHERE ordering_key IS NOT NULL AND status IN ('ready','leased')`, `ix_queue_lease_expiry (lease_expires_ms) WHERE status = 'leased'`, `ux_queue_idem (queue_name, idempotency_key) WHERE idempotency_key IS NOT NULL`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 2a | `QueueSqlStatements.Dequeue` | Multi-clause dequeue with `NOT EXISTS` leased + `MIN(seq)` group head | **SEARCH (COVERING)** | `SEARCH queue_items USING INTEGER PRIMARY KEY (rowid=?)`; `LIST SUBQUERY 3`: `SEARCH q USING COVERING INDEX ix_queue_dispatch (queue_name=? AND lane=?)`, `SEARCH l USING COVERING INDEX ix_queue_leased (queue_name=? AND ordering_key=?)`, `SEARCH h USING INDEX ix_queue_group_head (queue_name=? AND ordering_key=?)` |
| 2b | `QueueSqlStatements.LookupByIdempotencyKey` | `WHERE queue_name = @q AND idempotency_key = @idem` | **SEARCH** | `SEARCH queue_items USING INDEX ux_queue_idem (queue_name=? AND idempotency_key=?)` |
| 2c | `QueueSqlStatements.RecoverExpiredLeases` | `WHERE status = 'leased' AND lease_expires_ms <= @now` | **SEARCH (COVERING)** | `SEARCH queue_items USING COVERING INDEX ix_queue_lease_expiry (lease_expires_ms<?)` |
| 2d | `QueueSqlStatements.SelectEligibleGroupHead` | `WHERE queue_name = @q AND ordering_key = @okey AND status IN ('ready','leased') AND NOT EXISTS (...) ORDER BY seq LIMIT 1` | **SEARCH** | `SEARCH h USING INDEX ix_queue_group_head (queue_name=? AND ordering_key=?)`; `SCALAR SUBQUERY 1`: `SEARCH l USING COVERING INDEX ix_queue_leased (queue_name=? AND ordering_key=?)` |
| 2e | `QueueSqlStatements.Ack` / `Nack` / `Extend` | `WHERE id = @id AND status = 'leased' ...` | **SEARCH** | `SEARCH queue_items USING INTEGER PRIMARY KEY (rowid=?)` |
| 2f | `QueueSqlStatements.CancelByKey` | `WHERE queue_name = @q AND idempotency_key = @idem AND status = 'ready'` | **SEARCH** | `SEARCH queue_items USING INDEX ux_queue_idem (queue_name=? AND idempotency_key=?)` |
| 2g | `QueueSqlStatements.PurgeCompleted` | `WHERE id IN (SELECT id FROM queue_items WHERE status IN ('done','cancelled') AND updated_at_ms < @cutoff LIMIT @limit)` | **SCAN** (subquery) | `SEARCH queue_items USING INTEGER PRIMARY KEY (rowid=?)`; `LIST SUBQUERY 1`: `SCAN queue_items` |
| 2h | `SandboxLifecycleStore.HasDeadLetteredDeadlinesAsync` | `WHERE queue_name = ? AND lane = 'housekeeping' AND status = 'dead' AND idempotency_key IS NOT NULL` | **SEARCH** | `SEARCH queue_items USING INDEX ux_queue_idem (queue_name=? AND idempotency_key>?)` |

**Assessment:** All hot dispatch/lease/idempotency paths (`2a`–`2f`) are `SEARCH` with zero `TEMP B-TREE`. Only periodic retention (`2g`, `PurgeCompleted`) scans `queue_items` because all 5 partial indexes intentionally exclude `done`/`cancelled` rows.

---

### 2.3 `stream_events` (`noe-stream.db`, raw `STRICT` SQL)

Existing indexes: `INTEGER PRIMARY KEY (stream_seq)`, `ix_stream_topic_seq (topic, stream_seq)`, `ix_stream_ws_seq (workspace_id, stream_seq)`, `ix_stream_created (created_at_ms)`, `ux_stream_source (source_db, source_rev) WHERE source_rev IS NOT NULL`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 3a | `SqliteEventStream.BuildReplaySql` (match-all / wildcard) | `WHERE workspace_id = @ws AND stream_seq > @after ORDER BY stream_seq LIMIT @limit` | **SEARCH** | `SEARCH stream_events USING INDEX ix_stream_ws_seq (workspace_id=? AND stream_seq>?)` |
| 3b | `SqliteEventStream.BuildReplaySql` (bound topics `IN`) | `WHERE workspace_id = @ws AND stream_seq > @after AND topic IN (@t0, @t1, @t2) ORDER BY stream_seq LIMIT @limit` | **SEARCH** | `SEARCH stream_events USING INDEX ix_stream_ws_seq (workspace_id=? AND stream_seq>?)` |
| 3c | `SqliteEventStream.SelectExistingSourceSeqSql` | `WHERE source_db = @source_db AND source_rev = @source_rev` | **SEARCH (COVERING)** | `SEARCH stream_events USING COVERING INDEX ux_stream_source (source_db=? AND source_rev=?)` |
| 3d | `SqliteEventStream.InitializeAsync` (warm ring tail) | `SELECT ... FROM (SELECT ... FROM stream_events ORDER BY stream_seq DESC LIMIT @limit) ORDER BY stream_seq ASC` | **SCAN (bounded reverse PK)** + TEMP B-TREE | `CO-ROUTINE (subquery-1)`: `SCAN stream_events`; `SCAN (subquery-1)` + `USE TEMP B-TREE FOR ORDER BY` |
| 3e | `SqliteEventStream.PruneEventsSql` | `WHERE stream_seq IN (SELECT stream_seq FROM stream_events WHERE stream_seq <= (MAX - @max_rows) OR created_at_ms < @cutoff_ms ORDER BY stream_seq LIMIT @limit)` | **SCAN** (subquery) | `SEARCH stream_events USING INTEGER PRIMARY KEY (rowid=?)`; `LIST SUBQUERY 2`: `SCAN stream_events`; `SCALAR SUBQUERY 1`: `SEARCH stream_events` |

**Assessment:** Live SSE replay (`3a`, `3b`) and dedupe (`3c`) are pure `SEARCH` with no `TEMP B-TREE`. `3d` walks the PK B-tree in reverse stopping after `@limit` rows (startup-only). `3e` scans in `stream_seq` order due to the `OR` across `stream_seq` and `created_at_ms`, capped by `LIMIT @limit` (periodic retention).

---

### 2.4 `command_receipts` (`noe.db`, EF v1)

Existing indexes: `sqlite_autoindex_command_receipts_1 (command_id)`, `ux_command_receipts_thread_command (thread_id, command_id)`, `ix_command_receipts_thread_recorded (thread_id, recorded_at_ms)`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 4a | `SqliteCommandReceiptStore.Find` | `WHERE command_id = $id` | **SEARCH** | `SEARCH command_receipts USING INDEX sqlite_autoindex_command_receipts_1 (command_id=?)` |
| 4b | `SqliteCommandReceiptStore.UpdateResult` | `UPDATE ... WHERE command_id = $id AND result_json IS NULL` | **SEARCH** | `SEARCH command_receipts USING INDEX sqlite_autoindex_command_receipts_1 (command_id=?)` |
| 4c | Thread receipt timeline | `WHERE thread_id = $tid ORDER BY recorded_at_ms DESC LIMIT 50` | **SEARCH** | `SEARCH command_receipts USING INDEX ix_command_receipts_thread_recorded (thread_id=?)` |

**Assessment:** Clean — all queries are `SEARCH` with no `TEMP B-TREE`.

---

### 2.5 `handler_runs` (`noe.db`, EF v1 + `DurableEventsSchemaSql.Apply`)

Existing indexes: `sqlite_autoindex_handler_runs_1 (handler_run_id)`, `ix_handler_runs_handler_started (handler_id, started_at_ms)`, `ix_handler_runs_event_id (event_id)`, `ix_handler_runs_status (status)`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 5a | `SqliteHandlerRunStore.GetAsync` | `WHERE handler_run_id = $id` | **SEARCH** | `SEARCH handler_runs USING INDEX sqlite_autoindex_handler_runs_1 (handler_run_id=?)` |
| 5b | `SqliteHandlerRunStore.ListByStatusAsync` | `WHERE status = $status ORDER BY started_at_ms, handler_run_id` | **SEARCH** (+ TEMP B-TREE) | `SEARCH handler_runs USING INDEX ix_handler_runs_status (status=?)` / `USE TEMP B-TREE FOR ORDER BY` |
| 5c | `SqliteHandlerRunStore.FindByEventAsync` | `WHERE event_id = $event AND ($version IS NULL OR handler_version_id = $version) ORDER BY started_at_ms DESC, handler_run_id DESC LIMIT 1` | **SEARCH** (+ TEMP B-TREE) | `SEARCH handler_runs USING INDEX ix_handler_runs_event_id (event_id=?)` / `USE TEMP B-TREE FOR ORDER BY` |
| 5d | Per-handler run history | `WHERE handler_id = $hid ORDER BY started_at_ms DESC LIMIT 20` | **SEARCH** | `SEARCH handler_runs USING INDEX ix_handler_runs_handler_started (handler_id=?)` |

**Assessment:** All queries are `SEARCH` (no table scan). `5b` and `5c` use a small `TEMP B-TREE` because `ix_handler_runs_status` and `ix_handler_runs_event_id` do not include `started_at_ms` as a trailing key.

---

### 2.6 `oplog_sync_leases` (`noe.db` companion table, `OplogSchemaSql`)

Existing indexes: `sqlite_autoindex_oplog_sync_leases_1 (lease_id)`, `ix_oplog_sync_leases_origin (origin_peer_id, incarnation)`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 6a | `OplogSyncLease` active check | `WHERE lease_id = $id AND expires_at_ms > $now` | **SEARCH** | `SEARCH oplog_sync_leases USING INDEX sqlite_autoindex_oplog_sync_leases_1 (lease_id=?)` |
| 6b | `SnapshotGenerationManager.Compact` (expiry sweep) | `DELETE FROM oplog_sync_leases WHERE expires_at_ms <= $now` | **SCAN** | `SCAN oplog_sync_leases` |
| 6c | `SnapshotGenerationManager.Compact` (pinned range check) | `DELETE FROM oplog WHERE origin_peer_id=$peer AND incarnation=$inc AND seq<=$seq AND NOT EXISTS (SELECT 1 FROM oplog_sync_leases ...)` | **SEARCH** | `SEARCH oplog USING COVERING INDEX sqlite_autoindex_oplog_1 (origin_peer_id=? AND incarnation=? AND seq<?)`; `CORRELATED SCALAR SUBQUERY 1`: `SEARCH lease USING INDEX ix_oplog_sync_leases_origin (origin_peer_id=? AND incarnation=?)` |

**Assessment:** Genuine **`SCAN`** on `6b` (`expires_at_ms <= $now`). Because `oplog_sync_leases` is created lazily by `OplogSchemaSql.SchemaSql` in `Noe.Mesh` (not by `Noe.Data` EF migrations), this is recorded as Phase-D finding **F3** in §4 for `Noe.Mesh/Oplog/OplogSchemaSql.cs` (`CREATE INDEX IF NOT EXISTS ix_oplog_sync_leases_expires ON oplog_sync_leases(expires_at_ms);`).

---

### 2.7 `authority_log` (`noe.db`, EF v1)

Existing indexes: `INTEGER PRIMARY KEY (log_index)`, `ux_authority_log_command_id (command_id)`, `ix_authority_log_term (term, log_index)`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 7a | `ModeAStore.LastIndex` | `SELECT coalesce(max(log_index), 0) FROM authority_log` | **SEARCH** | `SEARCH authority_log` (B-tree rightmost leaf) |
| 7b | `ModeAStore.Find` / `SqliteTransferStore.TryCancelUnsubmittedAsync` | `WHERE command_id = $id` | **SEARCH** | `SEARCH authority_log USING INDEX ux_authority_log_command_id (command_id=?)` |
| 7c | `ModeAStore.Replay` | `WHERE log_index > $after ORDER BY log_index LIMIT 128` | **SEARCH** | `SEARCH authority_log USING INTEGER PRIMARY KEY (rowid>?)` |
| 7d | `ModeAStore.Migration` | `WHERE kind = 'authority.transfer' AND term = $term` | **SEARCH** | `SEARCH authority_log USING INDEX ix_authority_log_term (term=?)` |

**Assessment:** Clean — all queries are `SEARCH` with zero `TEMP B-TREE`.

---

### 2.8 `thread_owners` (`noe.db`, EF v1)

Existing indexes: `sqlite_autoindex_thread_owners_1 (thread_id, owner_epoch)`, `ux_thread_owners_current (thread_id) WHERE superseded_at_ms IS NULL`, `ix_thread_owners_peer_current (owner_peer_id) WHERE superseded_at_ms IS NULL`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 8a | `SqliteTransferStore.CurrentOwner` | `WHERE thread_id = $thread AND superseded_at_ms IS NULL` | **SEARCH** | `SEARCH thread_owners USING INDEX ux_thread_owners_current (thread_id=?)` |
| 8b | `SqliteThreadOwnershipProvider.GetOwnership` | `FROM thread_owners o WHERE o.thread_id = $thread AND o.superseded_at_ms IS NULL` + two `thread_transfers` `EXISTS` subqueries | **SEARCH** (outer) / **SCAN** (subquery 1!) | `SEARCH o USING INDEX ux_thread_owners_current (thread_id=?)`; `CORRELATED SCALAR SUBQUERY 1`: **`SCAN t`**; `CORRELATED SCALAR SUBQUERY 2`: `SEARCH act USING INDEX sqlite_autoindex_thread_transfers_1 (transfer_id=?)` |
| 8c | `SqliteTransferStore.BootstrapOwnershipAsync` | `WHERE thread_id = $thread` | **SEARCH (COVERING)** | `SEARCH thread_owners USING COVERING INDEX sqlite_autoindex_thread_owners_1 (thread_id=?)` |
| 8d | Peer owned threads | `WHERE owner_peer_id = $peer AND superseded_at_ms IS NULL` | **SEARCH** | `SEARCH thread_owners USING INDEX ix_thread_owners_peer_current (owner_peer_id=?)` |

**Assessment:** `thread_owners` itself is 100% indexed `SEARCH`. However, `8b` exposes a **hot-path `SCAN`** on `thread_transfers` inside `SqliteThreadOwnershipProvider.GetOwnership` (see §2.9 and finding **F1**).

---

### 2.9 `thread_transfers` (`noe.db`, EF v1)

Existing indexes: `sqlite_autoindex_thread_transfers_1 (transfer_id)`, `ux_thread_transfers_command (command_id)`, `ux_thread_transfers_in_flight (thread_id) WHERE state NOT IN ('source_retired', 'rolled_back', 'failed')`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 9a | `SqliteTransferStore.Read` | `LEFT JOIN thread_transfer_snapshots USING(transfer_id) WHERE transfer_id = $id` | **SEARCH** | `SEARCH thread_transfers USING INDEX sqlite_autoindex_thread_transfers_1 (transfer_id=?)`; `SEARCH thread_transfer_snapshots USING INDEX sqlite_autoindex_thread_transfer_snapshots_1 (transfer_id=?) LEFT-JOIN` |
| 9b | `SqliteTransferStore.InsertCommitted` | `WHERE thread_id=$thread AND transfer_id<>$id AND from_epoch<=$epoch AND authority_term<$term AND state NOT IN ('source_retired','rolled_back','failed')` | **SEARCH** | `SEARCH thread_transfers USING INDEX ux_thread_transfers_in_flight (thread_id=?)` |
| 9c | `SqliteThreadOwnershipProvider.GetOwnership` (subquery 1) | `WHERE t.thread_id = $thread AND t.state IN ('source_frozen','package_durable','destination_prepared','ownership_committed')` | **SCAN** | **`SCAN t`** |
| 9d | `SqliteTransferStore` startup cleanup backfill | `JOIN thread_transfer_snapshots USING(transfer_id) WHERE state = 'rolled_back' AND package_digest IS NULL ...` | **SCAN** | `SCAN thread_transfers`; `SEARCH thread_transfer_snapshots USING COVERING INDEX sqlite_autoindex_thread_transfer_snapshots_1 (transfer_id=?)` |

**Assessment:** **High-impact finding (F1):** `9c` runs on every command admission (`SqliteThreadOwnershipProvider.GetOwnership`) and performs a full `SCAN t` of `thread_transfers` because SQLite cannot prove that `t.state IN ('source_frozen','package_durable','destination_prepared','ownership_committed')` implies the partial index predicate `state NOT IN ('source_retired','rolled_back','failed')`. Adding `AND t.state NOT IN ('source_retired','rolled_back','failed')` to the query (matching `9b`) — or adding an index on `(thread_id, state)` in schema v3 — turns `9c` into an immediate `SEARCH` via `ux_thread_transfers_in_flight`. `9d` runs once per `SqliteTransferStore` startup.

---

### 2.10 `messages` (`aside_messages`, `promoted_messages` via `MultiplayerSchemaSql`, and `journal_refs` in `noe.db`)

Note: Canonical thread transcript messages are persisted as hash-chained JSONL frames under `journals/<threadId>/<gen>.jsonl`, indexed in `noe.db` by `journal_refs`; multiplayer aside/promoted messages live in companion tables `aside_messages` and `promoted_messages`. There is no table literally named `messages`.

Existing indexes:
- `aside_messages`: `INTEGER PRIMARY KEY (seq)`, `sqlite_autoindex_aside_messages_1 (event_id)`, `ix_aside_messages_thread (thread_id, seq)`
- `promoted_messages`: `INTEGER PRIMARY KEY (seq)`, `sqlite_autoindex_promoted_messages_1 (event_id)`, `sqlite_autoindex_promoted_messages_2 (source_aside_event_id)`, `ix_promoted_messages_thread (thread_id, seq)`
- `journal_refs`: `sqlite_autoindex_journal_refs_1 (thread_id, generation, seq)`, `ux_journal_refs_frame (frame_id)`

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 10a | `SqliteMultiplayerStore.GetAsideMessageAsync` | `FROM aside_messages WHERE event_id = @event_id` | **SEARCH** | `SEARCH aside_messages USING INDEX sqlite_autoindex_aside_messages_1 (event_id=?)` |
| 10b | `SqliteMultiplayerStore.ListAsideMessagesAsync` | `FROM aside_messages WHERE thread_id = @thread_id ORDER BY seq ASC` | **SEARCH** | `SEARCH aside_messages USING INDEX ix_aside_messages_thread (thread_id=?)` |
| 10c | `SqliteMultiplayerStore.ListPromotedMessagesAsync` | `FROM promoted_messages WHERE thread_id = @thread_id ORDER BY seq ASC` | **SEARCH** | `SEARCH promoted_messages USING INDEX ix_promoted_messages_thread (thread_id=?)` |
| 10d | `SqliteJournalReferenceStore` tip lookup | `FROM journal_refs WHERE thread_id = $tid AND generation = 1 ORDER BY seq DESC LIMIT 1` | **SEARCH** | `SEARCH journal_refs USING INDEX sqlite_autoindex_journal_refs_1 (thread_id=? AND generation=?)` |
| 10e | `SqliteJournalReferenceStore` frame lookup | `FROM journal_refs WHERE frame_id = $fid` | **SEARCH** | `SEARCH journal_refs USING INDEX ux_journal_refs_frame (frame_id=?)` |

**Assessment:** Clean — all message-persistence lookup paths are `SEARCH` with zero `TEMP B-TREE`.

---

### 2.11 `threads` (`noe.db`, EF v1)

Existing indexes: `sqlite_autoindex_threads_1 (thread_id)`, `ix_threads_project_visibility_updated (project_id, visibility, updated_at_ms)`, `ix_threads_parent (parent_thread_id) WHERE parent_thread_id IS NOT NULL`, `ix_threads_work_item (work_item_id) WHERE work_item_id IS NOT NULL`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 11a | PK lookup | `WHERE thread_id = $id` | **SEARCH** | `SEARCH threads USING INDEX sqlite_autoindex_threads_1 (thread_id=?)` |
| 11b | Project sidebar listing | `WHERE project_id = $proj AND visibility = 'active' ORDER BY updated_at_ms DESC LIMIT 50` | **SEARCH** | `SEARCH threads USING INDEX ix_threads_project_visibility_updated (project_id=? AND visibility=?)` |
| 11c | Child threads | `WHERE parent_thread_id = $parent` | **SEARCH** | `SEARCH threads USING INDEX ix_threads_parent (parent_thread_id=?)` |
| 11d | Work-item threads | `WHERE work_item_id = $wi` | **SEARCH** | `SEARCH threads USING INDEX ix_threads_work_item (work_item_id=?)` |

**Assessment:** Clean — all queries are `SEARCH` with zero `TEMP B-TREE`.

---

### 2.12 `github_inbox_deliveries` (`noe.db`, v2 companion table + `GitHubInboxStore.EnsureSchemaAsync`)

Existing indexes: `PRIMARY KEY (delivery_id)` (`WITHOUT ROWID`), `ix_github_inbox_deliveries_received (received_at_ms)` (v2 migration), `ix_github_inbox_deliveries_payload_received (payload_digest, received_at_ms)` (runtime `GitHubIngressSchemaSql.ReplayIndex`).

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 12-pre | `GitHubInboxStore.FindPayloadReplayOriginal` (**v2 only**, before `EnsureSchemaAsync`) | `JOIN inbox_receipts r ... WHERE d.payload_digest = $digest AND d.delivery_id <> $delivery AND d.received_at_ms >= $since ORDER BY d.received_at_ms LIMIT 1` | **SEARCH** (drives from `inbox_receipts`!) + TEMP B-TREE | `SEARCH r USING COVERING INDEX sqlite_autoindex_inbox_receipts_1 (source=?)`; `SEARCH d USING PRIMARY KEY (delivery_id=?)`; `USE TEMP B-TREE FOR ORDER BY` |
| 12a | `GitHubInboxStore.ReadReceipt` | `FROM inbox_receipts r LEFT JOIN github_inbox_deliveries d ON d.delivery_id = r.delivery_id WHERE r.source = $source AND r.delivery_id = $delivery` | **SEARCH** | `SEARCH r USING INDEX sqlite_autoindex_inbox_receipts_1 (source=? AND delivery_id=?)`; `SEARCH d USING PRIMARY KEY (delivery_id=?) LEFT-JOIN` |
| 12b | `GitHubInboxStore.FindPayloadReplayOriginal` (**with `ReplayIndex`**) | Same as `12-pre`, after `GitHubInboxStore.EnsureSchemaAsync` | **SEARCH (COVERING)** | `SEARCH d USING COVERING INDEX ix_github_inbox_deliveries_payload_received (payload_digest=? AND received_at_ms>?)`; `SEARCH r USING COVERING INDEX sqlite_autoindex_inbox_receipts_1 (source=? AND delivery_id=?)` |
| 12c | `GitHubInboxStore.GetActivePayloadDigestsAsync` | `JOIN queue_items q ON q.queue_name=$queue AND q.idempotency_key=($prefix \|\| d.delivery_id) WHERE q.status IN ('ready','leased') UNION SELECT DISTINCT payload_digest FROM github_inbox_deliveries WHERE received_at_ms >= $cutoff` | **SCAN (COVERING INDEX)** + SEARCH | `MERGE (UNION)`: LEFT `SCAN d USING COVERING INDEX ix_github_inbox_deliveries_payload_received` → `SEARCH q USING INDEX ux_queue_idem (queue_name=? AND idempotency_key=?)`; RIGHT `SCAN github_inbox_deliveries USING COVERING INDEX ix_github_inbox_deliveries_payload_received` |

**Assessment:** Runtime `ReplayIndex` eliminates the `TEMP B-TREE` and `inbox_receipts` prefix walk on `12b`, making payload-replay detection a pure covering-index `SEARCH`. `12c` runs only during periodic payload retention (`PurgeExpiredPayloadsAsync`) and scans only the covering index.

---

### 2.13 `inbox_receipts` (`noe.db`, EF v1 + v2 rebuild)

Existing indexes: `sqlite_autoindex_inbox_receipts_1 (source, delivery_id)`, `ix_inbox_receipts_webhook_id (webhook_id)`, `ix_inbox_receipts_received_at (received_at_ms)`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 13a | `SqliteExecutionLedger.GetInboxReceipt` / `GitHubInboxStore.ReadReceiptStatus` | `WHERE source = $source AND delivery_id = $delivery` | **SEARCH** | `SEARCH inbox_receipts USING INDEX sqlite_autoindex_inbox_receipts_1 (source=? AND delivery_id=?)` |
| 13b | `GitHubInboxStore.FindRecordedAsync` | `WHERE source = $source AND delivery_id IN ($d0, $d1, $d2)` | **SEARCH (COVERING)** | `SEARCH inbox_receipts USING COVERING INDEX sqlite_autoindex_inbox_receipts_1 (source=? AND delivery_id=?)` |
| 13c | Recent receipts by timestamp | `WHERE received_at_ms >= $since ORDER BY received_at_ms` | **SEARCH** | `SEARCH inbox_receipts USING INDEX ix_inbox_receipts_received_at (received_at_ms>?)` |
| 13d | Lookup by webhook ID | `WHERE webhook_id = $wh` | **SEARCH** | `SEARCH inbox_receipts USING INDEX ix_inbox_receipts_webhook_id (webhook_id=?)` |

**Assessment:** Clean — all queries are `SEARCH` with zero `TEMP B-TREE`.

---

### 2.14 `provider_grants` (`noe.db`, EF v1 + v2)

Existing indexes: `sqlite_autoindex_provider_grants_1 (grant_id)`, `ix_provider_grants_grantee (grantee, provider_account_id) WHERE revoked_at_ms IS NULL`, `ix_provider_grants_account (provider_account_id)`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 14a | `SqliteMultiplayerStore.GetProviderGrantAsync` | `WHERE grant_id = @id` | **SEARCH** | `SEARCH provider_grants USING INDEX sqlite_autoindex_provider_grants_1 (grant_id=?)` |
| 14b | `SqliteMultiplayerStore.ListProviderGrantsAsync` | `WHERE owner_user_id = @owner ORDER BY created_at_ms ASC` | **SCAN** + TEMP B-TREE | **`SCAN provider_grants`** / `USE TEMP B-TREE FOR ORDER BY` |
| 14c | Active grantee authorization | `WHERE grantee = @grantee AND provider_account_id = @acct AND revoked_at_ms IS NULL` | **SEARCH** | `SEARCH provider_grants USING INDEX ix_provider_grants_grantee (grantee=? AND provider_account_id=?)` |

**Assessment:** Genuine **`SCAN`** on `14b` (`ListProviderGrantsAsync`) because `provider_grants` lacks an index on `(owner_user_id, created_at_ms)`. Recorded as Phase-D finding **F2** in §4 for schema v3 / `MultiplayerSchemaSql`.

---

### 2.15 `sandbox_lifecycle` (`noe.db` companion table, `SandboxLifecycleStore`)

Existing indexes: `sqlite_autoindex_sandbox_lifecycle_1 (SandboxId)`.

| ID | Call Site | Predicate / Shape | Plan Class | Verbatim SQLite 3.53.4 EQP |
|---|---|---|---|---|
| 15a | `SandboxLifecycleStore.Load` | `WHERE SandboxId = @id` | **SEARCH** | `SEARCH sandbox_lifecycle USING INDEX sqlite_autoindex_sandbox_lifecycle_1 (SandboxId=?)` |
| 15b | `SandboxLifecycleStore.ReconcileDeadlinesAsync` | `WHERE DeadlineMs IS NOT NULL` | **SCAN** | **`SCAN sandbox_lifecycle`** |

**Assessment:** Genuine **`SCAN`** on `15b` because `sandbox_lifecycle` has only its PK. Recorded as Phase-D finding **F4** in §4 for `Noe.Sandboxes/Lifecycle/SandboxLifecycleStore.cs`.

---

## 3. Warm-Restart `NoeDbInitializer.InitializeAsync` Optimization

### Root Cause (Before)
On every warm restart against an already-migrated schema-v2 `noe.db`, `NoeDbInitializer.InitializeAsync` previously:
1. Constructed `new SqliteConnection(ReadWriteCreate)` and `new NoeDbContext(NoeDbContext.CreateOptions(connection))`, triggering EF Core service/model resolution and `db.Database.GetMigrations().ToHashSet(...)`.
2. Opened a first `ReadOnly` connection inside `ProbeAsync` to run 4–5 individual queries (`PRAGMA user_version`, `sqlite_schema` checks, `noe_schema_meta`, `__EFMigrationsHistory`), then closed it.
3. Opened a **second** `ReadWriteCreate` connection, called `HasSchemaAsync`, ran EF Core `GetPendingMigrationsAsync()`, called `SqlitePragmaConfigurator.InitializeDatabase`, `NeedsVacuumForIncremental`, `_pragmas.ConfigureWriter(..., migration: true)` (setting `synchronous=FULL`, `checkpoint_fullfsync=ON`, `temp_store=FILE`, `optimize=0x10002`), scanned `pragma_table_info` for `__noe_v2_carry_*` across 3 tables, ran `PRAGMA optimize;`, restored `PRAGMA temp_store=MEMORY;`, and re-read `PRAGMA user_version;`.

### Fast Path Implemented (`src/Noe.Data/NoeDbInitializer.cs`)
- **Static migration discovery (`KnownMigrations`):** Discovers `[Migration]` attributes for `NoeDbContext` once via reflection — zero `NoeDbContext` construction on warm restarts.
- **Single-open batched `ProbeAsync` (`SqliteOpenMode.ReadOnly`):** Reads `PRAGMA user_version`, `PRAGMA journal_mode`, `PRAGMA auto_vacuum`, and table presence (`noe_schema_meta`, `__EFMigrationsHistory`, `__noe_v2_carry_inbox_receipts`) in one command, then reads `noe_schema_meta.schema_version`, distinct `__EFMigrationsHistory` IDs, and the `__noe_v2_carry_*` column existence check in a second batched command.
- **Fast-path gate (`SchemaProbe.CanFastPath`):** Returns immediately after `ScavengeIncompleteBackups(backups)` **only when all of the following hold**:
  - `noe_schema_meta` exists, `PRAGMA user_version == 2`, and `SchemaVersion == 2`;
  - zero unknown migrations and `AppliedKnownMigrationCount == KnownMigrations.Count`;
  - `journal_mode == "wal"` (a restored `DELETE`-mode backup falls through to RW to re-enable WAL);
  - `auto_vacuum != 1` (`FULL` falls through to RW to switch to `INCREMENTAL`; `NONE` returns `NeedsIncrementalVacuum: true` without rebuilding);
  - no leftover `__noe_v2_carry_inbox_receipts` table or `__noe_v2_carry_*` columns (an interrupted v1→v2 upgrade falls through to `RestoreSetAsideV2ColumnsAsync`).
- **Preserved invariants:** `EnsureDirectoryDurable` (with fast `Directory.Exists` early return), `SqliteDatabaseLockFile`, read-only newer-schema refusal (`NoeNewerSchemaException` without touching the file), and `ScavengeIncompleteBackups` (including `RejectLinkedBackupDirectory` with `Path.TrimEndingDirectorySeparator`).

### Measured BenchmarkDotNet Results (Before vs After)

Command (`net11.0`, Release, Linux x64 Xeon E5-2660 v4, BDN v0.15.8):
```bash
dotnet artifacts/bin/Noe.Benchmarks/release/Noe.Benchmarks.dll \
  --job short --warmupCount 1 --iterationCount 3 --launchCount 1 --inProcess --filter '*O01*'
```
*(Note: `--inProcess` is required on `.NET 11.0` preview because BDN 0.15.8 `CsProjCoreToolchain` throws `NotImplementedException` for `RuntimeMoniker.NotRecognized`.)*

| Benchmark | Before Mean | After Mean | Speedup | Before Allocated | After Allocated | Alloc Reduction |
|---|---:|---:|---:|---:|---:|---:|
| **`NoeDbInitializer warm restart (v2 noe.db)`** | **30,716.408 µs** (30.72 ms) | **3,727.811 µs** (3.73 ms) | **8.24× (−87.9%)** | **272,380 B** | **12,934 B** | **21.06× (−95.3%)** |
| `EQP: effects unsettled recovery (ix_effects_state_updated)` | 63.794 µs | 54.704 µs | — | 376 B | 376 B | — |
| `EQP: queue_items idempotency lookup (ux_queue_idem)` | 9.894 µs | 8.544 µs | — | 568 B | 568 B | — |
| `EQP: thread_owners current owner (ux_thread_owners_current)` | 7.895 µs | 8.975 µs | — | 472 B | 472 B | — |
| `EQP: authority_log replay 128 (INTEGER PRIMARY KEY)` | 50.957 µs | 39.217 µs | — | 472 B | 472 B | — |
| `EQP: threads project active sidebar (ix_threads_project_visibility_updated)` | 54.562 µs | 38.179 µs | — | 472 B | 472 B | — |

---

## 4. Phase-D Findings & Recommended Follow-Ups (Deferred to Prevent v2 Schema Drift)

No ad-hoc post-migration `CREATE INDEX` was added inside `NoeDbInitializer` because:
1. `effects` recovery (`ListUnsettledAsync`, `ModeAStore.VerifyRecovery`) already uses `SEARCH` via `ix_effects_state_updated` — no `SCAN` exists.
2. `oplog_sync_leases` and `sandbox_lifecycle` are created lazily by their owning stores (`Noe.Mesh`, `Noe.Sandboxes`), not by `NoeDbInitializer`.
3. `NoeDbContextSchemaV2Tests.Down_reverts_to_the_exact_v1_schema_and_the_database_upgrades_again` asserts exact equality of `sqlite_schema` index names after migrating down from v2 to v1; adding an index outside a migration would violate v2↔v1 reversibility and `HasPendingModelChanges() == false`.

Actionable follow-ups for schema v3 or owning-store packets:

| ID | Table / File | Current EQP | Priority | Recommended Fix |
|---|---|---|---|---|
| **F1** | `thread_transfers` — `src/Noe.Execution/Admission/SqliteThreadOwnershipProvider.cs` (`GetOwnership`, subquery 1) | `SCAN t` on every command admission | **High** | Append `AND t.state NOT IN ('source_retired', 'rolled_back', 'failed')` to subquery 1 so SQLite uses `ux_thread_transfers_in_flight (thread_id=?)` (zero schema change), or add `(thread_id, state)` index in schema v3. |
| **F2** | `provider_grants` — `src/Noe.Identity/Multiplayer/SqliteMultiplayerStore.cs` (`ListProviderGrantsAsync`) | `SCAN provider_grants` + `TEMP B-TREE` | **Medium** | Add `CREATE INDEX ix_provider_grants_owner_created ON provider_grants(owner_user_id, created_at_ms)` in schema v3 + `MultiplayerSchemaSql`. |
| **F3** | `oplog_sync_leases` — `src/Noe.Mesh/Oplog/OplogSchemaSql.cs` (`SnapshotGenerationManager.Compact`) | `SCAN oplog_sync_leases` | **Medium** | Add `CREATE INDEX IF NOT EXISTS ix_oplog_sync_leases_expires ON oplog_sync_leases(expires_at_ms);` in `OplogSchemaSql.SchemaSql`. |
| **F4** | `sandbox_lifecycle` — `src/Noe.Sandboxes/Lifecycle/SandboxLifecycleStore.cs` (`ReconcileDeadlinesAsync`) | `SCAN sandbox_lifecycle` | **Low** | Add partial index `CREATE INDEX IF NOT EXISTS ix_sandbox_lifecycle_deadline ON sandbox_lifecycle(DeadlineMs) WHERE DeadlineMs IS NOT NULL;` in `SandboxLifecycleStore.LifecycleDb`. |
| **F5** | `effects` — `src/Noe.Data/Backup/RestoreDrillRunner.cs` & `RestoreService.cs` | `SCAN effects USING COVERING INDEX ix_effects_state_updated` | **Low** | Replace `LOWER(effect_state) IN (...)` with `effect_state IN ('planned', 'dispatched')` (column values are constrained lowercase) to restore index `SEARCH`. |
| **F6** | `queue_items` (`PurgeCompleted`) & `stream_events` (`PruneEventsSql`) | `SCAN` inside periodic retention batches (`LIMIT @limit`) | **Low** | Acceptable as periodic housekeeping; if terminal queue history grows large, consider a partial index `ON queue_items(updated_at_ms) WHERE status IN ('done','cancelled')` in schema v3. |
