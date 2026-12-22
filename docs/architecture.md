# Noe Architecture

This guide summarizes how Noe's subsystems fit together in the web-native **Blazor SSR + SignalR** platform. For setup, recipes, specialists, packaging, and workspaces see [quickstart-homelab.md](quickstart-homelab.md), [packaging.md](packaging.md), [events-cookbook.md](events-cookbook.md), [specialists.md](specialists.md), and [multiplayer.md](multiplayer.md).

---

## 1. System Topology

```mermaid
flowchart TB
    subgraph Clients["User surfaces: Full Web-Native Blazor SSR + Interactive Server (SignalR) & Online-Only PWA"]
        Browser["Desktop Browser / Installed PWA<br/>(HTTPS + HTTP/2, Monaco 0.58.0)"]
        Phone["Mobile PWA<br/>(online-only sw.js, /_noe/version, VAPID Push)"]
        Mates["Teammates on the NetBird mesh"]
    end

    subgraph External["External services"]
        GH["GitHub App<br/>(webhooks, Checks, Merge Queue)"]
        NB["NetBird<br/>(private UI route + public webhook route)"]
        A37["Agent 37 API<br/>(Idempotency-Key creates)"]
        LLM["LLM APIs & Team CLIs<br/>(isolated per Team)"]
        STT["HomeLab stt-proxy<br/>(optional Tier 3 Voice Whisper)"]
    end

    subgraph AnchorNode["Anchor peer (role=anchor, authority in Mode A, voter in Mode B)"]
        Blazor["Noe.Web<br/>(Blazor SSR + Interactive Server /_blazor)"]
        Hub["NoeRealtimeHub (/hubs/noe)<br/>+ NoeRealtimeBroker"]
        Apis["REST & Command APIs<br/>(/api/teams, /api/projects, /api/voice, /cmd/*)"]
        Bridge["Noe.Host/Agents<br/>(NoeAgentEngine + connected servers)"]
        Auth["Authority log + Policy engine<br/>+ Execution ledger"]
        Queue["Noe.Queues<br/>(queue_items, UPDATE ... RETURNING *)"]
        Notify["CommitNotifier<br/>(post-COMMIT wakeup, no polling)"]
        MainDb[("noe.db<br/>WAL, synchronous=FULL")]
        StreamDb[("noe-stream.db<br/>WAL, synchronous=NORMAL")]
        Events["@noe/events runtime<br/>(Jint facade)"]
        Merge["VerificationRound reducer<br/>+ serialized merge executor"]
    end

    subgraph Peers["Other peers (same binary)"]
        Workstation["Workstation (role=desktop)<br/>local loopback browser UI, voter in Mode B"]
        Worker["BYO worker or witness<br/>(voter in Mode B)"]
    end

    subgraph Pool["Agent 37 shared pool (non-voting, trust-grouped)"]
        SB1["Sandbox A: default 4/16, 40 GB<br/>awake, private trust group"]
        SB2["Sandbox B: vm 4/32<br/>awake, Docker + QA browser"]
        SB3["Sandbox C: default 4/16<br/>sleeping, disk billed only ($0.08/GB-mo)"]
    end

    Browser -->|"private hostname"| NB
    Phone -->|"private hostname"| NB
    Mates -->|"private hostname"| NB
    NB --> Blazor
    NB --> Hub
    NB --> Apis
    GH -->|"public hostname, POST /hooks/github"| NB
    Apis --> Queue
    Apis --> Bridge
    Apis -.->|"Tier 3 fallback"| STT
    Queue --> MainDb
    Auth --> MainDb
    MainDb -->|"ui_outbox projection"| StreamDb
    StreamDb --> Notify
    MainDb --> Notify
    Notify --> Hub
    Notify --> Events
    Events --> Merge
    Merge -->|"merge with sha = head"| GH
    Auth -->|"create / start / sleep / delete"| A37
    Bridge --> LLM
    AnchorNode <-->|"one logical peer connection per peer"| Workstation
    AnchorNode <-->|"authority log replication"| Worker
    AnchorNode <-->|"sandbox-initiated mesh link or Agent 37 inbound alternate"| SB1
    AnchorNode <-->|"kernel WireGuard"| SB2
    A37 -.->|"explicit POST /start only (auto_wake false)"| SB3
    SB1 --> LLM
    SB2 --> LLM
```

### Node Roles (Single Symmetric `noe` Binary)

| Role | Typical host | UI | Authority (Mode A / Mode B) | Holds vault key | Journal replicas |
|---|---|---|---|---|---|
| `anchor` | Homelab / small VPS, 24/7 | Primary (HTTPS browser / PWA) | **Authority** / voter | Yes (Admin) | **All** (archive) |
| `desktop` | Laptop / workstation | Loopback browser UI (`:18400`) | Follower (explicit transfer/recover) / voter | Yes if admin | Metadata + pinned |
| `worker` | BYO server | Optional | Follower / voter or witness | **No** (assigned grants) | Owned threads |
| `sandbox` | Agent 37 | No | **Never** | **No** (short-lived grants) | Owned (flushed before sleep/delete) |
| `builder` | Image builder | No | **Never** | **No** (never joins mesh) | None |

> Noe has **no native desktop shell**. On a `desktop` peer, the local `noe` process serves the same Blazor web UI over loopback HTTP to your browser or installed PWA.

### Offline Behavior

- **Workstation closed, anchor up:** Webhooks land on the anchor's public listener, commit durably to `inbox_receipts` + `queue_items` before `202`, get verified and merged, and push notifications to phones. Reconnecting browsers reload state over SignalR (`/hubs/noe`); reconnecting peers pull oplog deltas.
- **Anchor offline (Mode A):** A `desktop` peer continues reading replicas and running owned threads under held grants. Authoritative commands (`merge`, sandbox create/delete, policy edits, handler activation, secret rotation, global budget reservations) queue as `pending_authority`. Takeover uses `noe authority transfer` (graceful) or `noe authority recover --force` (owner step-up).
- **Anchor offline (Mode B):** The remaining two voters elect a new authority automatically from the majority-committed Raft log.

---

## 2. Consistency & Authority Model

### Consistency Classes

| Class | Semantics | Examples | Merge / commit rule |
|---|---|---|---|
| `L` | Local only | Read caches, FTS index, owner-local outbox lanes, `noe-stream.db` | Never replicated |
| `R-LWW` | Last-writer-wins by HLC | Display prefs, titles, descriptions, accents | Per-field LWW; tie-break `(peerId, incarnation)` |
| `R-SET` | Causal OR-Set | Tags, hidden MCP tools, workspace↔project links, pins | Causal dots; no TTL tombstone expiry |
| `R-CAS` | Versioned document | Drive files (`BOT.md`, `TEAM.md`, `NOTES.md`, `DIGEST.md`), `user_notes` | Version CAS; concurrent edits create visible conflict copies |
| `R-APPEND` | Immutable append | Journal frames, `run_facts`, `evidence_records`, `audit_log` | Content-addressed; never updated |
| `AUTH` | Serialized command | Thread ownership/epoch, policy versions, unfreeze, handler activation, sandbox create/delete, merge auth, secret rotation, `Needs you` claims, roles | Committed via `IAuthorityLog` |
| `DET-ID` | Deterministic ID | Project Bot (`BotId = H("bot", projectId)` + `UNIQUE(project_id)`), import receipts, round keys | Converges to one row |

**Emergency freeze** (`AutoMergeFrozen = true`) is **restrictive-wins** and takes effect immediately on any trusted peer while replicating. **Unfreezing** is an `AUTH` command requiring a policy version newer than the freeze.

### Authority Modes

- **Mode A (default — anchor-authoritative):** Anchor executes all `AUTH` commands under `(authorityEpoch, anchorPeerId)`.
- **Mode B (3-voter quorum):** Anchor, workstation, and a reliable worker/witness commit a majority-backed Raft log (`DotNext.Net.Cluster`).
- **15 s TTL** is strictly a failure detector (UI hints and Mode B elections), **never** an authority lease.
- **External fencing:** Every external effect carries an external idempotency handle (Agent 37 `Idempotency-Key`, GitHub merge `sha`, comment marker `<!-- noe:effect:{id} -->`, check-run `external_id`).
- **Ownership epochs:** Mutations, journal frames, and provider events carry `(threadId, ownerPeerId, ownerEpoch)`. Stale epochs fail terminally with `OwnerEpochMismatch`.
- **Snapshot generations & tombstones:** Compaction produces snapshot generation `g` with per-origin contiguous watermarks. Tombstones retire only by causal stability across active peers (`noe peer retire` removes abandoned peers).
- **HLC & incarnations:** Persisted `(physicalMs, logical)`. Remote timestamps > 5 min ahead are quarantined. A new random 64-bit `incarnation` is minted on fresh install and on every backup restore.

---

## 3. Two-Tier SQLite Storage, Queue Engine & Stream

| Property | `noe.db` (authoritative) | `noe-stream.db` (hot UI ring) |
|---|---|---|
| Contents | EF Core domain entities, oplog, authority log, execution ledger, `inbox_receipts`, `queue_items`, `ui_outbox`, audit, evidence, work items, bot soul/routines/skills, team subscriptions | `stream_events`, `presence`, `stream_meta` (`retention_floor`) |
| `journal_mode` | `WAL` | `WAL` |
| `synchronous` | **`FULL`** (group-committed) | **`NORMAL`** |
| Retention | Domain-defined (`dedupe_receipts` ≥ 30 d) | Last **100k events or 24 h**, whichever is smaller |
| Writer | Dedicated single-writer actor | Dedicated single-writer actor (never blocks `noe.db`) |

- **Process ownership & PRAGMAs:** Single owning process guarded by `<data>/noe.db.lock` (`SqliteDatabaseLockFile`; `NoeLifecycle` also holds `<data>/noe.lock` for host lifecycle). Creation-time PRAGMAs: `page_size=4096`, `auto_vacuum=INCREMENTAL`, `journal_mode=WAL`. Per-connection: `busy_timeout=5000`, `foreign_keys=ON`, `temp_store=MEMORY` (`FILE` during migrations), `cache_size=-65536` (64 MiB), `mmap_size=268435456` (256 MiB), `journal_size_limit=134217728` (128 MiB).
- **Single-writer group commit + `CommitNotifier`:** Producers write into a bounded `Channel<WriteCommand>` (4096). The writer drains up to **256 commands / 2 ms adaptive delay / 1 MiB** into one `BEGIN IMMEDIATE … COMMIT` transaction (EF Core + prepared raw `Microsoft.Data.Sqlite` statements on the same connection). `CommitNotifier.Publish(topics, maxSeq)` fires **only after `COMMIT` succeeds**, waking `NoeRealtimeBroker` (SignalR) and queue consumers in **< 1 ms in-process** with zero polling.
- **`Noe.Queues` (`queue_items`, `STRICT`):** Partial covering dispatch index, atomic `UPDATE … WHERE id IN (SELECT … LIMIT @batch) RETURNING *`, per-group FIFO via `ordering_key`, nullable partial unique `idempotency_key`, exponential backoff with jitter, dead-letter state (`dead`), and `lease_token` fencing.
- **No polling timers (`DeadlineScheduler`):** Delayed work (coalescing flushes, `waitFor` timeouts, push escalation, backoff, idle sleep, retention, lease expiry) uses `visible_at_ms` / `lease_expires_ms` tracked in an in-memory min-heap.
- **11-queue catalog:** `inbox`, `events`, `handler_runs`, `effects` (4-lane outbox: `control`, `turns`, `titles`, `housekeeping`), `external_effects`, `merge`, `sandbox_lifecycle`, `replication`, `compaction`, `notifications`, `ui_projection`.
- **Cross-DB atomicity (`ui_outbox` → `stream_events`):** Durable writes emit a `ui_outbox` row inside the `noe.db` transaction; the fast path projects it into `noe-stream.db` deduplicated by `(source_db, source_rev)`. Reconnecting SignalR clients behind `retention_floor` receive a `stream.resync` event and reload a fresh snapshot.
- **Thread journals:** `<data>/journals/<threadId>/<gen>.jsonl` with SHA-256 frame chaining (`Flush(flushToDisk: true)` before committing `journal_refs` in `noe.db`). Attachments live in content-addressed storage (`attachments/cas/sha256/ab/…`).

---

## 4. Unified Execution & Recovery Ledger

Every consequential action is a durable intent in `noe.db` (`synchronous=FULL`) before any side effect:

```text
planned ──dispatch──► dispatched ──receipt──► confirmed
   │                     │  └──definite error──► failed
   │                     └──timeout / crash / unknown──► outcome_unknown ──reconcile──► confirmed | failed | needs_you
   └──cancel (before dispatch)──► cancelled
```

- `dispatched` is written and fsynced **before** the network call.
- Stale `authorityTerm` is rejected at `dispatched`.
- `ICommandAdmission` sits in front of `NoeAgentSessionDispatcher` and persists `command_receipts` atomically with domain effects.
- Every crash point either reconciles to exactly one outcome or stops visibly as `outcome_unknown` / `Needs you`—never silent duplication.

### Agent Turns Across Restarts

A restart, planned or not, does not end agent work. The next process continues it without a person:

1. **Planned stop.** `NoeAgentSuspendHook` runs first. It ends the model streams, gives running tools up to half of `node.shutdown_timeout_seconds` to finish and refuses new runs. The connections to the servers that run the work close after that, and the servers connect again by themselves. The outbox hands the commands back without counting a delivery attempt, so any number of deployments can interrupt a long turn.
2. **Crash.** One process owns the data directory, so at startup `FourLaneOutbox.ReclaimAbandonedLeasesAsync` takes back every leased effect at once. This counts as an attempt. A turn that keeps crashing the process ends after eight attempts and its thread says so.
3. **Continue.** The same command ID continues the run from its journal (`<data>/agents/`). The input is not repeated, unfinished text is removed from the transcript and written again, and steering sent before or during the restart is read once.
4. **Tool calls.** Calls that had not started run now. Read-only tools, including a wait in `task_wait` or `repo_status`, are cut off by a planned stop and simply run again. A call with side effects that had started is never repeated: the agent is told that the outcome is unknown and checks it.
5. **Shell commands.** Commands of a turn run on a connected server and go on while Noe or the worker restarts. Their ID comes from the turn and the call, so the continued turn waits for the same command instead of starting it again.
6. **Repository work.** Edits stay in the thread's worktree on the server that holds the repository, so the continued turn finds and publishes them. If the restart came after the answer but before the edits were published, the next process publishes them. A turn waits up to two minutes for that server to connect again.

`LiveWorkRecoveryService` covers what the outbox cannot see. It submits messages whose turn never started, at startup and every 30 seconds, wakes stalled worker reports, and ends turns that can no longer continue. Transient model failures and rate limits are retried inside the turn with growing delays (five times, or after the provider's requested pause of up to five minutes). Authentication, quota and context errors are reported at once.

Terminals that a person opens run on the server that has the project's files. A small program of their own keeps each one open, so they survive a restart of Noe, an update of the worker and a closed page. They end when somebody closes them, after 14 days without a viewer, or when the server restarts.

### Where Project Files Live

The coordinator has no project files and starts no Git, shell or build. Agents, workers and the Files, Git, Search and Terminal panels all use the checkout on a connected server:

- **One checkout per project.** It is in `projects/<project>/<alias>` in the worker's folder, with one folder for each attached repository. The primary repository is the working directory. All threads of the project share it. A project that [publishes itself](deploy-alpha.md#publishing-changes-from-the-noe-project) is different: its server has a clone and one worktree for each thread.
- **A copy on the coordinator.** After each step that changes files, the server sends the new objects as a Git pack to `<data>/project-copies/<project>`. The copy has every branch and tag, the staged state, uncommitted and new files, and small ignored files such as `.env`. `copy.json` names the server and the packs.
- **Moving.** If the server is away for longer than `node.server_patience_seconds` (120), the next step of an agent continues on another server from the copy. The project gets a new epoch then, so the old server can no longer change the copy. When it comes back, its old checkout is moved to `projects/older` and never deleted. Panels never move a project: they say that the server is not connected.
- **What does not move:** contents of submodules and of repositories inside a repository, new files over 64 MB, ignored files over 256 KB (or more than 500 of them), a merge or rebase in progress, reflogs, hooks and worktrees that a person made in the Git panel. Changes that a background command makes after the last step are copied with the next step.

---

## 5. Multi-Team Isolation & Trusted Policy Layer

### Multi-Team Isolation

Each **Team (= Workspace)** is an isolated execution and credential boundary managed through `/api/teams/*` (`TeamSubscriptionService`) and `NoeAgentEngine`:

- **Vault-encrypted provider subscriptions:** API keys and CLI credentials are stored per team in the AES-256-GCM Vault under scope `team:{workspaceId}` (`team.sub.{id}.secret`). Cross-team resolution is rejected.
- **Isolated CLI & runtime directories:** `NativeCliAccountHomes` gives every workspace and account its own CLI home under `<dataDir>/agents/<workspaceId>/accounts/`. Noe never reads the host user's CLI home.
- **Per-team enabled models & defaults:** Each team configures its own enabled providers, model allowlists, and defaults for chat, coding, and compaction (`GET /api/teams/current/catalog`, `PUT /api/teams/current/model-defaults`). Updating or removing a subscription reloads that team's engine configuration.
- **Session & realtime isolation:** Every `NoeRealtimeBroker` subscription, API endpoint, and Blazor circuit binds to the authenticated viewer's workspace and re-validates membership continuously.

### Trusted Policy & Capability Layer

- **Three credential capability levels:**
  - **Admin** (anchor, owner workstations): vault keys, GitHub App key, Agent 37 key, NetBird admin token.
  - **Worker** (BYO servers): assigned decrypted project/provider grants only (memory/tmpfs).
  - **Sandbox** (Agent 37 guests): short-lived scoped execution grants (TTL ≤ 12 h, revoked on sleep) + single-repo 1 h GitHub installation tokens. **Never** receives vault rows.
- **Trusted-base evaluation:** Effective policy merges admin settings with `.noe/policy.toml` from the **trusted base revision**—a PR head never authorizes itself.
- **Default protected paths:** `.github/workflows/**`, `.github/actions/**`, `.github/dependabot.yml`, `**/CODEOWNERS`, `.noe/policy.toml`, `.noe/events/**`, `.noe/agents/**`, `.noe/skills/**`, `deploy/**`, `infra/**` require 1-tap owner approval.
- **Trust groups:** `private`, `public`, and `sensitive`. Where guest UID isolation is unavailable, placement never co-locates `public` with `private`/`sensitive`.
- **Handlers:** Immutable capability manifests (`meta.capabilities`), SSRF-safe allowlisted HTTP, `emit` restricted to `custom.*`, and no merge credential (`merge.request` only). See [events-cookbook.md](events-cookbook.md).

---

## 6. Multi-Repo Projects, Live Mission Checklist, Bot Intelligence & Voice

### Multi-Repo Projects + 1 Project Bot + Live Mission Checklist (Zero Kanban)

- **Multi-repo projects:** A single project attaches one or more repositories (`/api/projects/{projectId}/repos`, each with alias, local path, and default branch) under **one persistent Project Bot**.
- **Live Mission Checklist:** Instead of Kanban columns, brain-dump triage (`POST /api/projects/{projectId}/work-items/triage`) splits multi-step requests into ordered checklist items (`MissionId`, `MissionTitle`, `StepOrder`, `TargetRepoAliases`, `LiveStatusLine`, heartbeats via `POST /api/work-items/{workItemId}/heartbeat`) published live over `NoeRealtimeBroker`.
- **Auto-spawned workers & `Needs You` gate:** Ready checklist items whose dependencies are `Done` auto-spawn scoped worker threads (`POST /api/work-items/{workItemId}/spawn`). Items matching destructive or external-impact actions (`merge`, `push`, `deploy`, `delete`, `drop`, `secret`, `vault`, `rotate`, `prod`, `production`, `release`) or explicit `RequiresApproval` pause at a **`Needs You`** gate until a human approves.
- **Compaction-proof pinned memory:** `WorkboardOrchestrationService.BuildBotDigestAsync` renders a compact `# Live Mission Checklist & Repo Map Digest` (`ProjectBotDigest` covering attached repos, unchecked mission steps, active workers, and `Needs You` gates). When background compaction runs (`WorkboardCompactionHook`), the fresh digest is re-injected immediately after adoption so the Project Bot never loses track of in-flight work.
- **Questions to the user:** A Project Bot asks for a decision with `user.ask` and for a token with `user.secret` (`LiveUserRequests`). `app_needs_you` keeps the question, its options and the mode of the turn. Closing it and posting the answer is one transaction, and the answer is a normal message: a running turn reads it, otherwise it starts the next one. Secrets go to the vault in the project's scope. The model never gets a value.
- **Bot-to-bot messages:** Project Bots in one workspace exchange questions and commands with `bots.send`. `app_bot_exchanges` holds each exchange until the receiving bot is free, and `LivePeerBots` returns the answer as a new turn. See [Noe MCP](noe-mcp.md#working-with-other-projects).

### Bot Soul, Routines & `SKILL.md` Skills

- **Auto-Capturing Bot Soul (`/api/projects/{projectId}/soul*`):** `RuleIntentDetector` deterministically scans user messages in **English and PT-BR** (triggers such as `when …`, `always …`, `never …`, `from now on …`, `sempre …`, `nunca …`, `quando …`, ignoring questions and fenced code) and persists new standing rules into the project's Bot Soul (`BotIntelligenceService`), returning captured items so the UI offers instant **Undo**, **Pin**, and **Enable/Disable** controls.
- **Routines (`/api/projects/{projectId}/routines*`):** Work that a bot does by itself. A routine runs on a cron schedule, every few minutes, once at a set time, after a reply, when an agent finishes, when the project is idle, or on demand (`/run`). Users save them in the project's **Routines** tab and bots with `routines.save`.
  - A cron expression keeps its time zone (`TZ=Europe/Lisbon 0 9 * * 1-5`), so 9 o'clock stays 9 o'clock when the clocks change. Without a zone it is UTC. Bots use the time zone of the user's browser.
  - Each run is a row in `app_bot_routine_runs`: queued, running, then done, failed or stopped. `LiveRoutineRuns` turns it into a normal turn in the bot's chat once the bot is free, or in a new agent. The row survives a restart. `/routines/{routineId}/runs` returns the last 50 with their results.
  - A run has the rights of the person who saved the routine, checked again at each start.
  - A routine whose last run is still open is skipped. Work that a routine or another bot started never starts routines, so they cannot keep each other busy.
  - With **Learn skills**, a run also distills active rules, request patterns (≥ 3 occurrences) and agent results into skills. This needs no model. The built-in routine of each project does only that.
- **`SKILL.md` Skills (`/api/projects/{projectId}/skills*`):** Learned and imported skills are stored as `SKILL.md` documents (bounded local imports verified via `LiveSkillBundle` SHA-256 directory digests, rejecting symlinks and traversal). Active Bot Soul rules and learned `SKILL.md` skills are compiled into prompt context (up to 12,000 chars) injected into every Project Bot turn and spawned worker.

### 3-Tier Voice Pipeline (`/api/voice/*`)

`VoiceCapabilityService` and `VoiceEndpoints` select the highest available voice input tier per thread and workspace:

1. **Tier 1 — Model native audio (`VoiceInputTier.ModelAudio`):** `VoiceCapabilityService` checks whether the active thread's model accepts audio and routes recorded audio snippets (`/api/voice/snippets`) directly to the model.
2. **Tier 2 — Browser STT (`VoiceInputTier.BrowserStt`):** Client-side Web Speech recognition (`noe-voice.js`) transcribes locally when the active model does not accept audio input.
3. **Tier 3 — HomeLab `stt-proxy` (`VoiceInputTier.HomeLabSttProxy`):** When neither native model audio nor browser STT is available, `HomeLabSttProxyClient` posts uploaded snippets (`/api/voice/transcribe`, up to 25 MiB) to an operator-configured OpenAI-compatible Whisper proxy (`NOE_STT_PROXY_URL`, `NOE_STT_PROXY_TOKEN`, `NOE_STT_PROXY_MODEL`, default `whisper-large-v3-turbo`), with health checks at `POST /api/voice/proxy/test`.

---

## 7. Mesh Sync, NetBird & Agent 37 Sandboxes

### Peer Sync & NetBird

- **Oplog sync:** Peers exchange version vectors keyed by `(peerId, incarnation)` in 500-op pages (live fan-out batched every 25 ms).
- **Generation-bound journals:** Replicated via `PUT /mesh/v1/journals/{threadId}/{gen}` with `evacuation_acks` bound to `(threadId, ownerEpoch, journalGeneration, byteLength, sha256)`. Readers never wake sleeping sandboxes.
- **One logical peer connection** per peer pair with `connectionGeneration` fencing.
- **NetBird deployment matrix:** `cloud-byop`, `self-hosted` (embedded proxy with `Private` mode), or `direct` private HTTPS—see [quickstart-homelab.md](quickstart-homelab.md). Two Kestrel listeners keep private UI/SignalR/commands/uploads/PTY separated from public `/hooks/*` (and opt-in `/s/*`). Sandbox setup keys are single-use (`usage_limit = 1`, `expires_in ≤ 1 h`), persisted on disk, and peers are explicitly deleted via API on sandbox deletion. Tailscale remains pluggable behind `IMeshProvider`.

### Agent 37 Lifecycle & Golden Images

- **Two `HttpClient`s** (`AllowAutoRedirect = false`): `Agent37ManagementClient` (`api.agent37.com/v1`) and `Agent37GuestClient` (`X-Agent37-Key` + `X-Noe-Token` to port `18420`). Guest endpoints are `/_noe/livez` and `/_noe/readyz` (never `/health`).
- **Verified contract:** `Idempotency-Key` honored within 24 h (`201` and replayed `200`); **`$0.08/GB-mo`** for persistent disks and stored snapshots; `default` (4 vCPU / 16 GB) costs **`$14.40/mo`** compute-only (`$15.36` with default 12 GB disk, **`$17.60`** with Noe's explicit 40 GB disk, **`$3.20`** asleep); `vm` max disk **100 GB**; `auto_sleep: true`, `idle_timeout_seconds: 3600`, **`auto_wake: false`**, **`auto_delete_seconds: null`**.
- **4-stage bootstrap:** `processAlive` → `authenticated` (one-use bootstrap token) → `stateSynchronized` → `executionReady`. `exec` is reserved for fixed recovery commands with zero secrets.
- **Sleep & evacuation:** Activity heartbeat every 10 min only while `lifecycle_holds` exist (stops on drain). Reactive sleep after **12 min** idle (mutex-guarded drain + generation-bound flush + clean close + `POST /sleep`). Reactive delete after **10 days** idle **only after verified `evacuation_manifests` acknowledgements** and a `deletion_receipts` row.
- **Golden images:** Operator-built private `linux/amd64` templates pinned in `docker/manifest/toolchain.lock.json` (12 GB CI warning, 15 GB limit). Docker/containerd storage lives at `/home/node/.docker-data`, Playwright browsers at `/home/node/.caches/ms-playwright`, and toolchain caches under `/home/node/.caches/`. Credential-free `builder` mode produces `filesystem` snapshots verified by an automated hygiene test.
- **Placement & budget:** Atomic `placement_reservations` (≤ 2 turns/vCPU, RAM < 80%, ≥ 4 GiB free disk, trust groups), pre-wake only on execution intent, soft cap at 80%, dispatch cap at 100%.

---

## 8. Proof-of-Work, `VerificationRound` & Auto-Merge

```mermaid
flowchart LR
    W["GitHub webhook<br/>POST /hooks/github"] --> V{"Streaming HMAC valid?"}
    V -->|"no"| X["401, nothing stored"]
    V -->|"yes"| IR["inbox_receipts + queue_items<br/>one FULL commit"]
    IR --> ACK["202 Accepted"]
    IR --> CN["CommitNotifier wakes router"]
    CN --> RT["Router: JSON-Pointer filters,<br/>react / context / ignore, coalescing"]
    RT --> HR["@noe/events handler run<br/>(ledger-backed calls)"]
    HR --> G["gates.run<br/>(clean worktree checks)"]
    HR --> QA["dispatch QA"]
    HR --> RV["dispatch Review"]
    CI["External CI check_run webhooks"] --> EV
    G --> EV["Immutable evidence_records"]
    QA --> EV
    RV --> EV
    EV --> VR{"VerificationRound reducer:<br/>complete for same head, base, policy?"}
    VR -->|"pending"| WT["Round stays open"]
    VR -->|"failed"| RW["Rework dispatch<br/>(maxReturns bounded)"]
    VR -->|"verified"| PV["proof_of_work.verified<br/>(unique outbox effect)"]
    PV --> MR["merge.request from handler"]
    MR --> MQ["merge queue lane<br/>(serialized per repo and base)"]
    MQ --> MX["Merge executor: re-fetch state,<br/>Merge Queue or strict up-to-date"]
    MX --> GM["GitHub merge with sha = headSha"]
    GM --> CF["Confirm merged state"]
    CF --> CL["Cleanup: verified tip,<br/>merge-tree equality, settle threads"]
    CF --> SE["stream_events row"]
    SE --> SR["SignalR /hubs/noe update<br/>via NoeRealtimeBroker"]
    CF --> PU["VAPID push<br/>(3-minute escalation rules)"]
```

- **Clean evidence runner:** Independently materialized detached worktrees with private-index pre/post tree snapshots (tree mutation fails even on exit 0). `noe/proof-of-work` check run never satisfies a requirement.
- **Trusted C# `VerificationRound` reducer:** Joins immutable `evidence_records` for the same `(projectId, repositoryId, prNumber, headSha, baseSha, policyDigest, round)`. Only the reducer emits `proof_of_work.verified` (once via `pow-verified:{roundKey}`).
- **Merge executor:** Prefers GitHub Merge Queue (`merge_group` events); falls back to per-`(repo, base)` serialized merging requiring server-enforced strict up-to-date status checks without App bypass. Re-fetches authoritative state and freeze flags immediately before `PUT /merge` with `sha = headSha`. Max 3 update-branch attempts before `Needs you`.
- **Post-merge cleanup:** Deletes remote branch only if tip equals verified tip; verifies local landing via `git merge-tree --write-tree origin/<base> <tip>` equaling `origin/<base>^{tree}` before CAS `update-ref -d`.

---

## 9. Web-Native UI Architecture, Monaco 0.58.0, PWA & OLED Theme

- **Full Web-Native Blazor SSR + Interactive Server (SignalR):**
  - Pages render via **Blazor SSR** and connect interactively over **Blazor Interactive Server (`/_blazor`)** plus the dedicated authenticated SignalR hub **`NoeRealtimeHub` (`/hubs/noe`)**.
  - **`NoeRealtimeBroker`** runs a single background `IEventStream` pump per active workspace, fans committed `StreamEntry` updates and in-process local events (`LocalSequenceBase`) to all subscribed circuits/hubs with strict workspace isolation, coalesces `token.delta` bursts per subscriber (`CoalesceWindow = 16 ms`, `MaxCoalescedChars = 64 KiB`), bounds per-subscription memory (`ChannelCapacity = 512`), emits `stream.resync` when a slow tab or stale cursor falls behind, and supports live focus switching (`SetFocus`) and heartbeat drift checks (`Heartbeat`) without reconnecting.
  - Session and membership checks fail closed on connect (`OnConnectedAsync`) and periodically re-validate (`RevalidateInterval = 60 s`).
  - Static assets use `app.MapStaticAssets()`, Markdown renders via Markdig with `DisableHtml()`, and there is **no WASM runtime**, **no Node build step**, and **no native desktop shell**.
- **Self-Hosted Monaco Editor 0.58.0 (MIT):**
  - Vendored under `src/Noe.Web/wwwroot/vendor/monaco/` (`vs/loader.js` + workers, zero external CDN requests) for in-browser **C# & Markdown** editing, syntax highlighting, and side-by-side/inline diff review (`DiffEditor`), plus JSON, YAML, TypeScript, and JavaScript.
- **Lightweight Web Components:**
  - `<noe-composer>` (IME-safe, `@`/`/` mentions, `Enter`=Steer / `Ctrl+Cmd+Enter`=Interrupt / `Alt+Enter`=Queue, `aside` toggle, `/upload/attachments`, voice capture, `localStorage` drafts)
  - `<noe-terminal>` (`xterm.js` over authenticated binary `/ws/pty/{sandboxId}/{ptyId}` with 30 s one-use ticket, RFC 8441 HTTP/2 WebSocket support, viewer output-only, ≤ 1 MiB buffer)
  - `<noe-diff>` (virtualized per-hunk diff + inline review finding triage)
  - `<noe-stream-scroll>` (measured heights, ~300 DOM rows, stick-to-bottom within 48 px, prepend history)
- **Installable Online-Only PWA & Auto-Refresh:**
  - `manifest.webmanifest` (`display: "standalone"`, `#000000` canvas/theme) lets desktop and mobile browsers install Noe as a standalone app.
  - **Network-only `sw.js`:** Handles Web Push notifications and minimal static offline fallback (`/offline.html`), while strictly bypassing `/_blazor`, `/hubs/*`, `/ws/*`, `/cmd/*`, `/api/*`, `/auth/*`, `/upload/*`, `/hooks/*`, and `/_noe/*`—never caching API state or queueing mutations offline.
  - **Auto-refresh via `/_noe/version`:** Clients check `/_noe/version` so anchor upgrades automatically refresh installed PWAs and open browser tabs without stale script or circuit mismatches.
- **Dark graphite theme (`wwwroot/css/tokens.css`, pure CSS):** The only place that defines the palette: rail `#0c0c0e`, canvas `#111113`, surfaces `#18181b` / `#202023` / `#28282d`, hairlines `#2c2c31` / `#414147`, body text `#eeeef0`, muted `#b1b1bb`, self-hosted `Instrument Sans` & `JetBrains Mono` fonts, vibrant semantic accents (`Needs you` `#ffb75d`, specialist badges, swarm `#ffe14d`, verified `#2ee59d`, per-Bot accent override). Status dots encode color + shape. Secondary light theme toggle.

---

## 10. Security, Observability & Ported Code

- **Security posture:** AES-256-GCM vault (random key generations, optional password wrapping, AAD identity, per-team scoping, versioned rotation); device sessions + 10-min step-up; `Host`/`Origin`/CSRF (`X-Noe-Csrf`) guards; streaming HMAC ingress; SSRF-safe allowlisted HTTP; `ArgumentList` with no shell, leading-`-` guard, and symlink-escape rejection; digest-pinned toolchains; automated restore drills.
- **Observability:** OpenTelemetry (GenAI conventions, `traceparent` across mesh RPC/MCP/subagents, prompt content off by default), `XenoAtom.Logging` (secret-masked), `RunFact` telemetry, and runtime metrics (`noe.db.writer.*`, SignalR broker fan-out latency & resync count, queue depth/age/dead-letter, `outcome_unknown` count, authority term changes).
- **Ported code:**
  - Algorithms ported from `t3code` (MIT) are unofficial derivatives excluding T3 trademarks (`TRADEMARK.md`); `vmbridge` (MIT) contributes Agent 37 operational patterns; `openbot-hub/openbot` (PolyForm-NC) contributes ideas only with zero code copied. See [LICENSE](../LICENSE) and [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
