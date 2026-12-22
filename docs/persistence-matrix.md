# Persistence & Consistency Matrix

Authoritative inventory of all Noe SQLite tables, filesystem-backed stores, durability settings, backup tiers, and known schema-alignment drift items (Plan §5.1, §5.2, §5.9, §5.10, §5.11, §21, §25). Current EF Core schema version: **v2** (`20261218000002_AddAlignedStoreColumns`, `NoeSchemaMetadata.CurrentSchemaVersion = 2`, `PRAGMA user_version = 2`).

> **Automated Verification:** `tests/Noe.UnitTests/Data/PersistenceMatrixTests.cs` asserts that every EF Core entity table in `NoeDbContext` (97 domain + `noe_schema_meta`), every raw `STRICT` SQL table (`queue_items`, `dedupe_receipts`, `ui_outbox`), and every `noe-stream.db` table (`stream_events`, `stream_meta`, `presence`) is documented below with zero phantom active domain tables and an exact domain table count of **100**.

## 1. SQLite Storage Tiers & PRAGMA Profiles

| Tier | Database File | Writer Actor | Journal Mode | `synchronous` | `auto_vacuum` | Other PRAGMAs | Backup Default |
|---|---|---|---|---|---|---|---|
| Tier 1 | `noe.db` | `MainSqliteWriterActor` (single-writer group commit; default max batch 16 / 1 MiB / 8 ms / adaptive delay 250 µs–2 ms) | `WAL` | `FULL` | `INCREMENTAL` (`page_size=4096`) | `checkpoint_fullfsync=ON`, `foreign_keys=ON`, `busy_timeout=5000`, `cache_size=-64 MiB`, `mmap_size=256 MiB`, `journal_size_limit=128 MiB`, `temp_store=MEMORY` (`FILE` during migration), `optimize=0x10002` | **Yes** — online backup API inside writer barrier, normalized to `DELETE` mode in backup |
| Tier 2 | `noe-stream.db` | `StreamSqliteWriterActor` (dedicated writer) | `WAL` | `NORMAL` | `INCREMENTAL` (`page_size=4096`) | `checkpoint_fullfsync=ON`, `foreign_keys=ON`, `busy_timeout=5000`, `cache_size=-64 MiB`, `mmap_size=256 MiB`, `journal_size_limit=128 MiB`, `temp_store=MEMORY`, `optimize=0x10002` | Optional (`IncludeStreamDb = false` by default; rebuildable event/presence tier) |

## 2. Consistency Classes

Short codes used in the matrix map to `Noe.Primitives.ConsistencyClass`:

| Code | Enum Value / Rule | Semantics |
|---|---|---|
| `L` | `ConsistencyClass.Local` | Node-local durable state; never replicated across peers. |
| `R-LWW` | `ConsistencyClass.Lww` | Replicated descriptor state; last-writer-wins by HLC stamp or owner-epoch-fenced writes. |
| `R-SET` | `ConsistencyClass.CausalSet` | Observed-remove set with add dot `(peer, incarnation, seq)` and causal-stability tombstone retirement. |
| `R-CAS` | `ConsistencyClass.VersionCas` | Compare-and-swap by integer `version`; concurrent conflicting writes produce visible conflict copies. |
| `R-APPEND` | `ConsistencyClass.ImmutableAppend` | Append-only immutable record; never updated after commit. |
| `AUTH` | `ConsistencyClass.AuthoritativeSerialized` | Serialized through the active authority (`anchor_authoritative` or Mode B `quorum`) or epoch-fenced authoritative transaction. |
| `DET-ID` | Deterministic ID convergence | Duplicate creation produces the same deterministic primary/unique key and converges to one row. |

## 3. Summary Counts

Current EF Core migration: **`20261218000002_AddAlignedStoreColumns`** (schema **v2**, following `20261218000001_InitialCreate` v1).

| Category | Count | Location |
|---|---:|---|
| Part 1 EF Core domain tables (D01) | 49 | `noe.db` |
| Part 2 EF Core domain tables (D02) | 48 | `noe.db` |
| Raw `STRICT` SQL domain tables (D05/D06) | 3 | `noe.db` (`queue_items`, `dedupe_receipts`, `ui_outbox`) |
| **Total `noe.db` canonical domain tables** | **100** | **`NoeDbContext.DomainTableCount`** |
| Metadata & EF Core housekeeping tables | 3 | `noe.db` (`noe_schema_meta`, `__EFMigrationsHistory`, `__EFMigrationsLock`) |
| Companion & auxiliary `noe.db` tables (4 in v2 migration + 33 store-initialized) | 37 | `noe.db` (see §4.4; outside `NoeDbContext.DomainTableCount`) |
| Tier 2 stream & presence tables | 3 | `noe-stream.db` (`stream_events`, `stream_meta`, `presence`) |

## 4. Complete Table Matrix

<!-- ACTIVE_DOMAIN_TABLES_START -->

### 4.1 Tier 1 — `noe.db` Domain Tables (100)

| Table Name | Tier/DB | Group | Owner Assembly | Consistency Class | Primary Key | Included in Backup? | Notes / Schema Drift |
|---|---|---|---|---|---|---|---|
| `peers` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `R-LWW` | `(peer_id, incarnation)` | Yes | Mesh peer identity; restore mints new `incarnation`. Retirement is `AUTH`. |
| `oplog` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `R-APPEND` | `(origin_peer_id, incarnation, seq)` | Yes | Immutable replicated op dot. Skewed HLC (>5 min ahead) sets `quarantined`. Matches `OplogSchemaSql` (`STRICT`). |
| `peer_cursors` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `R-LWW` | `(peer_id, origin_peer_id, origin_incarnation)` | Yes | Monotone gap-free watermark; drives tombstone retirement. Matches `OplogSchemaSql` (`STRICT`). |
| `snapshot_generations` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `R-APPEND` | `(generation)` | Yes | Oplog compaction snapshot metadata; unique `snapshot_id`. Matches `OplogSchemaSql` (`STRICT`). |
| `authority_log` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Authority` | `AUTH` | `(log_index)` | Yes | Aligned with `ModeAAuthoritySchemaSql` (`STRICT`, incl. `term`, `authority_peer_id`, `owner_thread_id`, `owner_peer_id`, `owner_epoch`, `ix_authority_log_term`, `ux_authority_log_command_id`). |
| `authority_terms` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Authority` | `AUTH` | `(term)` | Yes | Aligned with `ModeAAuthoritySchemaSql` (`STRICT`, incl. `authority_peer_id`, `start_log_index`, `step_up_request_id`, `ix_authority_terms_open`, `ix_authority_terms_peer`). |
| `hlc_state` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `L` | `(peer_id)` | Yes | Aligned with `SqliteHlcStore` (`STRICT` snake_case: `peer_id`, `incarnation`, `physical_ms`, `logical`, `updated_at_ms`). Legacy camelCase table renamed to `hlc_state_legacy` on init. |
| `users` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(user_id)` | Yes | PBKDF2-SHA256 `password_verifier` only; never plaintext passwords. |
| `workspaces` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(workspace_id)` | Yes | Multiplayer workspace metadata. |
| `workspace_members` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(workspace_id, user_id)` | Yes | Role (`owner\|collaborator\|viewer`) changes are `AUTH`. |
| `workspace_projects` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `R-SET` | `(workspace_id, project_id)` | Yes | Observed-remove set with `dot_*` add dot and `removed_at_ms` tombstone. |
| `invites` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(invite_id)` | Yes | Stores SHA-256 `token_hash` only; never plaintext token. |
| `app_sessions` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(session_id)` | Yes | Stores SHA-256 `token_hash` only; revocation replicates immediately. |
| `devices` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(device_id)` | Yes | User device registration (`desktop\|browser\|pwa`). |
| `shared_snapshots` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(snapshot_id)` | Yes | Frozen share link; stores `hmac_digest` only, never link token. |
| `user_notes` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `R-CAS` | `(user_id, project_id)` | Yes | Private per-user project notes; `version` CAS token. |
| `drive_learning_proposals` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(proposal_id)` | Yes | Proposed `BOT.md`/`TEAM.md` patch awaiting owner decision. `MultiplayerSchemaSql` / `MultiplayerSchemaInitializer` add `workspace_id TEXT NOT NULL DEFAULT ''` (via `CREATE TABLE` and idempotent runtime `ALTER TABLE`; `''` marks a legacy proposal with no workspace). |
| `provider_grants` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(grant_id)` | Yes | Aligned in v2 (`AddAlignedStoreColumns` adds nullable `project_id TEXT`, matching `MultiplayerSchemaSql`). |
| `audit_log` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `R-APPEND` | `(audit_id)` | Yes | Immutable audit record; details stored as `details_digest`. Companion `audit_log_meta` in §4.4. |
| `projects` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(project_id)` | Yes | Project descriptor fields merged by `lww_hlc`. |
| `project_bots` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `DET-ID` | `(bot_thread_id)` | Yes | Deterministic `ThreadId.ForProjectBot(project_id)` + `UNIQUE(project_id)`. |
| `drive_files` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-CAS` | `(file_id)` | Yes | `UNIQUE(project_id, path)`; `version` CAS token. |
| `drive_revisions` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(file_id, version)` | Yes | Immutable retained Drive file revisions. |
| `drive_conflicts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-CAS` | `(conflict_id)` | Yes | Visible conflict copy created when a CAS write loses. |
| `repositories` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Git` | `R-LWW` | `(repository_id)` | Yes | Git repository attached to a project. |
| `task_folders` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Agents` | `DET-ID` | `(work_item_id)` | Yes | Multi-repo task folder descriptor. `ITaskFolderStore` DDL omits `STRICT`. |
| `threads` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(thread_id)` | Yes | Thread descriptor (`title`, `status`, `visibility`). Ownership is in `thread_owners`. |
| `thread_owners` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(thread_id, owner_epoch)` | Yes | Partial unique index `ux_thread_owners_current` enforces one current (`superseded_at_ms IS NULL`) owner per thread. Matches `SqliteTransferStore` (`STRICT`). |
| `provider_instances` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(instance_id)` | Yes | Nullable scope uniqueness via two partial unique indexes (project-scoped vs global). |
| `provider_accounts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `AUTH` | `(account_id)` | Yes | References vault `secret_id`; never stores credentials. |
| `provider_sessions` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(instance_id, native_session_id)` | Yes | Owner-written, epoch-fenced native session mapping. |
| `native_heads` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(provider_thread_id)` | Yes | Current native session pointer + `head_digest` for compaction adoption recovery. |
| `provider_threads` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(provider_thread_id)` | Yes | Provider-side conversation lifecycle (`active\|copy\|retired`). |
| `runs` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(run_id)` | Yes | Owner-written, epoch-fenced run record. |
| `run_attempts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(attempt_id)` | Yes | Per-provider-generation attempt + token accounting. Companion `execution_attempts_state` in §4.4. |
| `provider_turns` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(turn_id)` | Yes | Provider turn pointing to journal generation/frame range. |
| `command_receipts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Execution` | `AUTH` | `(command_id)` | Yes | Aligned with `CommandReceiptSchemaSql` (`STRICT`, `recorded_at_ms`, `ix_command_receipts_thread_recorded`, `ux_command_receipts_thread_command`). Tolerates legacy `created_at_ms`. |
| `journal_generations` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(thread_id, generation)` | Yes | Tracks open/sealed/quarantined JSONL journal generation files. |
| `journal_refs` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(thread_id, generation, seq)` | Yes | Aligned 10-col per-frame layout (`frame_id`, `owner_epoch`, `byte_end`, `frame_sha256`, `prev_sha256`, `recovered_orphan`, `committed_at_ms`, `ux_journal_refs_frame`). `BackupService` queries `frame_sha256`. |
| `attachment_manifests` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(attachment_id)` | Yes | References SHA-256 blob in `attachments/cas/sha256/`. |
| `checkpoints` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Git` | `R-APPEND` | `(thread_id, ordinal)` | Yes | Drift: `GitCheckpointManager` writes `refs/noe/checkpoints/<thread>/<seq>` vs Plan §20.5 `refs/noe/ckpt/...`. |
| `checkpoint_gaps` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Git` | `R-APPEND` | `(thread_id, ordinal, path)` | Yes | Non-restorable checkpoint paths unless user approved exclusion. |
| `worktree_leases` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Git` | `AUTH` | `(lease_id)` | Yes | Single live writer per worktree fenced by monotonic `fence_token`. |
| `work_items` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(work_item_id)` | Yes | Multi-project unit of work driven by a Project Bot. |
| `compaction_adoptions` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(provider_thread_id, copy_id)` | Yes | Aligned with `SqliteCompactionAdoptionStore` (`ux_compaction_adoptions_in_flight`, `ix_compaction_adoptions_thread_state`). Legacy PK-`(intent_id)` layout renamed to companion `compaction_adoption_records` (§4.4). |
| `context_handoffs` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(handoff_id)` | Yes | Zero-LLM handoff payload (<= 64 KiB UTF-8); only `state` advances. |
| `handoff_deliveries` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(delivery_id)` | Yes | Two-phase delivery with `confirmed_unsent` recovery state. Companion `handoff_delivery_records` in §4.4. |
| `thread_transfers` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(transfer_id)` | Yes | 7-state migration; `ux_thread_transfers_in_flight` limits one in-flight transfer per thread. Matches `SqliteTransferStore` (`STRICT`); companions `thread_transfer_snapshots` and `transfer_cleanup_obligations` in §4.4. |
| `import_receipts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `DET-ID` | `(import_id)` | Yes | Deterministic import ID so re-imports converge to one row. |
| `sandboxes` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(sandbox_id)` | Yes | Provisioned sandbox instance metadata & runtime settings. |
| `sandbox_intents` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(intent_id)` | Yes | Idempotent provisioning intent keyed by `Idempotency-Key`. Companion `agent37_create_intents` in §4.4. |
| `placement_reservations` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(reservation_id)` | Yes | Atomic placement reservation for CPU slots, RAM, disk, budget. Companion `placement_reservation_meta` in §4.4. |
| `lifecycle_holds` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(hold_id)` | Yes | Protected hold blocking sandbox idle sleep. |
| `evacuation_manifests` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `R-APPEND` | `(manifest_id)` | Yes | Generation-bound manifest required before sandbox deletion. |
| `evacuation_acks` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `R-APPEND` | `(ack_id)` | Yes | Generation-bound replication acknowledgement for evacuation. |
| `deletion_receipts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `R-APPEND` | `(receipt_id)` | Yes | Authorizes destructive sandbox deletion and mesh cleanup. `SandboxLifecycleStore` adds nullable `superseded_at_ms INTEGER` via `ALTER TABLE`, drops `ux_deletion_receipts_sandbox_gen`, and enforces unique `(sandbox_id, sandbox_generation) WHERE superseded_at_ms IS NULL`. |
| `base_snapshots` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(snapshot_id)` | Yes | Content-addressed credential-free golden snapshot metadata. `SqliteBaseSnapshotStore` drops `ux_base_snapshots_stamp_digest`, creates `ux_base_snapshots_pool_stamp_digest` + `ux_base_snapshots_pool_active` (`WHERE state = 'active'`), and uses `reap_pending` state. |
| `snapshot_dependencies` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(snapshot_id, dependent_kind, dependent_id)` | Yes | Live dependents preventing orphan reaping of base snapshots. |
| `budget_reservations` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(reservation_id)` | Yes | `SqliteBudgetStore` stores USD columns as exact invariant-culture `TEXT` (EF uses `decimal`, stored as `TEXT` by SQLite provider) and creates 5 companion tables (§4.4). |
| `quota_leases` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(lease_id)` | Yes | Renewable quota slice leased across shared provider accounts. |
| `vault_key_generations` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Vault` | `AUTH` | `(key_id)` | Yes | Wrapped AES-256-GCM key generation metadata only; never plaintext keys. |
| `secrets` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Vault` | `AUTH` | `(secret_id)` | Yes | AES-256-GCM ciphertext authenticated by `aad_identity`; nullable scope uniqueness. |
| `secret_grants` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Vault` | `AUTH` | `(grant_id)` | Yes | Short-lived capability grant metadata. |
| `grant_generations` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Vault` | `AUTH` | `(scope_key)` | Yes | Monotonic revocation generation counter per scope. |
| `policy_versions` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Vault` | `AUTH` | `(policy_version_id)` | Yes | Trusted-base effective policy snapshot version. |
| `capability_manifests` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Vault` | `AUTH` | `(manifest_digest)` | Yes | Immutable capability manifest declared by handler/principal. |
| `protected_path_sets` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Vault` | `AUTH` | `(path_set_id)` | Yes | Project protected-path glob set evaluated against trusted base SHA. |
| `secret_request_bindings` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Vault` | `AUTH` | `(ref_id)` | Yes | One-use `request_secret` binding; ref id + hash only, never plaintext. |
| `mcp_servers` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(server_id)` | Yes | Mesh-synced MCP server registration with nullable scope uniqueness. |
| `mcp_oauth_grants` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(grant_id)` | Yes | Single authoritative refresh peer per MCP OAuth grant. |
| `skills` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(skill_id)` | Yes | Skill definition, content digest, and privileged approval state. |
| `skill_pins` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(run_id, skill_id)` | Yes | Immutable skill digest pin bound to an executing run. |
| `inbox_receipts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `R-APPEND` | `(source, delivery_id)` | Yes | Aligned in v2 (`InboxReceiptsV2RebuildSql` adds `DEFAULT ''`/`0` + nullable `status`, `expires_at_ms`; matches `LedgerSchemaSql` cols/defaults/PK/indexes, though v2 rebuild omits `STRICT, WITHOUT ROWID`). `SqliteBootstrapStore` also `ALTER`s `status` if absent. |
| `routing_decisions` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `R-APPEND` | `(decision_id)` | Yes | Persisted 3-way event routing decision (`react\|context\|ignore`). |
| `coalescing_buckets` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(bucket_key)` | Yes | Deadline-bounded event coalescing bucket. |
| `handlers` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(handler_id)` | Yes | Reactive event handler identity and circuit-breaker state. Matches `DurableEventsSchemaSql` (`STRICT`). |
| `handler_versions` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(handler_version_id)` | Yes | Immutable handler script version, digest, and CAS refs. `DurableEventsSchemaSql` (`STRICT`) adds runtime cols `name`, `script_source`, `default_routing`, `updated_at_ms`. |
| `handler_runs` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(handler_run_id)` | Yes | Execution record for a reactive handler run. `DurableEventsSchemaSql` (`STRICT`) adds runtime cols `attempt`, `handler_index`, `event_type`, `event_json`, `subject`, `ordering_key`, `script_digest`, `manifest_digest`, `policy_digest`, `updated_at_ms`. |
| `calls` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(call_identity)` | Yes | EF Core v1/v2 table (`step_key`, `item_key`, `effect_id`, `state`, `authority_term`). Runtime `Noe.Ledger` writes companion `handler_calls` (§4.4) instead. |
| `wait_subscriptions` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(wait_id)` | Yes | One-shot `events.waitFor` subscription. `DurableEventsSchemaSql` (`STRICT`) adds runtime cols `handler_id`, `result_json`, `timeout_seconds`. |
| `effects` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(effect_id)` | Yes | Aligned in v2 (`AddAlignedStoreColumns` adds nullable `payload_digest`, `external_idempotency_key`; matches `LedgerSchemaSql` `STRICT`). Restore sets non-terminal rows to `outcome_unknown`. |
| `effect_attempts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `R-APPEND` | `(attempt_id)` | Yes | Aligned with `LedgerSchemaSql` (`STRICT`, `TEXT attempt_id`, `attempt_number`, `authority_term`, `request_digest`, `response_code`, `response_digest`, `completed_at_ms`, `error_message`, `ux_effect_attempts_effect_number`). |
| `verification_rounds` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(round_key)` | Yes | Trusted C# `VerificationRound` reducer state. Companion `verification_round_metadata` in §4.4. |
| `check_attempts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(check_attempt_id)` | Yes | Individual check execution attempt tied to a round. |
| `evidence_records` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(evidence_id)` | Yes | Immutable verification evidence joining checks, QA, Review, approvals. |
| `review_findings` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(finding_id)` | Yes | Structured code-review finding tracked against head SHA. |
| `approval_records` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(approval_id)` | Yes | Immutable human approval record for protected paths / overrides. |
| `merge_intents` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(merge_intent_id)` | Yes | Serialized merge intent executed via Merge Queue / strict protection. |
| `stacked_pr_chains` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Agents` | `AUTH` | `(chain_id)` | Yes | Aligned with `IPrStackStore` (`ux_stacked_pr_chains_work_item_id`, `ix_stacked_pr_chains_project_repo`). Imports legacy `pr_stacks` rows once and renames `pr_stacks` to `pr_stacks_legacy`. |
| `run_facts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(fact_id)` | Yes | PII-free execution telemetry fact replacing `StatisticsArchiveStore`. Companion `execution_run_facts_state` in §4.4. |
| `needs_you` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(request_id)` | Yes | Actionable attention card; stores no plaintext secrets or one-use handles. |
| `needs_you_claims` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(claim_id)` | Yes | Atomic first-responder claim (`UNIQUE(request_id)`). |
| `model_profiles` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(profile_id, version)` | Yes | Versioned model routing profile stored as data. |
| `provider_profiles` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(provider_profile_id)` | Yes | Versioned provider endpoint, pricing, and capability profile. |
| `push_subscriptions` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-LWW` | `(subscription_id)` | Yes | Web Push (VAPID) subscription bound to a user device. |
| `restore_drills` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(drill_id)` | Yes | Automated backup restore drill verification record. |
| `backup_manifests` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(manifest_id)` | Yes | Immutable manifest describing a verified backup snapshot. |
| `queue_items` | Tier 1 (`noe.db`) | Raw | `Noe.Queues` (D05) | `AUTH` | `(id)` | Yes | Raw `STRICT` SQL in `src/Noe.Queues/Sql/queue.sql` and `InitialCreate.RawSql.cs`. 5 indexes incl. `ux_queue_idem`. |
| `dedupe_receipts` | Tier 1 (`noe.db`) | Raw | `Noe.Queues` (D05) | `AUTH` | `(scope, key)` | Yes | Raw `STRICT, WITHOUT ROWID` SQL in `src/Noe.Queues/Sql/queue.sql` and `InitialCreate.RawSql.cs`. |
| `ui_outbox` | Tier 1 (`noe.db`) | Raw | `Noe.Queues` (D06) | `AUTH` | `(id)` | Yes | Raw `STRICT` SQL in `StreamSchemaSql.UiOutboxSchemaSql` and `InitialCreate.RawSql.cs`. Projected to `noe-stream.db`. |

<!-- ACTIVE_DOMAIN_TABLES_END -->

### 4.2 Tier 1 — `noe.db` Metadata & EF Core Housekeeping Tables (3)

| Table Name | Tier/DB | Group | Owner Assembly | Consistency Class | Primary Key | Included in Backup? | Notes / Schema Drift |
|---|---|---|---|---|---|---|---|
| `noe_schema_meta` | Tier 1 (`noe.db`) | Meta | `Noe.Data` (D03) | `L` | `(key)` | Yes | Stores `schema_version` (`2`), `app_version`, `created_at_ms`. Paired with `PRAGMA user_version` (`2`). |
| `__EFMigrationsHistory` | Tier 1 (`noe.db`) | Meta | EF Core / `Noe.Data` | `L` | `(MigrationId)` | Yes | Guarded by `NoeDbInitializer` (`NoeNewerSchemaException` on unknown migration). Latest: `20261218000002_AddAlignedStoreColumns`. |
| `__EFMigrationsLock` | Tier 1 (`noe.db`) | Meta | EF Core / `Noe.Data` | `L` | `(Id)` | Yes | Transient EF Core migration lock table. |

### 4.3 Tier 2 — `noe-stream.db` Tables (3)

| Table Name | Tier/DB | Group | Owner Assembly | Consistency Class | Primary Key | Included in Backup? | Notes / Schema Drift |
|---|---|---|---|---|---|---|---|
| `stream_events` | Tier 2 (`noe-stream.db`) | Stream | `Noe.Queues` (D06) | `R-APPEND` | `(stream_seq)` | Optional | Raw `STRICT` SQL in `src/Noe.Queues/Sql/stream.sql`. Unique `(source_db, source_rev) WHERE source_rev IS NOT NULL`. |
| `stream_meta` | Tier 2 (`noe-stream.db`) | Stream | `Noe.Queues` (D06) | `L` | `(key)` | Optional | Raw `STRICT, WITHOUT ROWID`. Seeds `retention_floor = 0`. |
| `presence` | Tier 2 (`noe-stream.db`) | Stream | `Noe.Queues` (D06) | `L` | `(workspace_id, user_id, conn_id)` | Optional | Raw `STRICT, WITHOUT ROWID`. Ephemeral (`online\|away\|typing` + `typing_until_ms`). |

### 4.4 Tier 1 — `noe.db` Companion & Auxiliary Tables (37)

Tables living in `noe.db` outside `NoeDbContext.DomainTableCount`. Four (`pending_authority_commands`, `authority_local_state`, `handler_calls`, `github_inbox_deliveries`) are provisioned by EF migration v2 (`NoeSchemaMetadata.CompanionStoreTableNames` in `20261218000002_AddAlignedStoreColumns.RawSql.cs`) and `IF NOT EXISTS` in their owning stores; the remaining 33 are created idempotently by their store initializers.

#### Compaction / Transfer (4)

| Table Name | SQLite Mode | Owner / Source | Consistency Class | Primary Key | Columns & Indexes |
|---|---|---|---|---|---|
| `compaction_adoption_records` | Default | `Noe.Compaction` (`SqliteCompactionAdoptionStore.cs`) | `AUTH` | `(intent_id)` | `record_json` (`CHECK (json_valid(record_json))`) + JSON-generated cols `thread_id`, `provider_instance_id`, `provider_thread_id`, `copy_id`, `source_digest`, `copy_digest`, `state`, `discarded`; `UNIQUE(provider_instance_id, copy_id)`; indexes `ux_compaction_adopting`, `ux_compaction_source`, `ix_compaction_open`, `ix_compaction_quarantined`. |
| `handoff_delivery_records` | `STRICT` | `Noe.Compaction` (`SqliteHandoffDeliveryStore.cs`) | `AUTH` | `(native_thread_id, handoff_id)` | `attempt_id`, `state` (`CHECK (state IN ('pending','injected','inline','confirmed_unsent'))`), `updated_at_ms`. |
| `thread_transfer_snapshots` | `STRICT` | `Noe.Compaction` (`SqliteTransferStore.cs`) | `AUTH` | `(transfer_id)` | `transfer_id` FK `REFERENCES thread_transfers(transfer_id)`, `snapshot_json`. |
| `transfer_cleanup_obligations` | `STRICT` | `Noe.Compaction` (`SqliteTransferStore.cs`) | `AUTH` | `(transfer_id)` | `transfer_id TEXT PRIMARY KEY REFERENCES thread_transfers(transfer_id)`, `prior_state TEXT NOT NULL CHECK(prior_state IN ('source_frozen','package_durable','destination_prepared'))`. Tracks pending discard/unfreeze cleanup obligations when a superseded in-flight transfer is aborted during ownership replay; deleted on `CompleteCleanupAsync` once cleanup finishes. |

#### Authority / Ledger / GitHub (5)

| Table Name | SQLite Mode | Owner / Source | Consistency Class | Primary Key | Columns & Indexes |
|---|---|---|---|---|---|
| `pending_authority_commands` | `STRICT` | `Noe.Authority` (`ModeAAuthoritySchemaSql.cs` & v2 `RawSql.cs`) | `AUTH` | `(command_id)` | `kind`, `payload_digest`, `payload_json`, `actor_user_id`, `state`, `created_at_ms`, `last_error`. Created in v2 migration. |
| `authority_local_state` | `STRICT, WITHOUT ROWID` | `Noe.Authority` (`ModeAAuthoritySchemaSql.cs`, `ModeAStore.cs`, `RestoreService.cs`, v2 `RawSql.cs`) | `L` | `(key)` | `value`. Created in v2 migration and by `RestoreService` if missing; stores `local_peer_id` (legacy column `peer_id`), `peer_incarnation`, `highest_observed_epoch`, `applied_projection_index`, `projection_repair_version`, compatibility keys `quarantined` / `quarantine_reason`, restore keys `restore_quarantined` / `restore_quarantine_reason` / `restore_clear_reason`, and `ordinary_quarantine_reason` (canonical independent key for ordinary quarantine; legacy `authority_quarantine_reason` is atomically migrated and deleted by `ModeAStore.ImportLegacyQuarantine`, strictly separate from `restore_quarantined` / `restore_quarantine_reason`). |
| `handler_calls` | `STRICT` | `Noe.Ledger` (`LedgerSchemaSql.cs` & v2 `RawSql.cs`) | `AUTH` | `(call_identity)` | `handler_run_id`, `operation`, `input_digest`, `script_digest`, `manifest_digest`, `policy_digest`, `resumable`, `completed`, `result_json`, `created_at_ms`, `updated_at_ms`; `CHECK (completed = (result_json IS NOT NULL))`; index `ix_handler_calls_run`. Created in v2 migration. |
| `github_inbox_deliveries` | `STRICT, WITHOUT ROWID` | `Noe.GitHub` (`GitHubInboxStore.cs` & v2 `RawSql.cs`) | `R-APPEND` | `(delivery_id)` | `webhook_id`, `event_id`, `event_name`, `event_type`, `action`, `repository`, `installation_id`, `payload_digest`, `payload_ref`, `content_length`, `signature_verified`, `origin_effect_id`, `authority_term`, `received_at_ms`, `expires_at_ms`; index `ix_github_inbox_deliveries_received` (v2 migration) plus composite index `ix_github_inbox_deliveries_payload_received` on `(payload_digest, received_at_ms)` created at runtime by `GitHubInboxStore.EnsureSchemaAsync` (dropping superseded `ix_github_inbox_deliveries_payload`) for payload-replay detection. Created in v2 migration. |
| `verification_round_metadata` | `STRICT` | `Noe.GitHub` (`SqliteVerificationRoundRows.cs`) | `AUTH` | `(round_key)` | `round_key` FK `REFERENCES verification_rounds(round_key) ON DELETE CASCADE`, `metadata_json`. |

#### Sandboxes / Lifecycle / Bootstrap / Placement / Budget (15)

| Table Name | SQLite Mode | Owner / Source | Consistency Class | Primary Key | Columns & Indexes |
|---|---|---|---|---|---|
| `agent37_create_intents` | `STRICT` | `Noe.Sandboxes` (`Agent37SandboxProvider.cs`) | `AUTH` | `(intent_id)` | `intent_id TEXT PRIMARY KEY`, `first_dispatched_at_ms INTEGER NOT NULL`, `dispatch_digest TEXT NOT NULL`. Lazily initialized on first `CreateAsync` dispatch and committed before `POST` (persisting only SHA-256 `dispatch_digest`, never wire body or one-use credentials); retries never slide the 24 h `IdempotencyWindow` and conflicting key reuse fails closed across restarts. |
| `placement_reservation_meta` | Default | `Noe.Sandboxes` (`SqlitePlacementStore.cs`) | `AUTH` | `(reservation_id)` | `idempotency_key`, `request_fingerprint`, `candidate_kind`, `pool_name`, `runtime_type`, `requires_wake`, `requires_provisioning`, `reason`, `budget_reservation_id`; index `ix_placement_reservation_meta_idem`. |
| `ephemeral_sandboxes` | Default | `Noe.Sandboxes` (`EphemeralSandboxRegistry.cs`) | `AUTH` | `(external_id)` | `local_id`, `generation`, `purpose`, `zero_hosted_work`, `state`, `issued_receipt_id`, `receipt_issued_at_ms`, `created_at_ms`, `deleted_at_ms`, `failed_delete_attempts` (`DEFAULT 0`), `last_delete_error`, `last_delete_attempt_ms`; index `ix_ephemeral_sandboxes_state` on `(state, created_at_ms)`. |
| `sandbox_lifecycle` | Default (EF) | `Noe.Sandboxes` (`SandboxLifecycleStore.cs`) | `AUTH` | `(SandboxId)` | `Generation`, `OwnerEpoch`, `NetBirdPeerId`, `LastHeartbeatMs`, `DeadlineMs`, `DeadlineAction`, `ColdWakeRequired`, `Flushing`, `PauseCommitted`, `ManifestId`, `AckId`, `DeleteIntentKey` (added via runtime `ALTER TABLE` if missing). |
| `sandbox_evacuation_inventory` | Default (EF) | `Noe.Sandboxes` (`SandboxLifecycleStore.cs` / `SqliteSandboxEvacuationInventory.cs`) | `AUTH` | `(SandboxId, Generation)` | `inventory_revision` (`DEFAULT 1`, added via runtime `ALTER TABLE` if missing), `InventoryJson`, `Digest`. |
| `sandbox_inventory_supersessions` | Default (EF) | `Noe.Sandboxes` (`SandboxLifecycleStore.cs` / `SqliteSandboxEvacuationInventory.cs`) | `R-APPEND` | `(AuditEntryId)` | `SandboxId`, `Generation`, `InventoryRevision`, `PreviousInventoryJson`, `RecordedAtMs`. |
| `evacuation_transfer_evidence` | Default (EF) | `Noe.Sandboxes` (`SandboxLifecycleStore.cs` / `EvacuationEvidence.cs`) | `R-APPEND` | `(AckId)` | `EvidenceJson`. |
| `sandbox_bootstrap_tokens` | Default (EF) | `Noe.Sandboxes` (`SqliteBootstrapStore.cs`) | `AUTH` | `(SandboxId)` | `RecordJson`. |
| `sandbox_bootstrap_cleanups` | Default (EF) | `Noe.Sandboxes` (`SqliteBootstrapStore.cs`) | `AUTH` | `(TokenHash)` | `SandboxId`, `setup_key_revocation`, `env_cleanup`. |
| `sandbox_bootstrap_states` | Default (EF) | `Noe.Sandboxes` (`SqliteBootstrapStore.cs`) | `AUTH` | `(ExternalId)` | `StateJson`. |
| `budget_reservation_meta` | Default | `Noe.Sandboxes` (`SqliteBudgetStore.cs`) | `AUTH` | `(reservation_id)` | `period_key`, `idempotency_key`, `released_at_ms`; indexes `ix_budget_reservation_meta_idem` (`WHERE idempotency_key IS NOT NULL`), `ix_budget_reservation_meta_period`. |
| `budget_accruals` | Default | `Noe.Sandboxes` (`SqliteBudgetStore.cs`) | `R-APPEND` | `(accrual_id)` | `period_key`, `sandbox_id`, `reservation_id`, `compute_usd`, `disk_usd`, `snapshot_usd`, `token_usd` (exact `TEXT`), `recorded_at_ms`, `note`; index `ix_budget_accruals_period`. |
| `budget_storage_commitments` | Default | `Noe.Sandboxes` (`SqliteBudgetStore.cs`) | `AUTH` | `(kind, resource_id)` | `size_gb` (exact `TEXT`), `updated_at_ms`. |
| `budget_period_state` | Default | `Noe.Sandboxes` (`SqliteBudgetStore.cs`) | `AUTH` | `(singleton_id)` | `CHECK (singleton_id = 1)`, `period_key`, `period_start_ms`, `period_end_ms`. |
| `budget_reconciliations` | Default | `Noe.Sandboxes` (`SqliteBudgetStore.cs`) | `R-APPEND` | `(period_key)` | `period_start_ms`, `period_end_ms`, `monthly_budget_usd`, `soft_cap_pct`, `dispatch_cap_pct`, `disk_rate_usd`, `snapshot_rate_usd`, `accrued_compute_usd`, `accrued_disk_usd`, `accrued_snapshot_usd`, `accrued_token_usd`, `committed_floor_usd`, `carry_over_reserved_usd` (USD as `TEXT`), `settled_count`, `expired_count`, `released_count`, `reconciled_at_ms`. |

#### Execution (4, all `STRICT`)

| Table Name | SQLite Mode | Owner / Source | Consistency Class | Primary Key | Columns & Indexes |
|---|---|---|---|---|---|
| `execution_attempts_state` | `STRICT` | `Noe.Execution` (`SqliteExecutionEventStateStore.cs`) | `L` | `(attempt_id)` | `run_id`, `thread_id`, `owner_epoch`, `attempt_number`, `status`, `started_at_ms`, `ended_at_ms`, `record_json`, `updated_at_ms`; indexes `ix_execution_attempts_state_run`, `ix_execution_attempts_state_thread_epoch`, `ix_execution_attempts_state_active` (`WHERE status IN ('queued','running')`). |
| `execution_run_facts_state` | `STRICT` | `Noe.Execution` (`SqliteExecutionEventStateStore.cs`) | `R-APPEND` | `(attempt_id)` | `run_id`, `thread_id`, `project_id`, `provider_kind`, `model_id`, `recorded_at_ms`, `record_json`; indexes `ix_execution_run_facts_state_recorded`, `ix_execution_run_facts_state_thread` (`WHERE thread_id IS NOT NULL`). |
| `execution_pending_events` | `STRICT` | `Noe.Execution` (`SqliteExecutionEventStateStore.cs`) | `L` | `(thread_id, run_id)` | `owner_epoch`, `attempt_id`, `last_sequence`, `last_ingest_seq`, `is_terminal`, `pending_sequence`, `completed_stages`, `next_append_index`, `next_effect_index`, `pending_state_json`, `updated_at_ms`; index `ix_execution_pending_events_active` (`WHERE pending_sequence IS NOT NULL`). |
| `execution_pending_retirements` | `STRICT` | `Noe.Execution` (`FourLaneOutbox.cs`) | `L` | `(queue_item_id)` | `effect_id`, `effect_type`, `lane`, `thread_id`, `owner_epoch`, `process_incarnation`, `run_id`, `attempt_id`, `reason`, `was_in_flight`, `envelope_json`, `retired_at_ms`. |

#### Multiplayer (4)

| Table Name | SQLite Mode | Owner / Source | Consistency Class | Primary Key | Columns & Indexes |
|---|---|---|---|---|---|
| `audit_log_meta` | Default | `Noe.Identity` (`MultiplayerSchemaSql.cs`) | `R-APPEND` | `(seq AUTOINCREMENT)` | `audit_id` (`UNIQUE`), `project_id`, `summary`. |
| `aside_messages` | Default | `Noe.Identity` (`MultiplayerSchemaSql.cs`) | `R-APPEND` | `(seq AUTOINCREMENT)` | `event_id` (`UNIQUE`), `thread_id`, `workspace_id`, `author_user_id`, `text`, `created_at_ms`, `is_aside`, `wakes_bot`, `exclude_from_model_context`, `exclude_from_shared_snapshots`, `promoted_event_id`, `promoted_by_user_id`, `promoted_at_ms`; index `ix_aside_messages_thread`. |
| `promoted_messages` | Default | `Noe.Identity` (`MultiplayerSchemaSql.cs`) | `R-APPEND` | `(seq AUTOINCREMENT)` | `event_id` (`UNIQUE`), `thread_id`, `source_aside_event_id` (`UNIQUE`), `promoted_by_user_id`, `text`, `created_at_ms`; index `ix_promoted_messages_thread`. |
| `workspace_member_counts` | Default | `Noe.Identity` (`MultiplayerSchemaSql.cs`) | `AUTH` | `(workspace_id)` | `member_count`. |

#### Oplog (5, all `STRICT`)

| Table Name | SQLite Mode | Owner / Source | Consistency Class | Primary Key | Columns & Indexes |
|---|---|---|---|---|---|
| `oplog_snapshot_bodies` | `STRICT` | `Noe.Mesh` (`OplogSchemaSql.cs`) | `R-APPEND` | `(digest)` | `body` (`BLOB`). |
| `oplog_compaction` | `STRICT, WITHOUT ROWID` | `Noe.Mesh` (`OplogSchemaSql.cs`) | `L` | `(origin_peer_id, incarnation)` | `seq`. |
| `oplog_receipts` | `STRICT, WITHOUT ROWID` | `Noe.Mesh` (`OplogSchemaSql.cs`) | `R-APPEND` | `(origin_peer_id, incarnation, seq)` | `digest` (`BLOB`). Immutable fingerprints retained after payload compaction. |
| `oplog_sync_leases` | `STRICT` | `Noe.Mesh` (`OplogSchemaSql.cs`) | `L` | `(lease_id)` | `origin_peer_id`, `incarnation`, `after_seq`, `through_seq`, `expires_at_ms`; index `ix_oplog_sync_leases_origin`. |
| `oplog_rebase_conflicts` | `STRICT, WITHOUT ROWID` | `Noe.Mesh` (`OplogSchemaSql.cs`) | `L` | `(generation, origin_peer_id, incarnation, seq)` | `entry_json`. |

## 5. Filesystem-Backed Stores

| Path Pattern (relative to `<dataDir>`) | Owner | Format | Durability Discipline | Included in Backup? | Restore / Quarantine Behavior |
|---|---|---|---|---|---|
| `journals/<threadId>/<gen>.jsonl` | `ThreadJournalStore` (`Noe.Data`) | Hash-chained JSONL frames | **fsync-before-reference**: frame flushed to disk before `journal_refs` row commits in `noe.db`. | **Yes** — copied strictly over `[0..byte_end)` from committed `journal_refs` tip, excluding uncommitted tails. | Restored and digest-verified. Recovery quarantines torn/corrupted tail bytes to `<gen>.jsonl.quarantine` (never silently dropped). |
| `journals/<threadId>/<gen>.jsonl.pending` (`*.jsonl.pending`, `*.jsonl.pending.tmp`) | `ThreadJournalStore` (`Noe.Data`) | ASCII decimal committed byte offset (transient fenced-append staging/marker files) | Staged to `<gen>.jsonl.pending.tmp` (`FileMode.CreateNew`, owner-only `0600` on Unix via `JournalPathGuard`), `Flush(flushToDisk: true)`, atomically renamed via `File.Move` to `<gen>.jsonl.pending`, and parent directory fsynced before fenced journal append/replay; deleted + directory fsynced after fenced commit or rollback. | No (transient staging/marker files; backup enumerates committed `*.jsonl` only). | `RecoverPendingAppend` deletes any leftover `*.jsonl.pending.tmp` (incomplete rename); when `*.jsonl.pending` exists, truncates + fsyncs any uncommitted bytes past `durableEnd` (never adopting rejected/cancelled fenced batches as orphans) and deletes the marker. |
| `attachments/cas/sha256/<ab>/<cd>/<fullHex>` | `AttachmentCasStore` (`Noe.Data`) | Immutable content-addressed blobs | Streamed into `.tmp/` with on-the-fly SHA-256, max-bytes check, **fsync before atomic rename**; silent dedupe on collision. | **Yes** — `.tmp/` and symlinks excluded. | Restored and SHA-256 verified before completion. |
| `vault/keys.wrapped.json` (`*.wrapped.json`, `*.wrapped`) | `Noe.Vault` / `BackupService` | Wrapped vault key metadata | Written atomically; plaintext master keys are forbidden anywhere in `<dataDir>` or `vault/`. | **Yes** (fail-closed scan refuses backup if any plaintext key file is found). | Restored as wrapped metadata only; user unlock required to access secrets. |
| `netbird/identity-bindings.json` | `NetBirdIdentityBindingStore` (`Noe.Vpn`) | JSON (`Dictionary<string, string>`) | Serialized with `identity-bindings.json.lock` (`FileShare.None`), temp file + `Flush(flushToDisk: true)` + atomic `File.Move`, `0600` on Unix. | No (VPN control-plane binding state). | Node-local mapping between `PeerId` and NetBird peer ID. |
| `netbird/setup-key-<sha256>.json` | `NetBirdSetupKeyStore` (`Noe.Vpn`) | JSON (`NetBirdSetupKeyMetadata`) | One file per key ID (metadata only, never plaintext setup key); temp file + `Flush(flushToDisk: true)` + atomic `File.Move`, `0600` on Unix. | No (VPN setup-key revocation tracking). | Pending entries (`Revoked = false`) recovered on startup by `NetBirdSetupKeyRevocationWorker`. |
| `netbird/handled-dead-letters.json` | `NetBirdSetupKeyStore` (`Noe.Vpn`) | JSON (`Dictionary<string, string>`) | Maps handled dead-letter queue item IDs to key IDs; temp file + `Flush(flushToDisk: true)` + atomic `File.Move`, `0600` on Unix. | No (node-local worker dedupe state). | Prevents reprocessing already-handled setup-key revocation dead letters across restarts. |
| `quarantine.json` | `RestoreService` (`Noe.Data`) | JSON (`RestoreQuarantineState`) | Written durably via atomic write + fsync on every restore. | No (created on restore, not backed up as domain state). | Marks restored node quarantined with new `PeerIncarnationId`, `externalEffectsDisabled: true`, `authorityClaimDisabled: true`. |
| `rebuildable-caches.marker.json` | `RestoreService` (`Noe.Data`) | JSON (`RebuildableCacheMarker`) | Written durably on restore. | No (generated on restore). | Flags `alta-cache.sqlite3` and `search.sqlite3` for rebuild on first boot. |
| `noe.db.lock` (and `noe-stream.db.lock`) | `SqliteDatabaseLockFile` (`Noe.Data`) | Exclusive OS file lock (`FileShare.None`) containing PID/host/timestamp | Inode intentionally left in place on dispose (avoids unlinking a new owner's lock). | No (runtime lock file). | Acquired fresh by `NoeDbInitializer` and `SqliteWriterActor` on startup. |
| `git/` (bare repos, worktrees, bundles) | `Noe.Git` / `BackupService` | Git repositories & exported bundles | Checkpoints stored under `refs/noe/checkpoints/<thread>/<seq>` without mutating `HEAD` or live index. | **Yes** — optional `IBackupGitBundleExporter` + files under `git/` included as `BackupArtifactKind.GitBundle`. | Restored under `git/`; transfer conflicts isolated under `refs/heads/noe/conflict/` or `refs/noe/conflict/`. |
| `project-copies/<project>/copy.json`, `*.pack` | `ProjectCheckouts` (`Noe.Host`) | JSON and Git packs | A server sends one pack after each step that changes files; pack `Flush(flushToDisk: true)`, then atomic `File.Move` of `copy.json`. The epoch in it fences servers that lost the project. | **Yes** — `BackupArtifactKind.ProjectCopy`. | The next server rebuilds the checkout from it. See [where project files live](architecture.md#where-project-files-live). |
| `backups/backup-<genId>/` | `BackupService` (`Noe.Data`) | Self-contained generation dir + canonical `manifest.json` | Staged in `.staging-<genId>/`, verified cryptographically while barrier is released, then atomically renamed to `backup-<genId>/`. | N/A (backup destination). | Verified in full (manifest digest, per-file SHA-256, no extra files, no symlinks, no plaintext keys) *before* touching target restore dir. |

## 6. Schema-Alignment Status & Remaining Distinctions

### 6.1 Resolved / Aligned in Schema v2 (`20261218000002_AddAlignedStoreColumns`) & Store Updates

1. **`provider_grants.project_id`:** Added nullable `project_id TEXT` in v2 (`AddAlignedStoreColumns`), matching `MultiplayerSchemaSql.cs`.
2. **`hlc_state`:** `SqliteHlcStore` (`src/Noe.Mesh/Crdt/HlcStore.cs`) now uses canonical `STRICT` snake_case `(peer_id, incarnation, physical_ms, logical, updated_at_ms)` matching D01. Any legacy camelCase table is renamed to `hlc_state_legacy` on initialization.
3. **`authority_terms` & `authority_log`:** `ModeAAuthoritySchemaSql.cs` now matches D01 (`STRICT`, `term`, `authority_peer_id`, `start_log_index`, `step_up_request_id`, `owner_thread_id`, `owner_peer_id`, `owner_epoch`). `ModeAStore.Migration.cs` renames/adds columns on legacy tables.
4. **`journal_refs`:** `SqliteJournalReferenceStore` (`src/Noe.Data/Journals/IJournalReferenceStore.cs`) now emits the canonical 10-column per-frame schema with PK `(thread_id, generation, seq)` and `ux_journal_refs_frame` on `frame_id`. `BackupService.ReadJournalReferencesFromDatabase` queries `frame_sha256` and rejects pre-migration `sha256`-only tables.
5. **`effects` & `effect_attempts`:** v2 adds nullable `effects.payload_digest` and `effects.external_idempotency_key`; both tables now match `LedgerSchemaSql.cs` (`STRICT`, `effect_state`, `TEXT attempt_id`, `attempt_number`, `authority_term`, `request_digest`, `response_code`, `response_digest`, `completed_at_ms`, `error_message`). `LedgerSchemaInitializer.cs` upgrades legacy `state` -> `effect_state` and renames legacy `attempt_no` tables to `legacy_effect_attempts` before importing.
6. **`compaction_adoptions`:** `SqliteCompactionAdoptionStore` now creates canonical D01 `compaction_adoptions` with PK `(provider_thread_id, copy_id)` and moves any legacy PK-`(intent_id)` table to companion `compaction_adoption_records` (§4.4).
7. **`command_receipts`:** `CommandReceiptSchemaSql` (`src/Noe.Execution/Admission/SqliteCommandReceiptStore.cs`) matches D01 (`STRICT`, `recorded_at_ms`, `ix_command_receipts_thread_recorded`, `ux_command_receipts_thread_command`), while tolerating legacy `created_at_ms` tables.
8. **`stacked_pr_chains`:** `IPrStackStore` (`src/Noe.Agents/Stacks/IPrStackStore.cs`) now creates canonical D02 `stacked_pr_chains` (`ux_stacked_pr_chains_work_item_id`, `ix_stacked_pr_chains_project_repo`), imports any rows from legacy `pr_stacks` once, and renames `pr_stacks` to `pr_stacks_legacy`.

### 6.2 Remaining Intentional & Known Distinctions

1. **`inbox_receipts` (`STRICT, WITHOUT ROWID` vs EF rebuild):** v2's `InboxReceiptsV2RebuildSql` rebuilds `inbox_receipts` inside the migration transaction with identical columns, `DEFAULT ''`/`0` values, nullable `status`/`expires_at_ms`, PK `(source, delivery_id)`, and indexes (`ix_inbox_receipts_received_at`, `ix_inbox_receipts_webhook_id`) as `LedgerSchemaSql.cs`, **except** v2 omits `STRICT, WITHOUT ROWID` (whereas standalone `LedgerSchemaSql.Create` declares `STRICT, WITHOUT ROWID`). `LedgerSchemaInitializer.cs` renames legacy tables lacking `webhook_id` to `legacy_inbox_receipts` and imports rows; `SqliteBootstrapStore.cs` runs `ALTER TABLE inbox_receipts ADD COLUMN status TEXT` if missing.
2. **`calls` (EF v1/v2) vs `handler_calls` (runtime `Noe.Ledger`):** `NoeDbContext` retains D02 `calls` (with `step_key`, `item_key`, `effect_id`, `state`, `authority_term`), while runtime `Noe.Ledger` (`LedgerSchemaSql.cs`) and v2 migration `AddAlignedStoreColumns` create and use companion `handler_calls` (`STRICT`, PK `(call_identity)`, `ix_handler_calls_run`).
3. **`handler_versions`, `handler_runs`, `wait_subscriptions` supplemental runtime columns:** `DurableEventsSchemaSql.Create` (`src/Noe.Events/Execution/SqliteExecutionStores.cs`) declares extra `STRICT` columns in `CREATE TABLE IF NOT EXISTS`, and `DurableEventsSchemaSql.Apply` (`DurableEventsSchemaInitializer`) adds them idempotently via `ALTER TABLE ... ADD COLUMN` on existing EF-migrated tables:
   - `handler_versions`: adds `name`, `script_source`, `default_routing`, `updated_at_ms`.
   - `handler_runs`: adds `attempt`, `handler_index`, `event_type`, `event_json`, `subject`, `ordering_key`, `script_digest`, `manifest_digest`, `policy_digest`, `updated_at_ms`.
   - `wait_subscriptions`: adds `handler_id`, `result_json`, `timeout_seconds`.
4. **Runtime schema upgrades outside EF migrations:**
   - `drive_learning_proposals.workspace_id`: `MultiplayerSchemaSql.cs` and `MultiplayerSchemaInitializer` add `workspace_id TEXT NOT NULL DEFAULT ''` (via `CREATE TABLE` and idempotent runtime `ALTER TABLE`; `''` marks a legacy proposal with no workspace).
   - `github_inbox_deliveries`: `GitHubInboxStore.EnsureSchemaAsync` drops superseded `ix_github_inbox_deliveries_payload` and creates composite `ix_github_inbox_deliveries_payload_received` on `(payload_digest, received_at_ms)` at runtime.
   - `deletion_receipts`: `SandboxLifecycleStore.cs` adds nullable `superseded_at_ms INTEGER` via `ALTER TABLE`, drops `ux_deletion_receipts_sandbox_gen`, and creates a filtered unique index on `(sandbox_id, sandbox_generation) WHERE superseded_at_ms IS NULL`.
   - `base_snapshots`: `SqliteBaseSnapshotStore.cs` drops `ux_base_snapshots_stamp_digest`, creates `ux_base_snapshots_pool_stamp_digest` + `ux_base_snapshots_pool_active` (`WHERE state = 'active'`), and persists `reap_pending` (`BaseSnapshotState.ReapPending`).
   - `sandbox_lifecycle.DeleteIntentKey` and `sandbox_evacuation_inventory.inventory_revision` (`DEFAULT 1`): added via runtime `ALTER TABLE` in `SandboxLifecycleStore.cs` when absent.
5. **Companion tables outside `NoeDbContext`:** All 37 tables listed in §4.4 remain outside `NoeDbContext.DomainTableCount` (`100`). Only 4 (`pending_authority_commands`, `authority_local_state`, `handler_calls`, `github_inbox_deliveries`) are created by v2 migration `AddAlignedStoreColumns`; the other 33 are created lazily by their owning stores.
6. **`budget_reservations` numeric affinity:** `SqliteBudgetStore.cs` stores USD columns explicitly as exact invariant-culture `TEXT`; EF Core's `BudgetReservationEntity` maps them as `decimal` (which SQLite also stores as `TEXT`).
7. **`task_folders` strictness:** `ITaskFolderStore` (`src/Noe.Agents/Stacks/ITaskFolderStore.cs`) matches D01 columns without `STRICT`.
8. **Legacy/transient table names in migrations & initializers (not active tables):** `ef_temp_inbox_receipts` (dropped during v2 rebuild), `__noe_v2_carry_inbox_receipts` and transient carry column prefix `__noe_v2_carry_*` (created and dropped by `NoeDbInitializer` when setting aside pre-added v2 columns across v1→v2 upgrade; crash-resumable), `pr_stacks_legacy`, `hlc_state_legacy`, `legacy_effect_attempts`, `legacy_inbox_receipts`.
9. **Checkpoint Git Ref Naming (`D12` vs Plan §20.5):** `src/Noe.Git/Worktrees/GitCheckpointManager.cs` defines `RefRoot = "refs/noe/checkpoints/"` (`refs/noe/checkpoints/<thread>/<seq>`), whereas Plan §20.5 wrote `refs/noe/ckpt/...`. All source and unit test literals have been aligned to `refs/noe/checkpoints/`.
