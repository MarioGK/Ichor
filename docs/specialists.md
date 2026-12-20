# Project Bot, Specialists & Harnesses

## 1. One Project Bot per Repository

Every repository gets **exactly one persistent, persona-free Project Bot**:

- **Deterministic ID (`DET-ID`):** `BotId = H("bot", projectId)` with `UNIQUE(project_id)`. Concurrent creation on two peers converges to a single row.
- **Project Drive:** `BOT.md`, `TEAM.md`, `NOTES.md`, `DIGEST.md`, `pages/`, `reports/`, and `handoffs/` use **version CAS** (`R-CAS`) with retained revisions and visible conflict copies. In multi-member workspaces, collaborator learning edits to `BOT.md`/`TEAM.md` go through `drive_learning_proposals` with an owner approval gate.
- **Nested `AGENTS.md`:** Loaded lazily on the first file-tool touch inside a subtree and sticky once loaded. Deeper files take precedence.

## 2. Built-in Functional Specialists

Under the Project Bot, four functional specialists coordinate work:

| Specialist | Edits | Default profile | Output ports |
|---|---|---|---|
| **`PM`** | Drive `NOTES.md` only | `flash-default` (escalates to `frontier-plan`) | `ready \| needs_input \| split` |
| **`Coding`** | Own worktree under a **mutation lease** | `flash-code` | `pr_ready \| rework_done \| blocked` |
| **`QA`** | None (proposes tests) | `flash-default` | `pass \| fail \| blocked` |
| **`Review`** | None | `flash-code` + `frontier-review` critic | `pass \| rework` |

**Fail-fast startup validation:** Every built-in and custom specialist reference to a profile, model, or skill is validated at startup. Unknown references fail fast.

## 3. Work-Splitting, Mutation Leases & Breakers

- **Worktree mutation lease.** `worktree_leases(worktreeId, holder, fenceToken, expiresAt)` enforces **at most one writer per worktree**. Every file-mutating tool call must present the current `fenceToken`.
- **Side chats** are read-only by default and may request the write lease only while the parent thread is idle.
- **Take over / Hand back.** A human can take over a worktree to acquire a new `fenceToken`; outstanding bot writer permissions are revoked immediately.
- **Subagents:**
  - `fresh` isolation allocates its own worktree and mutation lease.
  - `shared` isolation is read-only.
  - `branchMode`: `parallel` or `stacked`.
  - Maximum nesting depth: **3**.
  - `fan_out` completion modes: `all`, `quorum`, `first`.
- **Loop breakers:** per-edge `maxReturns` (`review->coding = 2`, `gates->coding = 3`), `causationDepth ≤ 8`, per-action hourly budgets, and USD/token caps.

## 4. Flash Playbook & Versioned Provider Profiles

`provider_profiles` are versioned data keyed by `(provider, endpoint)` with effective dates. Each version specifies model ID format (bare or prefixed), wire API (Chat, Responses, stateless Responses), parameter mapping (`reasoning_effort` vs `reasoning.effort`), pricing (input, cached, output, peak windows), and capability flags (`parallel_tool_calls`, strict schemas, precision).

- **`flash-default`:** `Meta Muse Ember 1.1` → overflow to `DeepSeek-V4.1-Flash-1214`.
- **`flash-code`:** `DeepSeek-V4.1-Flash-1214` → peak override to `Meta Muse Ember 1.1`.
- **Ember guardrails:** Fireworks `Ember-1` guard retained; `max_tokens` and effort caps; mandatory grounding; `150 RPM` / `3M TPM` tracked via account quota leases.
- **DeepSeek settings:** frozen prefix order, shared deterministic `user_id`, peak-hour awareness, OpenRouter pinning (FP8/bf16 with `parallel_tool_calls`).
- **Adaptive SWA priming:** `FlashRouter` tracks measured `prompt_cache_hit_tokens` and `prompt_cache_miss_tokens` per fan-out and prefix family. Priming runs only when measured rolling savings are positive; otherwise it disables itself for that prefix family.

## 5. Six Harnesses & Seven Parity Contracts

Every adapter is addressed by `ProviderInstanceId`, isolates accounts by config directory with ambient credentials stripped, exposes a **probed `ProviderGeneration`** and probed capabilities, and stamps events with `(threadId, ownerEpoch)`.

Each of the **7 parity contracts** across the **6 harnesses** is backed by recorded replay fixtures (`T01`–`T06`) and a scripted live validation before any golden image promotion:

| # | Harness generation | Wire / probe | Mandatory parity evidence | Fixture |
|---|---|---|---|---|
| 1 | **Direct API** (DeepSeek Flash, Muse Ember, OpenAI, Anthropic, Google, Mistral, xAI) | HTTP/SSE SDKs; profile version | Tool boundary, compaction checkpoint, cache telemetry (hit/miss tokens), cancellation, provider switch with handoff | `T01` |
| 2 | **OpenCode v1** | Direct HTTP + SSE (never ACP); `/api/info` + `/global/health` JSON shape probe | HTTP/SSE, `session.fork`, summarize, validated tail (`cutIndex`, SHA snapshot), stream recovery | `T02` (v1) |
| 3 | **OpenCode v2** | Direct HTTP + SSE; same probe (native compaction gated `≥ 2.3.1`) | Generation detection, execution events, native compaction consumption (`session.compact`), stream recovery, no simultaneous compaction | `T02` (v2) |
| 4 | **Codex** | stdio JSON-RPC app-server; version-probed async-compaction shape (bool vs table) | App-server version compatibility, native async compaction (bool/table), resume, steer | `T03` |
| 5 | **Claude Code** | `stream-json`; CLI version matrix | Settled fork, **fail-closed splice**, warm-cache expiry tracking (conservative on unknown TTL), background-work exclusion, adoption recovery | `T04` |
| 6 | **Antigravity** | Official workspace sign-in with `agy login --no-browser`. Headless turns use the CLI stream-JSON format. | Noe tool catalog, persisted Noe chat context, and cancellable CLI processes | Native CLI decoder tests |
| 7 | **Pi** | Direct RPC; version + extension API | RPC, helper snapshot, live extension consumption + acknowledgement, cancellation | `T06` |

**Version-specific rules:**
- **OpenCode:** subscribe to SSE *before* dispatching; recover interrupted streams and detect silent stalls; never run native compaction and Noe speculative compaction simultaneously.
- **Codex:** unknown cache expiry is treated as unsupported for deadline-based optimization.
- **Claude Code:** compaction bridge fails closed; speculative prep never wakes a sleeping sandbox solely for cache optimization.
- **Pi:** requires live native-consumption acknowledgement from the extension.
- **Promotion rule:** bumping any CLI version in `docker/manifest/toolchain.lock.json` requires passing its parity fixtures plus staged live validation before the snapshot stamp becomes `ready`.

## 6. Kernel Outbox, AIMD & Account Quotas

The execution kernel places durable `ICommandAdmission` in front of per-thread actors and uses a 4-lane owner-local outbox (`effects` queue):

| Lane | Soft | Hard cap | `slotWait` | Workload |
|---|---|---|---|---|
| `control` | 8 | 16 | 30 s | Interrupt, steer, respond, detach, cancel, drain |
| `turns` | 20 | 64 | 10 s | Agent turns (**last hard permit reserved for foreground human turns**) |
| `titles` | 3 | 3 | 30 s | Titles, digests |
| `housekeeping` | 4 | 8 | 30 s | Checkpoints, cleanup, journal sync |

- **AIMD** runs per provider instance (`healthy | probing | recovering`) and never holds a permit for a waiting parent.
- **Account-level quota leases** (`quota_leases`, renewable TTL) sit above AIMD so multiple instances sharing one billing account cannot exceed RPM, TPM, concurrency, or cost limits.
- **Restart behavior:** process-bound effects retire rather than replay; interrupted turns enqueue at most one gated `continue` (crash-loop capped).

## 7. Compaction & Authoritative Thread Migration

Noe ports `t3code`'s compaction and handoff algorithms across five layers (credit and trademark exclusion noted in [README.md](../README.md)):

- Full `handoffBudget` (including remaining-window bound) and `ContextHandoffDelivery` tracking (`pending`, `inline`, `injected`, `confirmed_unsent`).
- Persisted `compaction_adoptions` intents and fail-closed Claude compaction bridge.
- **7-state authoritative thread migration** moving through `thread_transfers` with epoch bumping (`ownerEpoch`). Writers reject stale epochs with terminal `OwnerEpochMismatch`.

## 8. Configuring Agents in `.noe/policy.toml`

Repository policy is read **only from the trusted base revision**. Changes to `.noe/agents/**`, `.noe/skills/**`, and `.noe/policy.toml` are in the default protected-path set and require owner approval before taking effect:

```toml
[agents]
review_angles = ["bugs", "security", "tests"]
max_returns = { "review->coding" = 2, "gates->coding" = 3 }
```
