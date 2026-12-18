# F03 — Agent 37 & NetBird Feasibility Spike and Wire-Contract Report

- **Packet:** `F03` (Feasibility Spike — Agent 37 + NetBird contract & recorded HTTP fixtures)
- **Date:** 2026-12-18
- **Status:** Spec-verified contract & 34 deterministic HTTP fixtures complete; live cloud execution deferred to opt-in `T12`
- **Downstream consumers:** `S01`, `S02`, `S03`, `S04a`, `S04b`, `S05`, `S08`, `N03`, `N07`, `T12`
- **References:**
  - Master Plan v2 (§9, §10, §22, §25.6, §26.3)
  - Astra Architecture Review (`H07`, `H09`, `H12`, `H13`, `B05`, `B06`, `H10`, `H11`)
  - `vmbridge` reference adapter (`apps/server/src/providers/agent37.ts`, `pricing.ts`)
  - Agent 37 first-party API specification (`https://www.agent37.com/docs/llms-full.txt`)
  - NetBird OpenAPI specification (`netbirdio/netbird` `shared/management/http/api/openapi.yml`) & NetBird official docs (`nblink`, `reverse-proxy/authentication`, `reverse-proxy/bring-your-own-proxy`)

---

## 1. Host Environment & Scope Disclosure (Honest Status)

On this build host:
- `AGENT37_API_KEY` is **not set**.
- The `netbird` CLI binary is **not installed** (`which netbird` → not found).

Accordingly, **zero live cloud API calls were executed**, **zero live latencies were invented**, and **no authentication was bypassed**. Every wire contract, status code, JSON schema, header, error envelope, pricing rule, and fixture in this report is verified directly from Agent 37's and NetBird's authoritative first-party specifications and OpenAPI definitions, cross-checked against `vmbridge` and the Astra review. Live runtime measurements (cold-storage relocation wall-clock timing, live gVisor netstack UDP/ICE traversal, live gVisor UID switching, and live wake/sleep p95 latencies) are explicitly deferred to opt-in execution in `T12` once workspace credentials are supplied.

---

## 2. Executive Decisions & High-Impact Contract Findings

Six concrete contract findings affect `S01`, `S02`, `S03`, and `N07` directly and prevent implementation bugs before code is written:

| # | Area | Finding & Impact | Mandatory Implementation Rule |
|---|---|---|---|
| **1** | **Agent 37 `Idempotency-Key` format** | `plan.md` §10.2 wrote `sbx-create:{intentId}`, which contains a colon (`:`). Agent 37 enforces **1–255 ASCII letters, digits, hyphens, or underscores** (`^[A-Za-z0-9_-]{1,255}$`). A colon will be rejected (`400 invalid_request`). | `S01` MUST emit `sbx-create-{intentId}` (hyphens/underscores only) and validate against `^[A-Za-z0-9_-]{1,255}$`. |
| **2** | **NetBird `expires_in` minimum is 24 h** | `plan.md` §9.4 requires `expires_in ≤ 1 h`, but NetBird's OpenAPI `CreateSetupKeyRequest.expires_in` enforces **`minimum: 86400`** (24 h) and `maximum: 31536000` (1 y). | `N07` MUST send `type: "one-off"`, `usage_limit: 1`, `ephemeral: false`, `expires_in: 86400`, AND schedule an authority-side revocation via `PUT /api/setup-keys/{keyId}` (`{"revoked": true, "auto_groups": [...]}`) immediately after enrollment or on the ≤ 1 h deadline. |
| **3** | **gVisor userspace mesh: `NB_USE_NETSTACK_MODE=true` chosen over `nblink`** | `nblink` is HTTP-only today (raw TCP/UDP/SOCKS5 are not yet shipped) and its official docs warn that *"without a setup key every start runs the browser flow, even when the peer's session is still valid"*, breaking unattended recovery after `memory_not_restored` wakes with single-use keys. | **`default` (gVisor) sandboxes use `netbird` daemon in `NB_USE_NETSTACK_MODE=true` with loopback SOCKS5 (`127.0.0.1:1080`)** wired into `SocketsHttpHandler.Proxy`. `vm` sandboxes use kernel WireGuard. Agent 37 inbound (`https://{id}-18420.agent37.app`) is the generation-fenced alternate. Never run two NetBird identities on one sandbox. |
| **4** | **Two Agent 37 error envelopes** | Sandbox Management API (`api.agent37.com/v1/*`) returns a nested object `{"error": {"code": "...", "message": "...", "detail"?: "..."}}`. Guest/edge/exec/logs transport rejections (`sandbox.agent37.app`, `{id}-{port}.agent37.app`) return a **flat string** `{"error": "<code>", "message"?: "..."}` (e.g., `409 {"error": "auto_wake_disabled"}`). | `S01` error deserialization MUST check `error.ValueKind == JsonValueKind.String` before reading `error.code`. |
| **5** | **Create-time `env` persists across sleep & rebuilds** | Agent 37 stores `env` from `POST /v1/instances` and replays it on every container rebuild (`restart`, `update`, `resize`, and `memory_not_restored` wakes). `PATCH env` is stored-only (not applied on checkpointed wake). | `S02` MUST invalidate `NOE_BOOTSTRAP_TOKEN` server-side upon first redemption at `POST /_noe/bootstrap` AND unset it via `PATCH /v1/instances/{id}` `{"env": {"NOE_BOOTSTRAP_TOKEN": null}}`. |
| **6** | **NetBird `DELETE /api/peers/{peerId}` returns `200` empty body** | OpenAPI defines `200` with `content: {}` (not `204`). Retry cleanup can observe `404`. | `N07` treats `200`, `204`, and `404` on `DELETE /api/peers/{peerId}` as idempotent deletion success. |

---

## 3. §26.3 Feasibility Gates Checklist

| Gate Item (`plan.md` §26.3) | Status | Verified Result / Fallback |
|---|---|---|
| Agent 37 `Idempotency-Key` 201 vs replayed 200 (incl. provisioning & 409 mismatch) | **Spec-verified** | 24 h window; `^[A-Za-z0-9_-]{1,255}$`; `201` first, `200` replay (`running` or `provisioning`), `409 idempotency_key_reused` on body change; freed on failed/deleted. |
| Agent 37 `auto_sleep`, `auto_wake: false`, `auto_delete_seconds: null`, `exec` activity | **Spec-verified** | `auto_wake: false` returns flat `409 {"error": "auto_wake_disabled"}` on URLs and refuses SSH; `start`/`exec`/`update`/`restart` still wake; `exec` counts as activity; `logs`/`metrics`/`GET` never wake or reset idle timer. |
| `vm` 4/32, 8/64 and `performance` pricing & disk limits | **Spec-verified** | Exact official tables in §4.2 below (`vm` = 2.5× default compute, `performance` = 4× default compute, disk `$0.08/GB-mo`, max 60 GB on 2/4 and 100 GB on all larger VM/perf shapes). |
| Create-time bootstrap config persisting across sleep | **Spec-verified** | `env` persists across checkpointed wake (in process memory) and rebuild/fresh-boot wake (re-injected from stored `env`). Bootstrap token MUST be server-side one-use + unset via `PATCH env: null`. |
| NetBird `Private` capability for chosen deployment | **Spec-verified** | Exposed via `ProxyCluster.private` (`GET /api/reverse-proxies/clusters`) and `ReverseProxyDomain.supports_private` (`GET /api/reverse-proxies/domains`). Shared Cloud clusters report `private: false`; BYOP (`type: "account"`) or self-hosted embedded proxy required for NetBird-Only Access. |
| gVisor userspace mesh choice (`NB_USE_NETSTACK_MODE` vs `nblink`) | **Decision locked; live UDP/ICE deferred to `T12`** | `NB_USE_NETSTACK_MODE=true` + loopback SOCKS5 (`127.0.0.1:1080`) chosen. Live connectivity test inside Agent 37 gVisor deferred to `T12`. |
| UID switching on `default` (gVisor) | **Deferred to `T12` (safe fallback active)** | Agent 37 templates run as `node` with passwordless `sudo` and `exec` allows `user: "root"`, making `setpriv`/`sudo -u` plausible, but live gVisor capability verification requires `AGENT37_API_KEY`. **Until `T12` passes, `S03` MUST enforce D8/B06 trust-group isolation (never mix public repos and sensitive private projects on the same `default` sandbox).** |
| Cold-storage relocation wall-clock timing | **Deferred to `T12` (wire contract verified)** | Wire behavior verified (§4.8: `start` may return `202 starting`, `stop`/`snapshot`/`backups` return `400`/`409` while parked, `restart` works directly). Wall-clock restore duration requires live measurement in `T12`. |

---

## 4. Agent 37 Verified HTTP/JSON Wire Contract

### 4.1 Two-Plane Clients, Authentication & Strict Validation (`H13`, `S01`)

Agent 37 separates control-plane management from sandbox/guest traffic using the same `sk_live_...` workspace key over **two distinct headers and hosts**. `S01` MUST maintain two dedicated `HttpClient` instances, both configured with `SocketsHttpHandler.AllowAutoRedirect = false` so credentials never follow redirects:

| Client | Base URL(s) | Auth Header | Notes |
|---|---|---|---|
| `Agent37ManagementClient` | `https://api.agent37.com/v1` | `Authorization: Bearer {apiKey}` | Management CRUD, lifecycle, snapshots, templates, builds, metrics, usage, billing, webhooks. |
| `Agent37GuestClient` | `https://{id}-{port}.agent37.app` and `https://sandbox.agent37.app` | `X-Agent37-Key: {apiKey}` (dynamic getter) + `X-Noe-Token: {sandboxToken}` on guest app routes | Edge strips `X-Agent37-Key`, all `X-Agent37-*`, and any `Authorization: Bearer sk_live_*` before forwarding to guest. Used for `/_noe/livez`, `/_noe/readyz`, `/_noe/bootstrap`, `/v1/instances/{id}/exec`, `/v1/instances/{id}/logs`. |

**Validation & reservation invariants (ported from `vmbridge` `agent37.ts` + Agent 37 docs):**
1. **Strict instance ID validation:** Validate every instance ID returned by Agent 37 before interpolating into any URL: `^[a-z0-9]{1,63}$` (Agent 37 currently issues bare 10-character lowercase alphanumeric IDs such as `ab12cd34ef`, no prefix). Reject dots, slashes, hyphens, or uppercase/control characters to prevent SSRF or subdomain smuggling of `X-Agent37-Key`.
2. **Dynamic API key getter:** Read the workspace key per request via a delegate (as in `vmbridge`), so key rotation updates existing long-lived connections without restarting sandboxes.
3. **Reserved ports & paths:**
   - Guest Noe listener port: **`18420`** (`https://{id}-18420.agent37.app`).
   - Reserved/avoided ports: `22022` (platform SSH), `22023` (dashboard terminal), `3737` (default agent gateway fallback), `7681` (base template ttyd).
   - **Never use `/health`:** Agent 37's edge intercepts `/health` and answers `{"ok": true}` without authentication and without reaching the guest. Noe guest endpoints are strictly `/_noe/livez`, `/_noe/readyz`, and `/_noe/bootstrap`.
4. **No `signed-url` for programmatic guest control:** Signed URLs expire (60 s–7 d) and cannot be revoked early; `Agent37GuestClient` always uses `X-Agent37-Key` + `X-Noe-Token`. Signed URLs (`POST /v1/instances/{id}/signed-url`, with `embed: true` for iframe previews) are only for user-facing browser tabs/previews.
5. **No silent 15-minute TCP drops:** Agent 37 enforces a 15-minute silence timeout (`504 upstream_timeout` on URLs; `504 try_again` on `exec`). `SocketsHttpHandler` MUST enable TCP keepalive (`KeepAlivePingDelay` / socket keepalive) on long-lived streams.

### 4.2 Verified Sizing, Regions, Disk Limits & Pricing (`H09`, `S03`, `S08`)

**Base rates (metered per minute over 730 h/mo):**
- `default` (gVisor, **`us` only**): **$0.80 / vCPU-mo** + **$0.70 / GB-RAM-mo** (1× compute).
- `vm` (KVM full kernel, `us` / `eu` / `ap-south`): **2.5×** default compute rate.
- `performance` (dedicated-core KVM VM, `us` / `eu` / `ap-south`): **4×** default compute rate.
- Persistent disk (all types, running, sleeping, or stopped): **$0.08 / GB-mo** (whole GB only; disk can grow via `resize`, never shrink).
- Stored snapshots (all modes; `full` includes saved memory): **$0.08 / GB-mo** on stored `size_bytes` until template deletion.
- Backups (`/home/node` or `mount_path`): **7 nightly rotating + 1 manual on-demand, free** (manual backup rate-limited to 1 per 15 min per instance → `429 rate_limited` + `Retry-After`).
- Writable OS layer outside `mount_path`: **10 GB** shared overlay (separate from billed disk; reset on `update`; Docker/containerd MUST store data on billed disk under `mount_path`).

**Verified shape & pricing matrix:**

| Runtime `type` | Regions | Shape (`cpu`/`memory`) | Allowed Disk (GB) | Default Disk (GB) | Compute-Only / mo | Total at Default Disk / mo | Total at 40 GB Disk / mo |
|---|---|---|---|---:|---:|---:|---:|
| `default` | `us` only (`eu`/`ap-south` → `400`) | 2 vCPU / 4 GB | 2–12 | 4 | $4.40 | $4.72 | N/A (max 12 GB) |
| `default` | `us` only | 4 vCPU / 8 GB | 2–20 | 6 | $8.80 | $9.28 | N/A (max 20 GB) |
| `default` | `us` only | **4 vCPU / 16 GB** *(Noe default pool)* | **2–40** | 12 | **$14.40** | **$15.36** | **$17.60** ($3.20 asleep) |
| `default` | `us` only | 4 vCPU / 32 GB | 2–80 | 24 | $25.60 | $27.52 | $28.80 |
| `vm` | `us`, `eu`, `ap-south` | 2 vCPU / 4 GB | 2–60 | 4 | $11.00 | $11.32 | $14.20 |
| `vm` | `us`, `eu`, `ap-south` | 2 vCPU / 8 GB | 2–100 | 6 | $18.00 | $18.48 | $21.20 |
| `vm` | `us`, `eu`, `ap-south` | 4 vCPU / 8 GB | 2–100 | 6 | $22.00 | $22.48 | $25.20 |
| `vm` | `us`, `eu`, `ap-south` | **4 vCPU / 16 GB** | **2–100** | 12 | **$36.00** | **$36.96** | **$39.20** |
| `vm` | `us`, `eu`, `ap-south` | **4 vCPU / 32 GB** *(Noe `vm` pool)* | **2–100** | 24 | **$64.00** | **$65.92** | **$67.20** ($72.00 @ 100 GB) |
| `vm` | `us`, `eu`, `ap-south` | 8 vCPU / 32 GB | 2–100 | 24 | $72.00 | $73.92 | $75.20 |
| `vm` | `us`, `eu`, `ap-south` | **8 vCPU / 64 GB** *(Noe `vm-xl` pool)* | **2–100** | 48 | **$128.00** | **$131.84** | **$131.20** ($136.00 @ 100 GB) |
| `performance` | `us`, `eu`, `ap-south` | 2 vCPU / 4 GB | 2–60 | 4 | $17.60 | $17.92 | $20.80 |
| `performance` | `us`, `eu`, `ap-south` | 4 vCPU / 8 GB | 2–100 | 6 | $35.20 | $35.68 | $38.40 |
| `performance` | `us`, `eu`, `ap-south` | 4 vCPU / 16 GB | 2–100 | 12 | $57.60 | $58.56 | $60.80 |
| `performance` | `us`, `eu`, `ap-south` | 4 vCPU / 32 GB | 2–100 | 24 | $102.40 | $104.32 | $105.60 |
| `performance` | `us`, `eu`, `ap-south` | 8 vCPU / 64 GB | 2–100 | 48 | $204.80 | $208.64 | $208.00 ($212.80 @ 100 GB) |

**Workspace running-RAM tiers (`GET /v1/billing` → `memory_limit_gb`):**
- Tier `0` (free credit before first top-up): **32 GB**
- Tier `1` (first top-up, any amount): **40 GB**
- Tier `2` (total top-ups ≥ $50): **200 GB**
- Tier `3` (total top-ups ≥ $250): **1,000 GB**
- Tier `4` ($500/mo plan): **3,200 GB**
Sleeping and stopped instances do **not** count toward `memory_limit_gb`.

### 4.3 Create & `Idempotency-Key` Contract (`S01`)

- **Endpoint:** `POST https://api.agent37.com/v1/instances`
- **Headers:** `Authorization: Bearer sk_live_...`, `Content-Type: application/json`, `Idempotency-Key: sbx-create-{intentId}`
- **Key rules:**
  - Format: `^[A-Za-z0-9_-]{1,255}$` (**no colons**).
  - Scope: per workspace, **24-hour** retention window.
  - First call → **`201 Created`** with full `Instance` object (once `running`).
  - Retry with same key & identical request body within 24 h → **`200 OK`** with current `Instance` object (note: `status` may still be `"provisioning"` if original create is in flight → poll `GET /v1/instances/{id}` until `"running"`).
  - Retry with same key & **different** request body → **`409 Conflict`** `{"error": {"code": "idempotency_key_reused", "message": "..."}}` (terminal error — never silently mutate & retry).
  - Key is **freed** if the instance failed to create (e.g., `503 no_capacity`, `502 provisioning_failed`, `402 insufficient_balance`) or was deleted.
  - After 24 h, `S01` reconciles uncertain outcomes via `GET /v1/instances` matching `metadata.noe_intent_id`.
- **Mandatory Noe create fields on every user-work sandbox:**
  - `resources.disk`: explicitly requested (e.g., `40` on `default` 4/16; never rely on the 12 GB default).
  - `auto_sleep: true`
  - `idle_timeout_seconds: 3600` (safety net; valid API range `300..259200`, default `900`).
  - `auto_wake: false` (prevents accidental URL/SSH wakes; valid on create & `PATCH`).
  - `auto_delete_seconds: null` (disables provider auto-delete; valid range `3600..31536000` or `null`).
  - `metadata`: `noe_intent_id`, `noe_pool`, `noe_trust_group`, `noe_generation` (max 4 KB serialized).
  - `env`: write-only (never returned by `GET` or `PATCH`), max 128 KB/var, 256 KB total; keys `[A-Z][A-Z0-9_]*`; **six reserved names rejected with `400 invalid_request`**: `AGENT37_INSTANCE_ID`, `AGENT37_RUNTIME_IMAGE_REF`, `AGENT37_AGENT_TYPE`, `AGENT37_GATEWAY_PORT`, `OPENCLAW_GATEWAY_PORT`, `OPENCLAW_CONTROL_UI_INSTANCE_ORIGIN`.
- **Instance object (`GET /v1/instances/{id}`):**
  - All timestamps on the Sandbox API are **Unix epoch seconds** (integers).
  - `type` values: `"default"`, `"vm"`, `"performance"` (deserialize as string / open enum for forward compatibility).
  - `slept_at`: present only while `status` is `sleeping` or `waking`; may be `null` or stale while the checkpoint is still being written.
  - `past_due`: boolean flag (not a status); when `true`, the instance is force-slept without checkpoint and returns `402 insufficient_balance` on `start` / `402 {"error": "instance_suspended"}` on URLs.

### 4.4 Lifecycle, Activity, `PATCH env` & `memory_not_restored` (`H07`, `S01`, `S02`, `S04a`, `S04b`)

| Operation | Method & Path | Success Response | Key Wire Semantics |
|---|---|---|---|
| **Sleep** | `POST /v1/instances/{id}/sleep` | `200 {"id", "status": "sleeping"}` | Idempotent if already `sleeping`. Returns `409 try_again` if another op is in flight or checkpointing. Returns **`502 memory_not_saved`** if memory checkpoint failed — **note: the instance IS left `sleeping` without memory** (next wake cold-boots and reports `memory_not_restored`). |
| **Start / Wake** | `POST /v1/instances/{id}/start` | `200 {"id", "status": "running"}` or **`202 {"id", "status": "starting"}`** | Explicit wake works even with `auto_wake: false` and on cold-storage sleepers. Returns `202` when a host move / cold-storage pull outruns the request → poll `GET /v1/instances/{id}` or await webhook. Returns `409 try_again` while a sleep checkpoint is still being written (tens of seconds on large instances). |
| **Stop** | `POST /v1/instances/{id}/stop` | `200 {"id", "status": "stopped"}` | Drops sleep checkpoint; stays down until `start`. Returns `400 invalid_request` if parked in cold storage. |
| **Restart** | `POST /v1/instances/{id}/restart` | `200 {"id", "status": "running"}` | Fresh boot preserving disk; works on sleeping & cold-storage instances (drops memory checkpoint; picks up `PATCH env` edits). |
| **Edit** | `PATCH /v1/instances/{id}` | `200` full `Instance` object | Partial update of `name`, `metadata`, `env`, `auto_sleep`, `auto_wake`, `idle_timeout_seconds`, `auto_delete_seconds`, `network`. **`env` changes are stored only** and do NOT apply to running processes or checkpointed wakes (`null` unsets a key). `auto_sleep` takes effect in ~30 s; `auto_wake` in ~60 s; `network` in seconds (`503 try_again` if propagation pending). |
| **Delete** | `DELETE /v1/instances/{id}` | `200 {"id", "deleted": true}` | Acts once; repeat `DELETE` returns **`404 not_found`**. Settles final billing window immediately. URLs may linger up to ~60 s unbilled while routes drain. Backup copy purged after 7 days. |
| **Snapshot** | `POST /v1/instances/{id}/snapshot` | `201` `Template` object (`status: "saving"`) | Body: `{ name, description?, mode: "filesystem" | "full" }`. `mode: "full"` is `vm`/`performance` only (`400` on `default`). Exempt from 15 GB template image cap; stays private (`public: false`). Child creates cannot change `type` or `region` and cannot shrink `disk` (`400`). Create while `saving` may return `409 try_again`. `GET /v1/templates/{name}` reports `revisions[].snapshot_id` and `size_bytes`. |

**Activity & Auto-Sleep Rules (`H07`):**
- **Resets `idle_timeout_seconds`:** Bidirectional bytes on any instance URL (`https://{id}[-{port}].agent37.app`) OR a `POST .../exec` call.
- **Does NOT reset `idle_timeout_seconds`:** Open idle TCP/WebSocket connections with no traffic, outbound traffic from the sandbox, NetBird-only mesh traffic, `GET /v1/instances/{id}`, `GET .../logs`, or `GET .../metrics`.
- **Waking with `auto_wake: false`:**
  - Instance/preview/signed/public URLs → `409 {"error": "auto_wake_disabled"}` (stays asleep).
  - SSH → refused (stays asleep).
  - `GET .../logs` & `GET .../metrics` → served without waking (stays asleep).
  - `POST .../start`, `POST .../exec`, `POST .../update`, `POST .../restart` → **still wake** the instance! (Therefore `S02`/`S04a` MUST NEVER call `exec` on a sleeping sandbox unless execution intent is held.)
- **Activity heartbeat:** While protected lifecycle holds exist, `S04a` sends `GET https://{id}-18420.agent37.app/_noe/livez` via `Agent37GuestClient` every 10 minutes. Heartbeat stops immediately upon entering `draining`.

**`memory_not_restored` Contract (`S02`):**
- **Never an HTTP error.** The `start` call returns `200`/`202` and transitions to `running`.
- Surfaced in `Instance.status_reason` (via `GET /v1/instances/{id}`) and `instance.status.updated` webhook `data.status_reason`:
  ```json
  {
    "code": "memory_not_restored",
    "message": "Wake booted fresh from disk; processes running before sleep were not restored.",
    "operation": "wake",
    "at": 1797615012
  }
  ```
  (Also emitted with `"operation": "create"` if a `mode: "full"` VM snapshot could not restore RAM.)
- Cleared on the next lifecycle call.
- **Noe `S02` action:** Treat `memory_not_restored` as a clean fresh boot — disk (`/home/node`, persisted NetBird identity, worktrees, journals) is intact, in-memory processes and execution grants are gone. Re-run the 4-stage readiness handshake (`processAlive` → `authenticated` → `stateSynchronized` → `executionReady`) and re-issue current grant generations before dispatching turns.

### 4.5 Error Catalog & Retry Mapping (`S01`)

**Management Plane (`api.agent37.com`) — Nested Envelope `{"error": {"code", "message", "detail"?}}`:**

| HTTP | `error.code` | Retryable? | Noe `S01` / `S03` / `S04` Behavior |
|---:|---|---|---|
| `400` | `invalid_request` | No | Surface bug/validation error (e.g., bad shape, `default` in `eu`/`ap-south`, cold-storage `stop`, reserved env var, `full` snapshot on `default`). |
| `400` | `image_too_large` | No | Built/registered image > 15,000,000,000 bytes (15 GB decimal). |
| `401` | `invalid_api_key` | No | Surface `Needs you` (invalid/revoked workspace key). |
| `402` | `insufficient_balance` | No | Create (< 1 day running rate), past-due `start`, snapshot/build on empty wallet. Zero debit. Surface `Needs you` (top up wallet). |
| `403` | `ip_not_allowed` / `forbidden` / `tier_limit` | No | Surface config/auth error. |
| `404` | `not_found` | No | Treat as deleted/absent (idempotent success on `DELETE`). |
| `409` | `try_again` | **Yes (backoff)** | Instance mid-transition (e.g., writing sleep checkpoint for tens of seconds, or concurrent wake/snapshot). Exponential jittered backoff. |
| `409` | `instance_limit_reached` | **After eviction** | Workspace awake RAM ceiling hit (32/40/200/1000/3200 GB). Queue placement, sleep LRU idle sandbox, or surface `Needs you` if saturated. |
| `409` | `capacity_unavailable` | **Yes (backoff)** | `start`/`resize`: no host has room right now. |
| `409` | `idempotency_key_reused` | No | Same `Idempotency-Key` sent with different body; terminal ledger error. |
| `409` | `build_conflict` | **Yes (wait)** | 10 concurrent template builds running, or build already started. |
| `409` | `webhook_limit_reached` | No | Workspace already has 5 webhooks registered. |
| `429` | `rate_limited` | **Yes (`Retry-After`)** | On-demand backup within 15-minute window or host backup busy. |
| `502` | `memory_not_saved` | No (state=sleeping) | `sleep` failed to checkpoint memory; **instance is now `sleeping` without memory**. Mark `NeedsFreshBootstrapOnWake = true`. |
| `502` | `provisioning_failed` | Conditional | Container/host op failed; parse `error.detail` (up to 2,000-char console tail). Create debited nothing; `Idempotency-Key` freed. |
| `503` | `no_capacity` | **Yes (backoff)** | Create only: no host in requested region fits shape. No cross-region fallback, zero debit, `Idempotency-Key` freed. |
| `503` | `try_again` | **Yes (backoff)** | Transient backing service outage (`metrics`, `template-builds/{id}/start`, `PATCH network` propagation). Note: failed build start leaves build `failed` → create a new build. |

**Guest / Edge / Exec / Logs Transport Plane (`sandbox.agent37.app`, `{id}-{port}.agent37.app`) — Flat String `{"error": "<code>", "message"?}`:**

| HTTP | `error` (flat string) | Retryable? | Noe `S01` / `S02` Behavior |
|---:|---|---|---|
| `402` | `instance_suspended` | No | Workspace past due; surface `Needs you`. |
| `409` | `auto_wake_disabled` | No (unless waking) | Expected confirmation that a sleeping instance stayed asleep; never auto-retry on passive probes. |
| `409` | `instance_limit_reached` | After eviction | Cold-storage/moved sleeper blocked by RAM tier ceiling. |
| `409` | `try_again` | **Yes (backoff)** | `exec` arrived while instance was entering sleep. |
| `502` | `container_unavailable` / `container_unreachable` / `upstream_unreachable` | Transient (`unreachable`) | Distinguish stopped (`unavailable`) vs booting/restarting (`unreachable`). |
| `503` | `instance_saturated` / `host_mesh_not_ready` / `wake_timeout` / `wake_failed` / `try_again` | **Yes (backoff)** | `exec` returns `503 try_again` above 48 concurrent commands or up to ~60 s after host move. |
| `504` | `upstream_timeout` / `try_again` | **Check state first!** | 15-min silence timeout; **command/work continues running inside guest**. Blind retry without `exec.name` duplicates work! |

### 4.6 Template Builds, `exec`, `logs`, `metrics`, `usage` & `billing`

- **Template builds (`S05`, `S06`, `S07`):**
  1. `POST /v1/template-builds` `{ name, size_bytes, default_port, description }` → `201` `{ id: "tb_...", name, status: "created", upload_url, expires_at, max_bytes: 1000000000 }`.
  2. `PUT {upload_url}` with gzipped tar context (`Dockerfile` at root, ≤ 1 GB). **Critical:** Do NOT send `Authorization` / `X-Agent37-Key` to `upload_url`, and disable `Expect: 100-continue` (`HttpRequestMessage.Headers.ExpectContinue = false`).
  3. `POST /v1/template-builds/{id}/start` (optional `{ secrets, registry_auth }`) → `200 { id, status: "building" }`. Max **10** concurrent builds (`409 build_conflict`); 45-min timeout; 15 GB decimal image cap.
  4. Poll `GET /v1/template-builds/{id}` or `GET /v1/template-builds/{id}/logs?offset=N` → `200` with `status ∈ {created, building, ingesting, succeeded, failed}`, `template: { name, revision, image_digest }`, `offset`, `data`. **Note:** Failed builds return **HTTP `200`** with `status: "failed"` and `error: { code, message }` (codes: `build_failed`, `build_timeout`, `invalid_request`, `invalid_image_archive`, `image_too_large`, `image_ingest_failed`, `try_again`, `internal_error`). Polling triggers immediate template registration.
- **`exec` (`POST https://sandbox.agent37.app/v1/instances/{id}/exec`):**
  - Auth: `X-Agent37-Key`. Body: `{ command, user?: "root", background?: bool, name?: string }` (1–128 chars `name` makes resends idempotent while running + 5 min after completion; same `name` with different `command` → `400`).
  - **No `stdin` field exists (`H13`).** Request body max 1 MB; `stdout` & `stderr` capped at 512 KB each (`truncated: true` cuts middle). Nonzero `exit_code` still returns HTTP `200`. Max 48 concurrent execs/instance (`503 try_again`).
  - Noe policy: fixed recovery scripts only (`/opt/noe/bin/noe-guest-restart`, `noe-guest-collect-diagnostics`); never pass secrets in `command`.
- **`logs` (`GET https://sandbox.agent37.app/v1/instances/{id}/logs?tail=500`):**
  - Auth: `X-Agent37-Key` on `https://sandbox.agent37.app`. `tail` default 500, max 2000. Works in any state; **never wakes** sleepers (empty if parked in cold storage). Returns `{ logs, truncated, health: { running, restart_count, exit_code, oom_suspected, resource_verdict: { memory, cpu, disk, overall } }, fetched_at }`.
- **`metrics` (`GET https://api.agent37.com/v1/instances/{id}/metrics?hours=24`):**
  - Auth: `Authorization: Bearer`. `hours` 1..336 (14 days). Never wakes sleepers. Returns `{ series: { cpu_cores, memory_bytes, disk_bytes }, limits: { cpu_cores, memory_bytes, disk_bytes }, hours, step_seconds, fetched_at }`. **Caveat:** `series.memory_bytes` is **empty on `vm` and `performance` instances** — Noe reads guest `/proc/meminfo` over peer RPC for reclaim-aware placement (§10.9).
- **`usage` & `billing` (`S08`):**
  - `GET /v1/usage?from=YYYY-MM-DD&to=YYYY-MM-DD&instance_id=` (≤ 90 d): workspace totals in `total_micros`, `by_integration`, `by_model`, `days[]`, and `instances[]` (note: snapshots appear as separate rows keyed by `snapshot_id`; `instances` is `null` if > 50,000 instance-days). Compute settles at least every 2 h.
  - `GET /v1/instances/{id}/usage?month=YYYY-MM`: per-instance managed spend rollup.
  - `GET /v1/billing`: `{ balance_usd, tier, memory_limit_gb, instance_limit, auto_top_up, past_due }`.

### 4.7 Standard Webhooks Contract (`instance.status.updated`, `S02`)

- **Management:** `POST /v1/webhooks` (`{ "url": "https://hooks.<domain>/hooks/agent37" }` — HTTPS public hostname only, max 5/workspace → `409 webhook_limit_reached`), `GET /v1/webhooks`, `DELETE /v1/webhooks/{id}`. The `secret` (`whsec_<base64>`) is returned **only once** at creation.
- **Delivery headers:** `content-type: application/json`, `webhook-id` (stable across retries), `webhook-timestamp` (Unix epoch seconds), `webhook-signature` (`v1,<base64>` space-delimited list per Standard Webhooks).
- **Cryptographic verification:**
  1. Reject if `|now - int(webhook-timestamp)| > 300` seconds (5-minute replay window).
  2. Decode `key = Base64Decode(secret.TrimPrefix("whsec_"))`.
  3. Compute `expected = Base64Encode(HMAC_SHA256(key, UTF8("{webhook-id}.{webhook-timestamp}.{rawBody}")))` over the **exact raw request bytes** (never re-serialized JSON).
  4. Constant-time compare against any `v1,<sig>` entry in `webhook-signature`.
- **Delivery semantics:**
  - Respond with `2xx` within **5 seconds** (redirects fail). Persist to `inbox_receipts` before responding `202`.
  - **3 attempts:** immediate (~0 s), +1 s, +5 s; after 3 failures, dropped and recorded in `webhook.last_failure`.
  - **Out-of-order delivery is expected** (especially during fast `provisioning` → `running` transitions). Dedupe on `webhook-id` and apply state updates only when `event.timestamp` (ISO-8601 UTC milliseconds) is strictly newer than the last applied status timestamp for `data.id`. Reconcile gaps with `GET /v1/instances`.

### 4.8 Cold-Storage Relocation Behavior

Agent 37 transparently moves long-idle sleeping instances off their home host to cold storage (exact inactivity threshold is platform-internal and undocumented; live timing is deferred to `T12`). Verified API differences once parked in cold storage:
- `POST /start` wakes/relocates it (may return `202 starting` while copying; poll `GET /v1/instances/{id}`).
- `POST /restart` cold-boots it directly.
- `DELETE` succeeds normally.
- `POST /stop` and `POST /backups` return `400 invalid_request`; `POST /snapshot` returns `409 invalid_request` (wake with `start` first).
- URL wake while at workspace RAM ceiling returns `409 instance_limit_reached` instead of temporary wake-and-resleep.

---

## 5. NetBird Verified HTTP/JSON Wire Contract (`H12`, `N07`)

### 5.1 Management REST API Conventions

- **Base URL:** `https://api.netbird.io` (NetBird Cloud) or `https://<self-hosted-management-host>` (self-hosted).
- **Authentication:** `Authorization: Token nbp_...` (Personal Access Token / Service User token) or `Authorization: Bearer <JWT>`.
- **Errors:** Standard HTTP codes (`400`, `401`, `403`, `404`, `409`, `412`, `500`) with `X-Request-Id` header and `ErrorResponse` JSON `{"message": "..."}` (note: some non-409 errors may return an empty body; `N07` must handle empty or JSON error bodies safely).

### 5.2 `Private` Capability Matrix & Reverse Proxy Deployment (`H12`)

NetBird exposes cluster and domain capabilities directly in the REST API:
- `GET /api/reverse-proxies/clusters` → `ProxyCluster[]`:
  - `type`: `"shared"` (platform-operated) vs `"account"` (BYOP, scoped to one account).
  - `online`: boolean (heartbeat within active ~2 min window), `connected_proxies`: integer.
  - **`private`: boolean** — `true` iff at least one connected proxy in the cluster runs embedded in a NetBird client (`netbird proxy`) and serves over WireGuard.
- `GET /api/reverse-proxies/domains` → `ReverseProxyDomain[]`:
  - `validated`: boolean, `type`: `"free" | "custom"`, `target_cluster`: string, **`supports_private`: boolean**.

**Verified fact (`reverse-proxy/authentication.mdx`):** Shared NetBird Cloud clusters (`type: "shared"`) currently report **`private: false`** (`supports_private: false`) and **cannot** serve NetBird-Only Access.

**Noe Deployment Matrix (`IMeshProvider.ValidateDeploymentAsync`):**

| Deployment Mode | Cluster / Domain Check | Private UI Route (`noe.<domain>`) | Public Webhook Route (`hooks.<domain>`) | Certificate & Trust Notes |
|---|---|---|---|---|
| **1. NetBird Cloud + BYOP** | `GET /api/reverse-proxies/clusters` finds an `online: true, type: "account", private: true` cluster + validated domain with `supports_private: true` | `POST /api/reverse-proxies/services` with `mode: "http"`, **`private: true`**, `access_groups: [...]`, no operator auth → anchor private listener (`:8443`) | Separate service with `private: false`, target `path: "/hooks/"`, `access_action: "bypass"` → anchor public listener (`:8444`) | BYOP proxy joins mesh as embedded peer and auto-issues Let's Encrypt certs (TCP 443 `tls-alpn-01`, TCP 80 `http-01`, or DNS-01 static certs for zero public inbound). |
| **2. Self-Hosted NetBird (embedded proxy)** | Same API check (`online: true, private: true`) on management-wide embedded `netbird proxy` | Same `private: true` service → anchor private listener | Separate public service → anchor public listener | `noe init` fails closed if `private: false` or domain `validated: false`. |
| **3. Direct Private HTTPS (no NetBird proxy)** | Bypasses Reverse Proxy API; validates mesh IP + local TLS cert chain | Kestrel terminates TLS on anchor mesh IP (`noe.<domain>` DNS → mesh IP) with ACME DNS-01 or operator cert | External public ingress/tunnel or `netbird expose` → anchor public listener (`/hooks/*` + opt-in `/s/*`) | Simplest path on default NetBird Cloud without running BYOP; cleanest iOS PWA TLS trust. |

**Security & operational pitfalls verified from NetBird docs:**
1. **Two Kestrel listeners are mandatory:** Private listener serves UI/SSE/commands/uploads/PTY (mesh source ranges + `Host`/`Origin` allowlist); public listener maps **only** `/hooks/*` (plus `/s/*` when `share.public_route = true`). NetBird-Only Access cannot combine with operator auth on the same service; separate subdomains (`noe.*` vs `hooks.*`) are required.
2. **Browser DoH pitfall:** NetBird-Only Access distributes private DNS pointing the hostname to the proxy's WireGuard IP. A browser using an independent DNS-over-HTTPS resolver hits the public IP and gets `404 Service Not Found`. `noe doctor` must warn users about browser DoH when using NetBird-Only Access.
3. **Identity header spoofing:** NetBird-Only proxies stamp `X-NetBird-User` and `X-NetBird-Groups` (display values, mutable, not unique). Noe MUST NOT trust these headers as immutable identity or authentication — Noe's own application session cookies and `Principal` rules (§7.7, §8.2) remain authoritative.

### 5.3 Userspace Networking on gVisor: `NB_USE_NETSTACK_MODE` vs `nblink` (F03 Decision)

| Criterion | `netbird` daemon (`NB_USE_NETSTACK_MODE=true`) | `nblink` |
|---|---|---|
| **Privileges required** | Unprivileged userspace (no root, no `/dev/net/tun`, no `CAP_NET_ADMIN`) | Unprivileged userspace (no root, no `/dev/net/tun`, no `CAP_NET_ADMIN`) |
| **Transport protocols** | Full TCP/UDP over local SOCKS5 proxy (`127.0.0.1:1080`) | **HTTP only** today (raw TCP, UDP, SOCKS5 are "planned") |
| **`.NET 11` integration** | Native `SocketsHttpHandler.Proxy = new WebProxy("socks5://127.0.0.1:1080")` — supports HTTP/2, WebSockets, streaming uploads | Local HTTP loopback port forward (`--forward 'http://127.0.0.1:PORT=https://...'`) |
| **Unattended restart / `memory_not_restored` wake with `usage_limit=1` setup key** | **Works.** Persisted state at `/home/node/.noe/netbird/config.json` reconnects automatically without re-supplying a setup key. | **Broken for single-use keys.** Official `nblink` docs state: *"A kept identity is not yet a kept login. Without a setup key every start runs the browser flow, even when the peer's session is still valid. Give a restart that has to be unattended a setup key."* |
| **Mesh DNS resolution** | Limited/none in netstack mode — dial anchor by direct overlay IP (`NOE_ANCHOR_MESH_IP`) with explicit TLS SNI / peer key pinning. | Resolves mesh DNS inside tunnel. |
| **Inbound into sandbox** | Outbound-initiated only (no inbound listener exposed on host netstack). | Outbound-only (refuses inbound). |

**Locked F03 Decision:**
- **`vm` / `performance` sandboxes:** Kernel WireGuard (`netbird` standard TUN mode).
- **`default` (gVisor) sandboxes:** **`netbird` daemon with `NB_USE_NETSTACK_MODE=true`**, `NB_SOCKS5_LISTENER_ADDRESS=127.0.0.1`, `NB_SOCKS5_LISTENER_PORT=1080`, state persisted under `/home/node/.noe/netbird/`. The sandbox initiates the **one logical peer connection** outbound to the anchor's mesh IP through `SocketsHttpHandler.Proxy`.
- **Alternate transport (`H13`):** Anchor-initiated over `Agent37GuestClient` (`https://{id}-18420.agent37.app`, `X-Agent37-Key` + `X-Noe-Token`). Switching transports bumps `connectionGeneration` and immediately invalidates the predecessor transport.
- **One identity invariant:** Exactly **one** NetBird peer identity per sandbox (never run both `netbird` and `nblink`).

### 5.4 Setup Keys & Bounded Enrollment (`POST /api/setup-keys`, `PUT /api/setup-keys/{keyId}`)

- **Create (`POST /api/setup-keys`):**
  - Request (`CreateSetupKeyRequest`):
    - `name`: `"noe-sbx-{sandboxId}-gen{gen}"`
    - `type`: `"one-off"`
    - `usage_limit`: `1`
    - **`ephemeral`: `false`** *(mandatory — `ephemeral: true` auto-deletes peers after ~10 minutes offline, which would destroy sleeping sandboxes' identities!)*
    - **`expires_in`: `86400`** *(OpenAPI minimum is `86400` s = 24 h; maximum `31536000` s)*
    - `auto_groups`: `["<sandbox-trust-group-id>"]`
    - `allow_extra_dns_labels`: `false`
  - Response: `200 OK` `SetupKeyClear` containing plaintext `key` (returned **only once**).
- **Enforcing Noe's ≤ 1 h enrollment window:** Because NetBird's minimum server-side TTL is 24 h, the authority schedules a `queue_items` deadline at `now + 1 h` (and also triggers immediately upon sandbox reaching `authenticated`) to call **`PUT /api/setup-keys/{keyId}`** with `{"revoked": true, "auto_groups": [...]}`. Response: `200 OK` `SetupKey` with masked `key` and `state: "revoked"`.

### 5.5 Peer Inspection & Deletion (`GET /api/peers`, `DELETE /api/peers/{peerId}`)

- **Lookup (`GET /api/peers`):** Supports query filters `?name=`, `?ip=`, `?mac=`. Returns `200 OK` JSON array of `PeerBatch` objects (`id`, `name`, `ip`, `ipv6`, `connected`, `last_seen`, `ephemeral`, `groups`, `dns_label`, `accessible_peers_count`). Used by `ResolvePeerByAddressAsync` and deletion reconciliation.
- **Deletion (`DELETE /api/peers/{peerId}`):**
  - OpenAPI success response: **`200 OK` with empty body** (`content: {}`).
  - Retry after prior deletion: `404 Not Found` (`{"message": "..."}`) — treated as idempotent success.
  - Executed as an independent, retried ledger effect after `DELETE /v1/instances/{id}` succeeds (`S04b`).

---

## 6. Four-Stage Guest Readiness Without Deadlock (`H13`, `S02`)

```text
1. POST /v1/instances (with one-use NOE_BOOTSTRAP_TOKEN in env)
   └──► Guest starts noe --role sandbox on :18420 immediately (does NOT wait for secrets or mesh)
2. Stage 1: processAlive
   └──► GET https://{id}-18420.agent37.app/_noe/livez (X-Agent37-Key) → 200 OK
3. Stage 2: authenticated
   └──► Coordinator calls POST https://{id}-18420.agent37.app/_noe/bootstrap
        (redeems NOE_BOOTSTRAP_TOKEN, exchanges peer key pair, delivers NetBird setup key & anchor mesh IP, rotates to X-Noe-Token)
   └──► Coordinator invalidates NOE_BOOTSTRAP_TOKEN server-side AND sends:
        PATCH /v1/instances/{id} { "env": { "NOE_BOOTSTRAP_TOKEN": null } }
   └──► Guest runs `netbird up` (netstack mode on default, kernel TUN on vm) persisting identity to /home/node/.noe/netbird/
   └──► Coordinator revokes setup key via PUT /api/setup-keys/{keyId} { revoked: true }
   └──► readyz.stage == "authenticated"
4. Stage 3: stateSynchronized
   └──► Guest opens outbound peer connection over SOCKS5 (127.0.0.1:1080) to anchor mesh IP (generation = 1)
   └──► Coordinator pushes scoped short-lived execution grants, MCP/skills manifests, and oplog delta
   └──► readyz.stage == "synchronized"
5. Stage 4: executionReady
   └──► Worktrees verified, harness probes passed → readyz.stage == "ready" → placement admitted
```

On a **`memory_not_restored`** wake, `/home/node/.noe/netbird/` already holds the persisted peer identity, so the guest restarts `netbird` in netstack mode without a new setup key, reaches `processAlive`, re-authenticates with its pinned peer key pair, re-syncs current grant generations (`stateSynchronized`), and returns to `executionReady`.

---

## 7. Recorded HTTP Fixtures Inventory (`tests/Noe.SandboxSmokeTests/Fixtures/`)

All 34 fixtures are deterministic JSON files (no live secrets; `live_captured: false`, `recorded_from: "spec-verified-2026-12-18"` / `"openapi-verified-2026-12-18"`). Webhook signatures in `agent37_webhook_instance_status_updated.json` are cryptographically valid Standard Webhooks HMAC-SHA256 signatures verifiable against the embedded deterministic `test_signing_secret`.

### Agent 37 Fixtures (23 files — consumed by `S01`, `S02`, `S04a`, `S04b`, `S05`, `S08`)

| Fixture File | Endpoint / Plane | Contract Covered |
|---|---|---|
| `agent37_create_201.json` | `POST /v1/instances` | First create with valid `Idempotency-Key` (no colons), explicit 40 GB disk, `auto_sleep: true`, `idle_timeout_seconds: 3600`, `auto_wake: false`, `auto_delete_seconds: null`, write-only `env` omitted |
| `agent37_create_replayed_200_running.json` | `POST /v1/instances` | Replayed `Idempotency-Key` within 24 h returning `200` (`running`) |
| `agent37_create_replayed_200_provisioning.json` | `POST /v1/instances` | Replayed `Idempotency-Key` while original create is in flight returning `200` (`provisioning`) |
| `agent37_create_409_idempotency_key_reused.json` | `POST /v1/instances` | Same `Idempotency-Key` with different body → `409 idempotency_key_reused` |
| `agent37_error_402_insufficient_balance.json` | `POST /v1/instances` | Wallet < 1 day running rate → `402 insufficient_balance` |
| `agent37_error_409_instance_limit_reached.json` | `POST /v1/instances` | Workspace awake RAM tier exceeded → `409 instance_limit_reached` |
| `agent37_error_409_try_again.json` | `POST /v1/instances/{id}/start` | Sleep checkpoint still writing → `409 try_again` |
| `agent37_error_503_no_capacity.json` | `POST /v1/instances` | No host capacity in requested region → `503 no_capacity` |
| `agent37_guest_409_auto_wake_disabled.json` | `GET {id}-18420.agent37.app/_noe/livez` | Guest transport flat-string error `409 {"error": "auto_wake_disabled"}` |
| `agent37_sleep_200.json` | `POST /v1/instances/{id}/sleep` | Compact `{ id, status: "sleeping" }` ack |
| `agent37_sleep_502_memory_not_saved.json` | `POST /v1/instances/{id}/sleep` | `502 memory_not_saved` (instance left sleeping without checkpoint) |
| `agent37_start_200.json` | `POST /v1/instances/{id}/start` | Explicit wake `200 { id, status: "running" }` |
| `agent37_start_202_moving.json` | `POST /v1/instances/{id}/start` | Host move / cold-storage pull `202 { id, status: "starting" }` |
| `agent37_get_memory_not_restored.json` | `GET /v1/instances/{id}` | Fresh-boot wake `status_reason.code = "memory_not_restored"` (`operation: "wake"`) |
| `agent37_patch_unset_bootstrap_env_200.json` | `PATCH /v1/instances/{id}` | Unsetting `NOE_BOOTSTRAP_TOKEN: null` post-redemption |
| `agent37_delete_200.json` | `DELETE /v1/instances/{id}` | `200 { id, deleted: true }` + repeat `404 not_found` |
| `agent37_snapshot_201_filesystem.json` | `POST /v1/instances/{id}/snapshot` | `201` `filesystem` snapshot (`saving`) + `GET /v1/templates/{name}` (`ready` with `snapshot_id`, `size_bytes`) |
| `agent37_template_builds_flow.json` | `/v1/template-builds*` | Create (`201` + `upload_url`), start (`200`), logs/poll (`succeeded`), plus `409 build_conflict` & `200 failed` variants |
| `agent37_exec_200.json` | `POST sandbox.agent37.app/v1/instances/{id}/exec` | Fixed recovery command with `X-Agent37-Key` & `name` idempotency |
| `agent37_logs_200.json` | `GET sandbox.agent37.app/v1/instances/{id}/logs` | Non-waking logs + `health` (`oom_suspected`, `resource_verdict`) |
| `agent37_metrics_200.json` | `GET /v1/instances/{id}/metrics` | CPU/memory/disk series + limits |
| `agent37_usage_200.json` | `/v1/usage`, `/v1/instances/{id}/usage`, `/v1/billing` | Workspace usage (incl. snapshot row), instance managed usage, wallet tier/balance |
| `agent37_webhook_instance_status_updated.json` | `POST /v1/webhooks` & `POST /hooks/agent37` | Registration + 2 real-HMAC-signed Standard Webhooks deliveries (`starting→running`, `waking→running` with `memory_not_restored`) |

### NetBird Fixtures (11 files — consumed by `N07`, `S04b`)

| Fixture File | Endpoint | Contract Covered |
|---|---|---|
| `netbird_setup_keys_create_200.json` | `POST /api/setup-keys` | Single-use non-ephemeral key (`usage_limit: 1`, `ephemeral: false`, `expires_in: 86400`), plaintext `key` returned once |
| `netbird_setup_keys_revoke_200.json` | `PUT /api/setup-keys/{keyId}` | Active revocation (`revoked: true`, `state: "revoked"`, masked `key`) |
| `netbird_peers_list_200.json` | `GET /api/peers?name=...` | `PeerBatch[]` lookup by name/IP |
| `netbird_peers_delete_200.json` | `DELETE /api/peers/{peerId}` | `200` empty body deletion |
| `netbird_peers_delete_404.json` | `DELETE /api/peers/{peerId}` | `404` treated as idempotent cleanup success |
| `netbird_reverse_proxy_clusters_cloud_shared_200.json` | `GET /api/reverse-proxies/clusters` | Shared Cloud cluster (`type: "shared"`, `private: false`) failing `Private` check |
| `netbird_reverse_proxy_clusters_byop_private_200.json` | `GET /api/reverse-proxies/clusters` | BYOP account cluster (`type: "account"`, `private: true`) passing `Private` check |
| `netbird_reverse_proxy_domains_200.json` | `GET /api/reverse-proxies/domains` | Free domain (`supports_private: false`) vs validated custom BYOP domain (`supports_private: true`) |
| `netbird_reverse_proxy_service_private_ui_200.json` | `POST /api/reverse-proxies/services` | Private NetBird-Only UI service (`private: true`, `access_groups`, no operator auth) |
| `netbird_reverse_proxy_service_public_hooks_200.json` | `POST /api/reverse-proxies/services` | Separate public webhook hostname (`private: false`, `/hooks/`, `access_action: "bypass"`) |
| `netbird_error_409_conflict.json` | `POST /api/reverse-proxies/services` | `409 Conflict` `ErrorResponse` (`{"message": "..."}`) |

---

## 8. Deferred Opt-In Live Verification Checklist (`T12`)

Once `AGENT37_API_KEY`, `NETBIRD_API_TOKEN`, and a NetBird management endpoint are configured in an opt-in `T12` run:
1. Run `POST /v1/instances` twice with `Idempotency-Key: sbx-create-{uuid}` and capture live `201` + replayed `200` bodies to diff against `agent37_create_*.json`.
2. Verify `GET https://{id}-18420.agent37.app/_noe/livez` returns flat `409 {"error": "auto_wake_disabled"}` while sleeping and confirm `GET /v1/instances/{id}` remains `sleeping`.
3. Verify `netbird` daemon with `NB_USE_NETSTACK_MODE=true` + SOCKS5 `127.0.0.1:1080` completes WireGuard/ICE handshake inside an Agent 37 `default` (gVisor) sandbox and reconnects cleanly after `POST /restart` (simulating `memory_not_restored`) without a second setup key.
4. Test per-project UID switching (`useradd` + `setpriv --reuid --regid` / `sudo -u`) inside `default` (gVisor) to determine whether D8's trust-group co-location relaxation can be enabled.
5. Measure live `sleep`, warm `start`, cold-storage `start` (`202` relocation), and `filesystem` snapshot durations and update `S03`/`S04a` wake-ETA defaults.
