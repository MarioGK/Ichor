# Ichor Refactor: Drop Blood, Build on T3 Code + TerraScale + Bun/TS/React

## 1. Decision & Confirmed Stack

We are **dropping the Blood codebase** (preserved on branch `blood` for reference) and rebuilding Ichor as a lean, realtime orchestration layer powered by **T3 Code** as the execution engine.

### Confirmed Stack
- **Runtime & UI:** **Bun + TypeScript + React 19** — single process, zero build step (`Bun.serve` with native HTML/TSX bundling and HMR).
- **Database, Auth, Files & Realtime:** **TerraScale** via **`@terrascale/sdk`** (`0.3.0`, vendored from `TerraScale/terrascale/sdk/ts`):
  - Shared `defineCollection` schemas in `src/schema.ts` (`snake_case` fields, typed via `InferStoredDocument`).
  - Server uses a single shared client (`createClient({ url, apiKey })`, `TS_KEY` server-only) with live subscriptions (`createLiveCache` / `watch` / `subscribe`) driving orchestration reactively.
  - Browser uses `<TerraScaleProvider>` + `@terrascale/sdk/react` (`useLiveQuery`, `useLiveDoc`, `useWatch`, `useLiveSearch`) for end-to-end **realtime** UI updates backed by TerraScale user/OAuth tokens (`client.db(projectId, 'main')`) and TerraScale Files for media attachments.
- **Elastic Overflow:** **Agent 37 HTTP API directly in TypeScript** (`src/agent37.ts`):
  - Control API: `https://api.agent37.com/v1/*` (`Authorization: Bearer <key>`, `Idempotency-Key` on create).
  - Sandbox Exec API: `https://sandbox.agent37.app/v1/instances/:id/exec` (`X-Agent37-Key: <key>`).
- **Execution Engine:** **T3 Code** running on owned servers (`gamma`, `delta`, etc.) and rented Agent 37 sandboxes.
- **Deploy Target:** **`beta` server** (Caddy on `alpha` routes `ichor.mariogk.com` to `beta`).

### Hard Rules
1. **Project code and models never run inside the Ichor control-plane server itself.**
2. **Phase gate:** Every phase below ends with verification and **must ask the user before committing and deploying to `beta`**. Do not auto-commit or jump ahead to the next phase without approval.

---

## 2. Architecture: Four Core Pillars

```text
Browser / Phone (React 19 + @terrascale/sdk/react realtime)
      │ (HTTPS via Caddy on alpha -> beta)
      ▼
┌───────────────────────────────────────────────────┐
│  1. Ichor Server (Bun + TS on beta)               │
│  Workspaces · Gods · Board · Quests               │
│  Lasting Leaders · Tavern · Rooms · Routines      │
│  Backed by TerraScale (@terrascale/sdk realtime)  │
└────────────────────────┬──────────────────────────┘
                         │
            ┌────────────┴────────────┐
            ▼                         ▼
┌─────────────────────┐   ┌─────────────────────────┐
│ 2. Load Balancer    │   │ 3. Agent 37 Direct API  │
│  & Server Pool      │◄─►│  api.agent37.com/v1     │
│  CPU/RAM/Turn Score │   │  sandbox.agent37.app    │
│  Anti-affinity      │   │  Wake/Create/Sleep/Del  │
└──────────┬──────────┘   └────────────┬────────────┘
           │                           │
           ▼                           ▼
┌───────────────────────────────────────────────────┐
│ 4. T3 Code Engine (Own Servers + A37 Sandboxes)   │
│  gamma · delta · ... · agent37-*                  │
│  t3 project / thread / worktree / send / settle   │
└───────────────────────────────────────────────────┘
```

### Pillar 1: Ichor Server (Control Plane on `beta`)
- **Workspaces & Gods:** Exactly one God per workspace (one endless chat, short fixed prompt ≤1,200 chars). God never edits code—only triages, posts/updates quests, and delivers results.
- **God's Board (zero lost messages):** Every owner message is saved as an open note in TerraScale immediately (even if God is busy, offline, or out of quota). A God turn cannot end with an unhandled note. Supports follow-up steering into active quests.
- **Quests & Quest Board:** Full lifecycle (`posted` → `planning` / `asking` → `working` → `judging` → `pushing` / `push?` → `delivered` | `stopped` | `stuck`). Only verified passing work on `main` becomes `delivered`.
- **Lasting Leaders & Party:**
  - Leaders claim open quests from the Quest Board (or are assigned by God), hold persistent memory, skills, procedural dark/crimson avatars, and **levels** earned from delivered quests, verified skills, and useful memory.
  - Leaders cut quests into tasks with dependencies and "done means", summon a **Party** (scout, builders, tester, and always an independent **Judge**), coordinate them, and deliver to God with proof.
- **Tavern:** Workspace message board for Leaders to coordinate, hand off parts, and receive automatic file-overlap alerts from Ichor. Hard token/round limit.
- **Multiplayer Rooms & God-to-God:** Multi-user rooms (via TerraScale Auth + realtime) with invites, presence, `@mentions`, and cross-workspace Gods. Gods can also message/commission each other with loop guards.
- **Model Governance & Media:** Per-tier allowed models/effort (`god`, `leader`, `party`, `judge`, `helper`), free-text routing rules, `Ask me` vs `Automatic` fallback, and clipboard/voice/video uploads stored in TerraScale Files and passed into quests.
- **Self-Care Routines:** Nightly `Tidy up` (dedupe/prune memory) and `Improve` (propose & test skill/instruction/model updates with one-click undo).

### Pillar 2: Load Balancer & Server Pool
- **Single pool:** Owned servers (`gamma`, `delta`, etc.) and rented Agent 37 sandboxes share one pool; no project is tied to a server.
- **Live telemetry:** Continuous CPU load vs cores, free RAM, disk free, active T3 turns, warming window penalty, and T3 daemon reachability—stored in TerraScale so the UI updates live.
- **Placement:** Per-project rules (`any`, `only`, `but`), task-level placement on the server with the most free headroom, and anti-affinity so parallel tasks of one quest spread across different servers.
- **Code travels, places do not:** Sync repos via Git branches/refs (`ichor/q<n>`, task branches, `refs/ichor/parked/<thread>`) so any server can pick up or resume a task.
- **Workspace isolation:** Per-workspace boundaries for secrets, accounts (CLIProxy / per-turn tokens), and execution folders/boxes.

### Pillar 3: Agent 37 Integration (Direct HTTP API)
- **Control API (`https://api.agent37.com/v1/*`, `Authorization: Bearer <key>`):**
  - `GET /instances`, `GET /instances/:id`, `POST /instances` (with `Idempotency-Key`), `POST /instances/:id/start`, `POST /instances/:id/sleep`, `DELETE /instances/:id`, `GET /billing`.
- **Exec API (`https://sandbox.agent37.app/v1/instances/:id/exec`, `X-Agent37-Key: <key>`):**
  - Bootstrap Tailscale + T3 Code + CLIProxy + GitHub token, run 8-minute keep-alive pings (`true`) so active turns never auto-sleep, and park/push uncommitted work before sleep.
- **Autoscaling rules:** Owned servers come first; burst to Agent 37 only when waiting tasks exceed the fullness threshold. Wake sleeping sandboxes before creating new ones. Enforce daily/monthly USD caps, balance check, max concurrent sandboxes, and an emergency "Stop & Sleep All" switch.

### Pillar 4: T3 Code Engine Adapter
- **Transport:** SSH ControlMaster and/or T3 Code API over Tailscale.
- **Lifecycle:** Ensure repo clone/fetch + `t3 project add`, create worktrees/branches per task/judge, `t3 thread start` / `send` / `show` / `settle`.
- **T3 Code thread naming & grouping:**
  - God: `[GOD] <Workspace>`
  - Leader: `[Q<n>][LEADER] <Title>` (or `<LeaderName> · Q<n>`)
  - Party: `[Q<n>][T<k>][<ROLE>] <Task>`
  - Judge: `[Q<n>][JUDGE R<round>] <Title>`
  - Auto-settle Party and Judge threads once a quest delivers or stops so T3 Code stays clean.

---

## 3. `babysit-ichor` Skill (Self-Editing & Babysitting)

We will build a dedicated skill **`babysit-ichor`** (installed for coding agents) so that when you ask an agent thread to change Ichor itself, **Ichor does the work to edit itself** and the asking thread stays on watch until it is live and verified on `beta`.

### How `babysit-ichor` Works
1. **Submit to Ichor:** Instead of editing Ichor files directly in the asking thread, the agent sends the requested change as a wish/message to **Ichor's own God** (the `Ichor` workspace on `beta`).
2. **Watch & Babysit Loop:** The asking thread monitors the resulting Quest in realtime (via TerraScale / Ichor API) through `planning` → `asking` → `working` → `judging` → `pushing` → `delivered`:
   - If Ichor's God asks a clarifying question or waits on a plan (`asking`), the babysitter answers from the user's original intent—or escalates to the user if a product decision is needed.
   - If a task or Judge round fails or gets `stuck`, the babysitter inspects the failure/logs, sends corrective guidance or retries, and keeps it moving.
   - If the quest waits on `push?` (or after `pushing`), ensures it lands cleanly on `main`.
3. **Verify Live on `beta`:** After the commit lands on `main`, the babysitter watches `beta` roll out the new version (`/health` version matches commit SHA), verifies the deployed app responds cleanly, and confirms the requested behavior actually works on `beta` (and rolls back / fixes if broken).
4. **Done Criteria:** The thread does **not** conclude until:
   - The Quest is `delivered` on `main`,
   - `beta` is running the new commit cleanly, and
   - The requested change is verified working end-to-end.

---

## 4. Phased Delivery Plan (Commit & Deploy Gate on Every Phase)

> **Rule for every phase:** Build only the current phase → run checks (`tsc --noEmit` + smoke/live verification) → report what changed and how it was verified → **ask the user for approval before committing, pushing, and deploying to `beta`**.

### Phase 1 — TerraScale Realtime Foundation & `beta` Deployment
- Vendor `@terrascale/sdk` (`0.3.0`) into `vendor/` and add to `package.json`.
- Define all TerraScale collections in `src/schema.ts`.
- Replace SQLite (`src/store.ts`) with TerraScale (`createClient` + `createLiveCache` realtime sync on the server).
- Wire React frontend with `<TerraScaleProvider>` + `@terrascale/sdk/react` (`useLiveQuery` / `useLiveDoc` / `useWatch`) and TerraScale Auth (with clean server-realtime support).
- Build `beta` deployment scripts (fast atomic release follower + systemd/container service + `/health` check + auto-rollback, routed from `alpha` Caddy).
- **Gate:** Verify typecheck, realtime sync, and smoke test → **ask to commit & deploy to `beta`**.

### Phase 2 — Load Balancer & T3 Code Engine Adapter
- Upgrade `src/servers.ts` with full pool telemetry (CPU, RAM, disk, active turns, warming penalty, T3 daemon health) persisted live to TerraScale.
- Implement task-level placement scoring, per-project rules (`any` / `only` / `but`), and quest task anti-affinity across servers.
- Harden `src/t3.ts` (project sync, worktrees, structured thread naming/grouping, retries, follow-up `send`, auto-`settle`, clean link tracking).
- **Gate:** Verify placement & live T3 Code thread lifecycle on `gamma`/`delta` → **ask to commit & deploy to `beta`**.

### Phase 3 — Agent 37 Direct HTTP API & Elastic Pool
- Build `src/agent37.ts` calling `https://api.agent37.com/v1/*` and `https://sandbox.agent37.app/v1/instances/:id/exec` directly.
- Implement elastic scaler: burst when owned servers are full, wake sleeping sandboxes first, create new ones with `Idempotency-Key`, bootstrap Tailscale + T3 Code + CLIProxy + GitHub token.
- Add 8-minute keep-alive pings, idle worktree parking (`refs/ichor/parked/<thread>`), sleep/delete lifecycle, daily/monthly USD spend caps, `/v1/billing` checks, and "Stop & Sleep All".
- Add live Agent 37 status & settings UI in the server pool panel.
- **Gate:** Verify sandbox create/exec/sleep/delete & budget guardrails → **ask to commit & deploy to `beta`**.

### Phase 4 — `babysit-ichor` Skill & Self-Hosting Bootstrap
- Create the `babysit-ichor` skill (with clear CLI/API hooks into Ichor on `beta` and TerraScale realtime watch).
- Register the `Ichor` repository as a workspace inside Ichor on `beta` (with safe rollback on `beta`).
- Verify end-to-end: ask a thread using `babysit-ichor` to make a small real change to Ichor → Ichor's God/Leader/Party/Judge builds, tests, pushes, deploys to `beta`, and the babysitter confirms it live.
- **Gate:** Verify self-edit roundtrip on `beta` → **ask to commit & deploy to `beta`**.

### Phase 5 — God's Board, Follow-up Steering & Quest Loop
- Implement God's persistent **Board** in TerraScale (every message captured immediately; God turn cannot finish with unhandled notes).
- Enforce short fixed God prompt (≤1,200 chars), multi-wish splitting, and follow-up steering into active quests ("also make it blue", pause, stop).
- Upgrade Judge loop (per-task + full-quest verification on newest `main`, evidence list, retry routing back to Party before escalating to God).
- **Gate:** Verify zero-lost-message Board + steering + Judge loop → **ask to commit & deploy to `beta`**.

### Phase 6 — Lasting Leaders, Quest Board, Tavern & Growth
- Add persistent **Leaders** in TerraScale (identity, procedural dark/crimson avatars, memory, skills, XP/levels, field titles).
- Add **Quest Board** claiming (free Leaders claim matching open quests; God assigns fallback within seconds).
- Add **Tavern** (workspace leader coordination board, token/round cap, automatic file-overlap notices).
- Add `Tidy up` and `Improve` self-care routines (with one-click undo).
- **Gate:** Verify Leader claiming, leveling, Tavern coordination, and routines → **ask to commit & deploy to `beta`**.

### Phase 7 — Multiplayer Rooms, Media, Model Governance & UI Polish
- Add multiplayer **Rooms** (TerraScale Auth invites, live presence/typing, `@mentions`, cross-workspace Gods, owner-only push/go rights).
- Add God-to-God messaging across workspaces (with loop guard).
- Add rich media attachments (Ctrl+V/drop images, voice transcription, video) stored via TerraScale Files and passed to Leaders/Party.
- Add per-tier model allowlists, free-text model routing, `Ask me` vs `Automatic` fallback, and crimson/silver "winged bloom" UI + delivery bloom effects/sound.
- **Gate:** Final end-to-end verification → **ask to commit & deploy to `beta`**.
