# Noe Architecture (v2)

This guide summarizes how Noe's subsystems fit together in v2. For setup, recipes, specialists, and workspaces see [quickstart-homelab.md](quickstart-homelab.md), [events-cookbook.md](events-cookbook.md), [specialists.md](specialists.md), and [multiplayer.md](multiplayer.md).

---

## 1. System Topology

```mermaid
flowchart TB
    subgraph Clients["User surfaces: Blazor Static SSR pages + Datastar 1.0.5 SSE"]
        Desktop["Desktop shell<br/>(NeoAstra WebView)"]
        Browser["Browser<br/>(HTTPS + HTTP/2)"]
        Phone["Mobile PWA<br/>(VAPID Web Push)"]
        Mates["Teammates on the NetBird mesh"]
    end

    subgraph External["External services"]
        GH["GitHub App<br/>(webhooks, Checks, Merge Queue)"]
        NB["NetBird<br/>(private UI route + public webhook route)"]
        A37["Agent 37 API<br/>(Idempotency-Key creates)"]
        LLM["LLM APIs<br/>(DeepSeek Flash, Muse Ember, frontier)"]
    end

    subgraph AnchorNode["Anchor peer (role=anchor, authority in Mode A, voter in Mode B)"]
        Pages["Noe.Web pages<br/>(RazorComponentResult)"]
        Frags["IRazorFragmentRenderer<br/>(pooled HtmlRenderer)"]
        Sse["GET /sse/app<br/>(1 multiplexed Datastar stream per tab)"]
        Cmd["POST /cmd/* + /upload/*<br/>(CQRS commands)"]
        Auth["Authority log + Policy engine<br/>+ Execution ledger"]
        Queue["Noe.Queues<br/>(queue_items, UPDATE ... RETURNING *)"]
        Notify["CommitNotifier<br/>(post-COMMIT wakeup, no polling)"]
        MainDb[("noe.db<br/>WAL, synchronous=FULL")]
        StreamDb[("noe-stream.db<br/>WAL, synchronous=NORMAL")]
        Events["@noe/events runtime<br/>(Jint facade)"]
        Merge["VerificationRound reducer<br/>+ serialized merge executor"]
    end

    subgraph Peers["Other peers (same binary)"]
        Laptop["Laptop (role=desktop)<br/>local threads, voter in Mode B"]
        Worker["BYO worker or witness<br/>(voter in Mode B)"]
    end

    subgraph Pool["Agent 37 shared pool (non-voting, trust-grouped)"]
        SB1["Sandbox A: default 4/16, 40 GB<br/>awake, private trust group"]
        SB2["Sandbox B: vm 4/32<br/>awake, Docker + QA browser"]
        SB3["Sandbox C: default 4/16<br/>sleeping, disk billed only ($0.08/GB-mo)"]
    end

    Desktop -->|"loopback HTTP/1.1, bootstrap cookie"| Pages
    Browser -->|"private hostname"| NB
    Phone -->|"private hostname"| NB
    Mates -->|"private hostname"| NB
    NB --> Pages
    GH -->|"public hostname, POST /hooks/github"| NB
    Pages --> Frags
    Cmd --> Queue
    Queue --> MainDb
    Auth --> MainDb
    MainDb -->|"ui_outbox projection"| StreamDb
    StreamDb --> Notify
    MainDb --> Notify
    Notify --> Sse
    Notify --> Events
    Events --> Merge
    Merge -->|"merge with sha = head"| GH
    Auth -->|"create / start / sleep / delete"| A37
    AnchorNode <-->|"one logical peer connection per peer"| Laptop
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
| `anchor` | Homelab / small VPS, 24/7 | Primary | **Authority** / voter | Yes (Admin) | **All** (archive) |
| `desktop` | Laptop | Loopback | Follower (explicit transfer/recover) / voter | Yes if admin | Metadata + pinned |
| `worker` | BYO server | Optional | Follower / voter or witness | **No** (assigned grants) | Owned threads |
| `sandbox` | Agent 37 | No | **Never** | **No** (short-lived grants) | Owned (flushed before sleep/delete) |
| `builder` | Image builder | No | **Never** | **No** (never joins mesh) | None |

### Offline Behavior

- **Laptop closed, anchor up:** Webhooks land on the anchor's public listener, commit durably to `inbox_receipts` + `queue_items` before `202`, get verified and merged, and push notifications to phones. Laptop pulls deltas (or a snapshot generation) on reconnect.
- **Anchor offline (Mode A):** Laptop continues reading replicas and running owned threads under held grants. Authoritative commands (`merge`, sandbox create/delete, policy edits, handler activation, secret rotation, global budget reservations) queue as `pending_authority`. Takeover uses `noe authority transfer` (graceful) or `noe authority recover --force` (owner step-up).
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
- **Mode B (3-voter quorum):** Anchor, laptop, and a reliable worker/witness commit a majority-backed Raft log (`DotNext.Net.Cluster`).
- **15 s TTL** is strictly a failure detector (UI hints and Mode B elections), **never** an authority lease.
- **External fencing:** Every external effect carries an external idempotency handle (Agent 37 `Idempotency-Key`, GitHub merge `sha`, comment marker `<!-- noe:effect:{id} -->`, check-run `external_id`).
- **Ownership epochs:** Mutations, journal frames, and provider events carry `(threadId, ownerPeerId, ownerEpoch)`. Stale epochs fail terminally with `OwnerEpochMismatch`.
- **Snapshot generations & tombstones:** Compaction produces snapshot generation `g` with per-origin contiguous watermarks. Tombstones retire only by causal stability across active peers (`noe peer retire` removes abandoned peers).
- **HLC & incarnations:** Persisted `(physicalMs, logical)`. Remote timestamps > 5 min ahead are quarantined. A new random 64-bit `incarnation` is minted on fresh install and on every backup restore.

---

## 3. Two-Tier SQLite Storage, Queue Engine & Stream

| Property | `noe.db` (authoritative) | `noe-stream.db` (hot UI ring) |
|---|---|---|
| Contents | EF Core domain entities, oplog, authority log, execution ledger, `inbox_receipts`, `queue_items`, `ui_outbox`, audit, evidence | `stream_events`, `presence`, `stream_meta` (`retention_floor`) |
| `journal_mode` | `WAL` | `WAL` |
| `synchronous` | **`FULL`** (group-committed) | **`NORMAL`** |
| Retention | Domain-defined (`dedupe_receipts` ≥ 30 d) | Last **100k events or 24 h**, whichever is smaller |
| Writer | Dedicated single-writer actor | Dedicated single-writer actor (never blocks `noe.db`) |

- **Process ownership & PRAGMAs:** Single owning process guarded by `<data>/noe.db.lock` (`SqliteDatabaseLockFile`; `NoeLifecycle` also holds `<data>/noe.lock` for host lifecycle). Creation-time PRAGMAs: `page_size=4096`, `auto_vacuum=INCREMENTAL`, `journal_mode=WAL`. Per-connection: `busy_timeout=5000`, `foreign_keys=ON`, `temp_store=MEMORY` (`FILE` during migrations), `cache_size=-65536` (64 MiB), `mmap_size=268435456` (256 MiB), `journal_size_limit=134217728` (128 MiB).
- **Single-writer group commit + `CommitNotifier`:** Producers write into a bounded `Channel<WriteCommand>` (4096). The writer drains up to **256 commands / 2 ms adaptive delay / 1 MiB** into one `BEGIN IMMEDIATE … COMMIT` transaction (EF Core + prepared raw `Microsoft.Data.Sqlite` statements on the same connection). `CommitNotifier.Publish(topics, maxSeq)` fires **only after `COMMIT` succeeds**, waking SSE and queue consumers in **< 1 ms in-process** with zero polling.
- **`Noe.Queues` (`queue_items`, `STRICT`):** Partial covering dispatch index, atomic `UPDATE … WHERE id IN (SELECT … LIMIT @batch) RETURNING *`, per-group FIFO via `ordering_key`, nullable partial unique `idempotency_key`, exponential backoff with jitter, dead-letter state (`dead`), and `lease_token` fencing.
- **No polling timers (`DeadlineScheduler`):** Delayed work (coalescing flushes, `waitFor` timeouts, push escalation, backoff, idle sleep, retention, lease expiry) uses `visible_at_ms` / `lease_expires_ms` tracked in an in-memory min-heap.
- **11-queue catalog:** `inbox`, `events`, `handler_runs`, `effects` (4-lane outbox: `control`, `turns`, `titles`, `housekeeping`), `external_effects`, `merge`, `sandbox_lifecycle`, `replication`, `compaction`, `notifications`, `ui_projection`.
- **Cross-DB atomicity (`ui_outbox` → `stream_events`):** Durable writes emit a `ui_outbox` row inside the `noe.db` transaction; the fast path projects it into `noe-stream.db` deduplicated by `(source_db, source_rev)`. Reconnecting clients behind `retention_floor` receive a revisioned **fat morph**.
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
- `ICommandAdmission` sits in front of the `CodeAlta.Orchestration` bridge (`SessionActor`, `OwnedSessionCommandService`) and persists `command_receipts` atomically with domain effects.
- Every crash point either reconciles to exactly one outcome or stops visibly as `outcome_unknown` / `Needs you`—never silent duplication.

---

## 5. Trusted Policy & Capability Layer

- **Three credential capability levels:**
  - **Admin** (anchor, owner desktops): vault keys, GitHub App key, Agent 37 key, NetBird admin token.
  - **Worker** (BYO servers): assigned decrypted project/provider grants only (memory/tmpfs).
  - **Sandbox** (Agent 37 guests): short-lived scoped execution grants (TTL ≤ 12 h, revoked on sleep) + single-repo 1 h GitHub installation tokens. **Never** receives vault rows.
- **Trusted-base evaluation:** Effective policy merges admin settings with `.noe/policy.toml` from the **trusted base revision**—a PR head never authorizes itself.
- **Default protected paths:** `.github/workflows/**`, `.github/actions/**`, `.github/dependabot.yml`, `**/CODEOWNERS`, `.noe/policy.toml`, `.noe/events/**`, `.noe/agents/**`, `.noe/skills/**`, `deploy/**`, `infra/**` require 1-tap owner approval.
- **Trust groups:** `private`, `public`, and `sensitive`. Where guest UID isolation is unavailable, placement never co-locates `public` with `private`/`sensitive`.
- **Handlers:** Immutable capability manifests (`meta.capabilities`), SSRF-safe allowlisted HTTP, `emit` restricted to `custom.*`, and no merge credential (`merge.request` only). See [events-cookbook.md](events-cookbook.md).

---

## 6. Mesh Sync, NetBird & Agent 37 Sandboxes

### Peer Sync & NetBird
- **Oplog sync:** Peers exchange version vectors keyed by `(peerId, incarnation)` in 500-op pages (live fan-out batched every 25 ms).
- **Generation-bound journals:** Replicated via `PUT /mesh/v1/journals/{threadId}/{gen}` with `evacuation_acks` bound to `(threadId, ownerEpoch, journalGeneration, byteLength, sha256)`. Readers never wake sleeping sandboxes.
- **One logical peer connection** per peer pair with `connectionGeneration` fencing.
- **NetBird deployment matrix:** `cloud-byop`, `self-hosted` (embedded proxy with `Private` mode), or `direct` private HTTPS—see [quickstart-homelab.md](quickstart-homelab.md). Two Kestrel listeners keep private UI/SSE/commands/uploads/PTY separated from public `/hooks/*` (and opt-in `/s/*`). Sandbox setup keys are single-use (`usage_limit = 1`, `expires_in ≤ 1 h`), persisted on disk, and peers are explicitly deleted via API on sandbox deletion. Tailscale remains pluggable behind `IMeshProvider`.

### Agent 37 Lifecycle & Golden Images
- **Two `HttpClient`s** (`AllowAutoRedirect = false`): `Agent37ManagementClient` (`api.agent37.com/v1`) and `Agent37GuestClient` (`X-Agent37-Key` + `X-Noe-Token` to port `18420`). Guest endpoints are `/_noe/livez` and `/_noe/readyz` (never `/health`).
- **Verified contract:** `Idempotency-Key` honored within 24 h (`201` and replayed `200`); **`$0.08/GB-mo`** for persistent disks and stored snapshots; `default` (4 vCPU / 16 GB) costs **`$14.40/mo`** compute-only (`$15.36` with default 12 GB disk, **`$17.60`** with Noe's explicit 40 GB disk, **`$3.20`** asleep); `vm` max disk **100 GB**; `auto_sleep: true`, `idle_timeout_seconds: 3600`, **`auto_wake: false`**, **`auto_delete_seconds: null`**.
- **4-stage bootstrap:** `processAlive` → `authenticated` (one-use bootstrap token) → `stateSynchronized` → `executionReady`. `exec` is reserved for fixed recovery commands with zero secrets.
- **Sleep & evacuation:** Activity heartbeat every 10 min only while `lifecycle_holds` exist (stops on drain). Reactive sleep after **12 min** idle (mutex-guarded drain + generation-bound flush + clean close + `POST /sleep`). Reactive delete after **10 days** idle **only after verified `evacuation_manifests` acknowledgements** and a `deletion_receipts` row.
- **Golden images:** Operator-built private `linux/amd64` templates pinned in `docker/manifest/toolchain.lock.json` (12 GB CI warning, 15 GB limit). Docker/containerd storage lives at `/home/node/.docker-data`, Playwright browsers at `/home/node/.caches/ms-playwright`, and toolchain caches under `/home/node/.caches/`. Credential-free `builder` mode produces `filesystem` snapshots verified by an automated hygiene test.
- **Placement & budget:** Atomic `placement_reservations` (≤ 2 turns/vCPU, RAM < 80%, ≥ 4 GiB free disk, trust groups), pre-wake only on execution intent, soft cap at 80%, dispatch cap at 100%.

---

## 7. Proof-of-Work, `VerificationRound` & Auto-Merge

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
    SE --> SS["Datastar SSE patch to all viewers"]
    CF --> PU["VAPID push<br/>(3-minute escalation rules)"]
```

- **Clean evidence runner:** Independently materialized detached worktrees with private-index pre/post tree snapshots (tree mutation fails even on exit 0). `noe/proof-of-work` check run never satisfies a requirement.
- **Trusted C# `VerificationRound` reducer:** Joins immutable `evidence_records` for the same `(projectId, repositoryId, prNumber, headSha, baseSha, policyDigest, round)`. Only the reducer emits `proof_of_work.verified` (once via `pow-verified:{roundKey}`).
- **Merge executor:** Prefers GitHub Merge Queue (`merge_group` events); falls back to per-`(repo, base)` serialized merging requiring server-enforced strict up-to-date status checks without App bypass. Re-fetches authoritative state and freeze flags immediately before `PUT /merge` with `sha = headSha`. Max 3 update-branch attempts before `Needs you`.
- **Post-merge cleanup:** Deletes remote branch only if tip equals verified tip; verifies local landing via `git merge-tree --write-tree origin/<base> <tip>` equaling `origin/<base>^{tree}` before CAS `update-ref -d`.

---

## 8. UI Architecture & OLED Design System

- **Pure Blazor Static SSR (`.razor`):** Registers `AddRazorComponents()` only—no interactive render modes, no persistent circuits, no WASM, no Node/Tailwind build. Full pages return `RazorComponentResult<TPage>`. Static assets use `app.MapStaticAssets()`. Markdown renders via Markdig with `DisableHtml()`.
- **Pooled `HtmlRenderer` (`IRazorFragmentRenderer`):** Renders viewer-independent fragment components from a bounded pool (recycled every 512 renders) into `StringWriter` or SSE `PipeWriter`.
- **Datastar 1.0.5 core (MIT, ~14 KB gzip / ~35.7 KB raw) SSE:** Default zero-dependency `PipeDatastarStream` emits `datastar-patch-elements` and `datastar-patch-signals`. One multiplexed stream per tab (`GET /sse/app`) over HTTPS + HTTP/2 (HTTP/1.1 on desktop loopback). Responses disable buffering and compression, include monotonic `id: stream_seq`, send `: keepalive` + `{"_hb": ms}` every 15 s, replay via `Last-Event-ID`, and use a watchdog (`noe-watchdog.js`). Slow sockets > 10k events or 4 MiB behind skip to a fat morph; blocked flushes close after 10 s.
- **Hot token streaming:** Trailing block appends escape-wrapped spans coalesced every **40 ms** (`30–60 ms`). On block close, one `outer` morph replaces the tail with immutable `HtmlRenderer`-rendered `NoeMarkdownBlock`. Background subagents (18–98) update compact `_swarm` signals every **250–1,000 ms**.
- **Four `data-ignore-morph` Web Components:**
  - `<noe-composer>` (IME-safe, `@`/`/` mentions, `Enter`=Steer / `Ctrl+Cmd+Enter`=Interrupt / `Alt+Enter`=Queue, `aside` toggle, `/upload/attachments`, `localStorage` drafts)
  - `<noe-terminal>` (`xterm.js` over authenticated binary `/ws/pty/{sandboxId}/{ptyId}` with 30 s one-use ticket, viewer output-only, ≤ 1 MiB buffer)
  - `<noe-diff>` (virtualized per-hunk diff + inline review finding triage)
  - `<noe-stream-scroll>` (measured heights, ~300 DOM rows, stick-to-bottom within 48 px, prepend history)
- **Desktop shell & PWA:** Thin WebView (**NeoAstra 1.15.1**) authenticating via a 256-bit one-use loopback bootstrap credential (`#c=…` stripped via `history.replaceState`, exchanged for `HttpOnly; SameSite=Strict` cookie). Minimal `sw.js` caches app shell only—**never** intercepts `/sse/*`, `/cmd/*`, `/upload/*`, `/ws/*`, or `/hooks/*`.
- **OLED-first theme (`wwwroot/css/tokens.css`, pure CSS):** True-black canvas `#000000`, surfaces `#080808` / `#101010` / `#161616`, hairlines `#1f1f1f` / `#2a2a2a`, body text `#ededed`, muted `#9a9a9a`, system font stacks, vibrant semantic accents (statuses, `Needs you` `#ff3ea5`, specialist badges, swarm `#ffe14d`, verified `#2ee59d`, per-Bot accent override). Status dots encode color + shape. Secondary light theme toggle.

---

## 9. Security, Observability & Codebase Harvest

- **Security posture:** AES-256-GCM vault (random key generations, optional password wrapping, AAD identity, versioned rotation); device sessions + 10-min step-up; `Host`/`Origin`/CSRF guards; streaming HMAC ingress; SSRF-safe allowlisted HTTP; `ArgumentList` with no shell, leading-`-` guard, and symlink-escape rejection; digest-pinned toolchains; automated restore drills.
- **Observability:** OpenTelemetry (GenAI conventions, `traceparent` across mesh RPC/MCP/subagents, prompt content off by default), `XenoAtom.Logging` (secret-masked), `RunFact` telemetry, and v2 metrics (`noe.db.writer.*`, `noe.sse.commit_to_flush_ms`, cursor lag, fat-morph count, queue depth/age/dead-letter, `outcome_unknown` count, authority term changes, render cache hit ratio).
- **Upstream harvest:** `src/upstream/codealta/` holds the harvested CodeAlta projects (BSD-2-Clause; 37 projects currently, trimmed to 31 once finalized: 28 runtime libraries + 3 dev tools staying inside `src/upstream/codealta/`; `tools/upstream/` holds only `.gitkeep`). Algorithms ported from `t3code` (MIT) are unofficial derivatives excluding T3 trademarks (`TRADEMARK.md`); `vmbridge` (MIT) contributes Agent 37 operational patterns; `openbot-hub/openbot` (PolyForm-NC) contributes ideas only with zero code copied. See [LICENSE](../LICENSE) and [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
