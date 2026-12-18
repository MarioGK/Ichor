# Persistence & Consistency Matrix

Authoritative inventory of all Noe SQLite tables, filesystem-backed stores, durability settings, backup tiers, and known schema-alignment drift items (Plan §5.1, §5.2, §5.9, §5.10, §5.11, §21, §25).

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

| Category | Count | Location |
|---|---:|---|
| Part 1 EF Core domain tables (D01) | 49 | `noe.db` |
| Part 2 EF Core domain tables (D02) | 48 | `noe.db` |
| Raw `STRICT` SQL domain tables (D05/D06) | 3 | `noe.db` (`queue_items`, `dedupe_receipts`, `ui_outbox`) |
| **Total `noe.db` domain tables** | **100** | **`NoeDbContext.DomainTableCount`** |
| Metadata & EF Core housekeeping tables | 3 | `noe.db` (`noe_schema_meta`, `__EFMigrationsHistory`, `__EFMigrationsLock`) |
| Tier 2 stream & presence tables | 3 | `noe-stream.db` (`stream_events`, `stream_meta`, `presence`) |

## 4. Complete Table Matrix

<!-- ACTIVE_DOMAIN_TABLES_START -->

### 4.1 Tier 1 — `noe.db` Domain Tables (100)

| Table Name | Tier/DB | Group | Owner Assembly | Consistency Class | Primary Key | Included in Backup? | Notes / Schema Drift |
|---|---|---|---|---|---|---|---|
| `peers` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `R-LWW` | `(peer_id, incarnation)` | Yes | Mesh peer identity; restore mints new `incarnation`. Retirement is `AUTH`. |
| `oplog` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `R-APPEND` | `(origin_peer_id, incarnation, seq)` | Yes | Immutable replicated op dot. Skewed HLC (>5 min ahead) sets `quarantined`. Matches `OplogSchemaSql`. |
| `peer_cursors` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `R-LWW` | `(peer_id, origin_peer_id, origin_incarnation)` | Yes | Monotone gap-free watermark; drives tombstone retirement. Matches `OplogSchemaSql`. |
| `snapshot_generations` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `R-APPEND` | `(generation)` | Yes | Oplog compaction snapshot metadata; unique `snapshot_id`. Matches `OplogSchemaSql`. |
| `authority_log` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Authority` | `AUTH` | `(log_index)` | Yes | Drift: `ModeAAuthoritySchemaSql` uses `term_epoch`/`holder_peer_id` and omits `owner_*` fence columns. |
| `authority_terms` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Authority` | `AUTH` | `(term)` | Yes | Drift: `ModeAAuthoritySchemaSql` uses `term_epoch`/`holder_peer_id` and omits `start_log_index`/`step_up_request_id`. |
| `hlc_state` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Mesh` | `L` | `(peer_id)` | Yes | Drift: `SqliteHlcStore` uses camelCase columns `(peerId, physicalMs, logical, nodeId)` vs D01 snake_case + `incarnation`/`updated_at_ms`. |
| `users` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(user_id)` | Yes | PBKDF2-SHA256 `password_verifier` only; never plaintext passwords. |
| `workspaces` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(workspace_id)` | Yes | Multiplayer workspace metadata. |
| `workspace_members` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(workspace_id, user_id)` | Yes | Role (`owner\|collaborator\|viewer`) changes are `AUTH`. |
| `workspace_projects` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `R-SET` | `(workspace_id, project_id)` | Yes | Observed-remove set with `dot_*` add dot and `removed_at_ms` tombstone. |
| `invites` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(invite_id)` | Yes | Stores SHA-256 `token_hash` only; never plaintext token. |
| `app_sessions` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(session_id)` | Yes | Stores SHA-256 `token_hash` only; revocation replicates immediately. |
| `devices` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(device_id)` | Yes | User device registration (`desktop\|browser\|pwa`). |
| `shared_snapshots` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(snapshot_id)` | Yes | Frozen share link; stores `hmac_digest` only, never link token. |
| `user_notes` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `R-CAS` | `(user_id, project_id)` | Yes | Private per-user project notes; `version` CAS token. |
| `drive_learning_proposals` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(proposal_id)` | Yes | Proposed `BOT.md`/`TEAM.md` patch awaiting owner decision. |
| `provider_grants` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `AUTH` | `(grant_id)` | Yes | Drift: `MultiplayerSchemaSql` adds nullable `project_id TEXT` column not present in D01 EF entity. |
| `audit_log` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Identity` | `R-APPEND` | `(audit_id)` | Yes | Immutable audit record; details stored as `details_digest`. |
| `projects` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(project_id)` | Yes | Project descriptor fields merged by `lww_hlc`. |
| `project_bots` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `DET-ID` | `(bot_thread_id)` | Yes | Deterministic `ThreadId.ForProjectBot(project_id)` + `UNIQUE(project_id)`. |
| `drive_files` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-CAS` | `(file_id)` | Yes | `UNIQUE(project_id, path)`; `version` CAS token. |
| `drive_revisions` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(file_id, version)` | Yes | Immutable retained Drive file revisions. |
| `drive_conflicts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-CAS` | `(conflict_id)` | Yes | Visible conflict copy created when a CAS write loses. |
| `repositories` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Git` | `R-LWW` | `(repository_id)` | Yes | Git repository attached to a project. |
| `task_folders` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Agents` | `DET-ID` | `(work_item_id)` | Yes | Multi-repo task folder descriptor. `ITaskFolderStore` DDL omits `STRICT`. |
| `threads` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(thread_id)` | Yes | Thread descriptor (`title`, `status`, `visibility`). Ownership is in `thread_owners`. |
| `thread_owners` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(thread_id, owner_epoch)` | Yes | Partial unique index enforces one current (`superseded_at_ms IS NULL`) owner per thread. Matches `SqliteTransferStore`. |
| `provider_instances` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(instance_id)` | Yes | Nullable scope uniqueness via two partial unique indexes (project-scoped vs global). |
| `provider_accounts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `AUTH` | `(account_id)` | Yes | References vault `secret_id`; never stores credentials. |
| `provider_sessions` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(instance_id, native_session_id)` | Yes | Owner-written, epoch-fenced native session mapping. |
| `native_heads` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(provider_thread_id)` | Yes | Current native session pointer + `head_digest` for compaction adoption recovery. |
| `provider_threads` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(provider_thread_id)` | Yes | Provider-side conversation lifecycle (`active\|copy\|retired`). |
| `runs` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(run_id)` | Yes | Owner-written, epoch-fenced run record. |
| `run_attempts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(attempt_id)` | Yes | Per-provider-generation attempt + token accounting. |
| `provider_turns` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(turn_id)` | Yes | Provider turn pointing to journal generation/frame range. |
| `command_receipts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `AUTH` | `(command_id)` | Yes | Durable command admission receipt written in command transaction. |
| `journal_generations` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(thread_id, generation)` | Yes | Tracks open/sealed/quarantined JSONL journal generation files. |
| `journal_refs` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(thread_id, generation, seq)` | Yes | Drift: `SqliteJournalReferenceStore` uses PK `(thread_id, generation)` with `sha256` (no `frame_id`, `owner_epoch`, `prev_sha256`, `recovered_orphan`, `committed_at_ms`). |
| `attachment_manifests` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-APPEND` | `(attachment_id)` | Yes | References SHA-256 blob in `attachments/cas/sha256/`. |
| `checkpoints` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Git` | `R-APPEND` | `(thread_id, ordinal)` | Yes | Drift: D12 writes `refs/noe/checkpoints/<thread>/<seq>` vs plan §20.5 `refs/noe/ckpt/...`. |
| `checkpoint_gaps` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Git` | `R-APPEND` | `(thread_id, ordinal, path)` | Yes | Non-restorable checkpoint paths unless user approved exclusion. |
| `worktree_leases` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Git` | `AUTH` | `(lease_id)` | Yes | Single live writer per worktree fenced by monotonic `fence_token`. |
| `work_items` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` | `R-LWW` | `(work_item_id)` | Yes | Multi-project unit of work driven by a Project Bot. |
| `compaction_adoptions` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(provider_thread_id, copy_id)` | Yes | Drift: `SqliteCompactionAdoptionStore` uses PK `(intent_id)` + JSON generated columns. |
| `context_handoffs` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(handoff_id)` | Yes | Zero-LLM handoff payload (<= 64 KiB UTF-8); only `state` advances. |
| `handoff_deliveries` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(delivery_id)` | Yes | Two-phase delivery with `confirmed_unsent` recovery state. |
| `thread_transfers` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `AUTH` | `(transfer_id)` | Yes | 7-state migration; partial unique index limits one in-flight transfer per thread. Matches `SqliteTransferStore`. |
| `import_receipts` | Tier 1 (`noe.db`) | Part1 | `Noe.Data` / `Noe.Compaction` | `DET-ID` | `(import_id)` | Yes | Deterministic import ID so re-imports converge to one row. |
| `sandboxes` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(sandbox_id)` | Yes | Provisioned sandbox instance metadata & runtime settings. |
| `sandbox_intents` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(intent_id)` | Yes | Idempotent provisioning intent keyed by `Idempotency-Key`. |
| `placement_reservations` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(reservation_id)` | Yes | Atomic placement reservation for CPU slots, RAM, disk, budget. |
| `lifecycle_holds` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(hold_id)` | Yes | Protected hold blocking sandbox idle sleep. |
| `evacuation_manifests` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `R-APPEND` | `(manifest_id)` | Yes | Generation-bound manifest required before sandbox deletion. |
| `evacuation_acks` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `R-APPEND` | `(ack_id)` | Yes | Generation-bound replication acknowledgement for evacuation. |
| `deletion_receipts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `R-APPEND` | `(receipt_id)` | Yes | Authorizes destructive sandbox deletion and mesh cleanup. |
| `base_snapshots` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(snapshot_id)` | Yes | Content-addressed credential-free golden snapshot metadata. |
| `snapshot_dependencies` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(snapshot_id, dependent_kind, dependent_id)` | Yes | Live dependents preventing orphan reaping of base snapshots. |
| `budget_reservations` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Sandboxes` | `AUTH` | `(reservation_id)` | Yes | Drift: `SqliteBudgetStore` stores USD columns as exact `TEXT` and creates 5 companion tables. |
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
| `inbox_receipts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `R-APPEND` | `(source, delivery_id)` | Yes | Drift: `LedgerSchemaSql` uses `(source, delivery_id, payload_digest, status, received_at_ms, expires_at_ms)` vs expanded D02 columns. |
| `routing_decisions` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `R-APPEND` | `(decision_id)` | Yes | Persisted 3-way event routing decision (`react\|context\|ignore`). |
| `coalescing_buckets` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(bucket_key)` | Yes | Deadline-bounded event coalescing bucket. |
| `handlers` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(handler_id)` | Yes | Reactive event handler identity and circuit-breaker state. |
| `handler_versions` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(handler_version_id)` | Yes | Immutable handler script version, digest, and CAS refs. |
| `handler_runs` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(handler_run_id)` | Yes | Execution record for a reactive handler run. |
| `calls` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(call_identity)` | Yes | Drift: `LedgerSchemaSql` creates `handler_calls` with a subset of D02 `calls` columns. |
| `wait_subscriptions` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(wait_id)` | Yes | One-shot `events.waitFor` subscription. |
| `effects` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `AUTH` | `(effect_id)` | Yes | Restore sets non-terminal rows to `outcome_unknown`. Drift: `LedgerSchemaSql` uses `state`, `payload_digest`, `external_idempotency_key` vs D02 `effect_state`. |
| `effect_attempts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` / `Noe.Ledger` | `R-APPEND` | `(attempt_id)` | Yes | Drift: `LedgerSchemaSql` uses `INTEGER AUTOINCREMENT attempt_id`, `attempt_no`, `term`, `finished_at_ms`, `detail` vs D02 `TEXT` + digest columns. |
| `verification_rounds` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(round_key)` | Yes | Trusted C# `VerificationRound` reducer state. |
| `check_attempts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(check_attempt_id)` | Yes | Individual check execution attempt tied to a round. |
| `evidence_records` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(evidence_id)` | Yes | Immutable verification evidence joining checks, QA, Review, approvals. |
| `review_findings` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(finding_id)` | Yes | Structured code-review finding tracked against head SHA. |
| `approval_records` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(approval_id)` | Yes | Immutable human approval record for protected paths / overrides. |
| `merge_intents` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(merge_intent_id)` | Yes | Serialized merge intent executed via Merge Queue / strict protection. |
| `stacked_pr_chains` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `AUTH` | `(chain_id)` | Yes | Stacked PR chain metadata. Note: `IPrStackStore` separately creates `pr_stacks`. |
| `run_facts` | Tier 1 (`noe.db`) | Part2 | `Noe.Data` | `R-APPEND` | `(fact_id)` | Yes | PII-free execution telemetry fact replacing `StatisticsArchiveStore`. |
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
| `noe_schema_meta` | Tier 1 (`noe.db`) | Meta | `Noe.Data` (D03) | `L` | `(key)` | Yes | Stores `schema_version`, `app_version`, `created_at_ms`. Paired with `PRAGMA user_version`. |
| `__EFMigrationsHistory` | Tier 1 (`noe.db`) | Meta | EF Core / `Noe.Data` | `L` | `(MigrationId)` | Yes | Guarded by `NoeDbInitializer` (`NoeNewerSchemaException` on unknown migration). |
| `__EFMigrationsLock` | Tier 1 (`noe.db`) | Meta | EF Core / `Noe.Data` | `L` | `(Id)` | Yes | Transient EF Core migration lock table. |

### 4.3 Tier 2 — `noe-stream.db` Tables (3)

| Table Name | Tier/DB | Group | Owner Assembly | Consistency Class | Primary Key | Included in Backup? | Notes / Schema Drift |
|---|---|---|---|---|---|---|---|
| `stream_events` | Tier 2 (`noe-stream.db`) | Stream | `Noe.Queues` (D06) | `R-APPEND` | `(stream_seq)` | Optional | Raw `STRICT` SQL in `src/Noe.Queues/Sql/stream.sql`. Unique `(source_db, source_rev) WHERE source_rev IS NOT NULL`. |
| `stream_meta` | Tier 2 (`noe-stream.db`) | Stream | `Noe.Queues` (D06) | `L` | `(key)` | Optional | Raw `STRICT, WITHOUT ROWID`. Seeds `retention_floor = 0`. |
| `presence` | Tier 2 (`noe-stream.db`) | Stream | `Noe.Queues` (D06) | `L` | `(workspace_id, user_id, conn_id)` | Optional | Raw `STRICT, WITHOUT ROWID`. Ephemeral (`online\|away\|typing` + `typing_until_ms`). |

## 5. Filesystem-Backed Stores

| Path Pattern (relative to `<dataDir>`) | Owner | Format | Durability Discipline | Included in Backup? | Restore / Quarantine Behavior |
|---|---|---|---|---|---|
| `journals/<threadId>/<gen>.jsonl` | `ThreadJournalStore` (`Noe.Data`) | Hash-chained JSONL frames | **fsync-before-reference**: frame flushed to disk before `journal_refs` row commits in `noe.db`. | **Yes** — copied strictly over `[0..byte_end)` from committed `journal_refs` tip, excluding uncommitted tails. | Restored and digest-verified. Recovery quarantines torn/corrupted tail bytes to `<gen>.jsonl.quarantine` (never silently dropped). |
| `attachments/cas/sha256/<ab>/<cd>/<fullHex>` | `AttachmentCasStore` (`Noe.Data`) | Immutable content-addressed blobs | Streamed into `.tmp/` with on-the-fly SHA-256, max-bytes check, **fsync before atomic rename**; silent dedupe on collision. | **Yes** — `.tmp/` and symlinks excluded. | Restored and SHA-256 verified before completion. |
| `vault/keys.wrapped.json` (`*.wrapped.json`, `*.wrapped`) | `Noe.Vault` / `BackupService` | Wrapped vault key metadata | Written atomically; plaintext master keys are forbidden anywhere in `<dataDir>` or `vault/`. | **Yes** (fail-closed scan refuses backup if any plaintext key file is found). | Restored as wrapped metadata only; user unlock required to access secrets. |
| `quarantine.json` | `RestoreService` (`Noe.Data`) | JSON (`RestoreQuarantineState`) | Written durably via atomic write + fsync on every restore. | No (created on restore, not backed up as domain state). | Marks restored node quarantined with new `PeerIncarnationId`, `externalEffectsDisabled: true`, `authorityClaimDisabled: true`. |
| `rebuildable-caches.marker.json` | `RestoreService` (`Noe.Data`) | JSON (`RebuildableCacheMarker`) | Written durably on restore. | No (generated on restore). | Flags `alta-cache.sqlite3` and `search.sqlite3` for rebuild on first boot. |
| `noe.db.lock` (and `noe-stream.db.lock`) | `SqliteDatabaseLockFile` (`Noe.Data`) | Exclusive OS file lock (`FileShare.None`) containing PID/host/timestamp | Inode intentionally left in place on dispose (avoids unlinking a new owner's lock). | No (runtime lock file). | Acquired fresh by `NoeDbInitializer` and `SqliteWriterActor` on startup. |
| `git/` (bare repos, worktrees, bundles) | `Noe.Git` / `BackupService` | Git repositories & exported bundles | Checkpoints stored under `refs/noe/checkpoints/<thread>/<seq>` without mutating `HEAD` or live index. | **Yes** — optional `IBackupGitBundleExporter` + files under `git/` included as `BackupArtifactKind.GitBundle`. | Restored under `git/`; transfer conflicts isolated under `refs/heads/noe/conflict/` or `refs/noe/conflict/`. |
| `backups/backup-<genId>/` | `BackupService` (`Noe.Data`) | Self-contained generation dir + canonical `manifest.json` | Staged in `.staging-<genId>/`, verified cryptographically while barrier is released, then atomically renamed to `backup-<genId>/`. | N/A (backup destination). | Verified in full (manifest digest, per-file SHA-256, no extra files, no symlinks, no plaintext keys) *before* touching target restore dir. |
| `upstream/<StoreName>/...` | `BackupService` (`Noe.Data`) | Upstream CodeAlta authoritative stores | Copied from `BackupService.UpstreamAuthoritativeStores` (see `docs/upstream-storage-inventory.md`). | **Yes** (5 listed authoritative stores only; rebuildable caches excluded). | Restored alongside `noe.db`; rebuildable caches remain excluded and marked via `rebuildable-caches.marker.json`. |

## 6. Known Drift & Schema-Alignment Notes

These mismatches exist between the canonical EF Core schema in `src/Noe.Data/` (D01/D02) and standalone `CREATE TABLE IF NOT EXISTS` DDL emitted by downstream packet initializers. None block the current packet-level unit tests (which run against isolated DBs), but they must be reconciled in a dedicated schema-alignment migration before unified runtime composition:

1. **`src/Noe.Identity/Multiplayer/MultiplayerSchemaSql.cs`:**
   - Adds nullable column `provider_grants.project_id TEXT` (absent in D01 `ProviderGrantEntity`).
   - Adds 4 companion tables outside `NoeDbContext`: `audit_log_meta`, `aside_messages`, `promoted_messages`, `workspace_member_counts`.
2. **`src/Noe.Mesh/Oplog/OplogSchemaSql.cs`:**
   - First 3 tables (`oplog`, `peer_cursors`, `snapshot_generations`) match D01.
   - Adds 5 companion tables outside `NoeDbContext`: `oplog_snapshot_bodies`, `oplog_compaction`, `oplog_receipts`, `oplog_sync_leases`, `oplog_rebase_conflicts`.
3. **`src/Noe.Data/Journals/IJournalReferenceStore.cs` (`SqliteJournalReferenceStore`):**
   - Creates `journal_refs` with PK `(thread_id, generation)` and columns `(thread_id, generation, seq, byte_end, sha256)`, whereas D01 EF Core defines PK `(thread_id, generation, seq)` with `frame_id`, `owner_epoch`, `frame_sha256`, `prev_sha256`, `recovered_orphan`, `committed_at_ms`. `BackupService.ReadJournalReferencesFromDatabase` currently queries the `SqliteJournalReferenceStore` column shape (`sha256`).
4. **`src/Noe.Mesh/Crdt/HlcStore.cs` (`SqliteHlcStore`):**
   - Uses camelCase columns `(peerId, physicalMs, logical, nodeId)` with PK `(peerId)`, whereas D01 EF Core defines snake_case `(peer_id, incarnation, physical_ms, logical, updated_at_ms)` with PK `(peer_id)`.
5. **`src/Noe.Authority/ModeA/ModeAAuthoritySchemaSql.cs`:**
   - `authority_terms` uses `term_epoch` / `holder_peer_id` (omits `start_log_index`, `step_up_request_id`).
   - `authority_log` uses `term_epoch` / `holder_peer_id` (omits `owner_thread_id`, `owner_peer_id`, `owner_epoch`).
   - Adds 2 companion tables outside `NoeDbContext`: `pending_authority_commands`, `authority_local_state` (`BackupService` reads `peer_id` / `peer_incarnation` from `authority_local_state`).
6. **`src/Noe.Ledger/LedgerSchemaSql.cs`:**
   - `effects`: uses `state`, `payload_digest`, `external_idempotency_key` (D02 uses `effect_state` and omits `payload_digest`/`external_idempotency_key`).
   - `effect_attempts`: uses `INTEGER PRIMARY KEY AUTOINCREMENT attempt_id`, `attempt_no`, `term`, `finished_at_ms`, `detail` (D02 uses `TEXT attempt_id`, `attempt_number`, `authority_term`, `request_digest`, `response_code`, `response_digest`, `completed_at_ms`, `error_message`).
   - `inbox_receipts`: omits `webhook_id`, `event_name`, `payload_ref`, `content_length`, `signature_verified`, `event_id`, `origin_effect_id`, `authority_term`; adds `status`, `expires_at_ms`.
   - Creates `handler_calls` instead of D02 `calls` (omits `step_key`, `item_key`, `effect_id`, `state`, `authority_term`).
7. **`src/Noe.Sandboxes/Budget/SqliteBudgetStore.cs`:**
   - Stores USD amounts as exact invariant-culture `TEXT` (matching SQLite exact decimal intent; verify EF Core `decimal` converter behavior in `BudgetReservationEntityConfiguration`).
   - Adds 5 companion tables outside `NoeDbContext`: `budget_reservation_meta`, `budget_accruals`, `budget_storage_commitments`, `budget_period_state`, `budget_reconciliations`.
8. **`src/Noe.Compaction/Transfer/SqliteTransferStore.cs`:**
   - `thread_transfers` and `thread_owners` match D01.
   - Adds 1 companion table outside `NoeDbContext`: `thread_transfer_snapshots`.
9. **`src/Noe.Compaction/Background/SqliteCompactionAdoptionStore.cs`:**
   - Uses PK `(intent_id)` with `record_json` and SQLite JSON-generated columns rather than D01 composite PK `(provider_thread_id, copy_id)` with flat columns.
10. **`src/Noe.Agents/Stacks/IPrStackStore.cs` & `ITaskFolderStore.cs`:**
    - `IPrStackStore` creates `pr_stacks` (separate from D02 `stacked_pr_chains`).
    - `ITaskFolderStore` creates `task_folders` matching D01 columns, without `STRICT`.
11. **Checkpoint Git Ref Naming (`D12` vs Plan §20.5):**
    - `src/Noe.Git/Worktrees/GitCheckpointManager.cs` defines `RefRoot = "refs/noe/checkpoints/"` (`refs/noe/checkpoints/<thread>/<seq>`), whereas Plan §20.5 wrote `refs/noe/ckpt/...`. Four unit test files still reference `refs/noe/ckpt/`: `tests/Noe.UnitTests/Git/GitTransferPackageTests.cs`, `tests/Noe.UnitTests/Sandboxes/SandboxLifecycleTests.cs`, `tests/Noe.UnitTests/Contracts/AgentContractsTests.cs`, and `tests/Noe.UnitTests/Contracts/SandboxContractsTests.cs`.
