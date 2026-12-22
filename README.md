<p align="left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icon.svg" />
    <source media="(prefers-color-scheme: light)" srcset="src/Noe.Web/wwwroot/icons/icon-maskable.svg" />
    <img src="assets/icon.svg" width="56" height="56" alt="Noe" />
  </picture>
</p>

# Noe

**Noe** is a self-hosted, symmetric-mesh, **full web-native** AI software-engineering platform built on **Blazor SSR + Interactive Server (SignalR)**. Each **multi-repo project** is owned by **one persistent, persona-free Project Bot** driven by a **Live Mission Checklist** (zero Kanban)—accessible from any desktop or mobile browser and installable as an **online-only PWA** (zero native desktop shell). Under the Project Bot, scoped workers and functional specialists (**PM, Coding, QA, Review**) execute across a shared, autoscaled **Agent 37** sandbox pool or your own homelab and servers, while gating destructive actions behind **Needs You**.

> **Status:** Active web-native platform (`Noe.slnx`, .NET 11 SDK `11.0.100`).

---

## Using Noe

Switch or create workspaces from the menu at the top of the sidebar (or `g 1`–`g 9` and `g c`). Open **Settings → Models** at the bottom of the sidebar. An owner can connect a provider and select defaults for the current workspace. A new workspace starts without a provider. See the [homelab guide](docs/quickstart-homelab.md) for CLI account setup.

The native runtime streams model replies and can list, search, read and edit project files. Plan mode is read-only. Running builds and tests from inside an agent requires a future sandbox execution service. See the [T3 Code feature inventory](docs/t3-feature-parity.md) for supported features and remaining gaps.

**Reconnect and restore.** The live host keeps personal drafts, the selected pane and up to 60 recent completed messages in `ui-state.db`, scoped to the workspace, user and project. It coalesces edits over 750 ms. A sudden disconnect can lose the last edits. It skips sensitive draft content and never reopens a terminal automatically. Sidebar preferences live in `thread-prefs.db`. The transcript cache is replaced by the authoritative conversation after reconnecting.

## Five Foundations

1. **One authority, explicit consistency.** Every replicated record has a defined consistency class (`L`, `R-LWW`, `R-SET`, `R-CAS`, `R-APPEND`, `AUTH`, `DET-ID`). Irreversible operations are serialized by one authority: the anchor in **Mode A** (default), or a 3-voter Raft quorum in **Mode B**. Sandboxes never vote.
2. **SQLite is the queue, the stream, and the ledger.** `noe.db` (`WAL`, `synchronous=FULL`, group-committed) holds authoritative state, durable queues (`Noe.Queues`), and the execution ledger (`Noe.Ledger`). `noe-stream.db` (`WAL`, `synchronous=NORMAL`) holds the hot UI ring. A post-commit `CommitNotifier` delivers changes in under 1 ms in-process with zero polling.
3. **Trusted policy & multi-team isolation.** Each **Team (= Workspace)** owns its own AES-256-GCM Vault-encrypted provider subscriptions, isolated CLI directories, and enabled model catalog via `TeamSubscriptionService` and `NoeAgentEngine`. Agents and automation act autonomously only within capabilities granted by policy evaluated from the **trusted base revision** and admin settings—never from an untrusted PR head.
4. **Multiplayer by construction.** Teammates on the same NetBird mesh share workspaces and Project Bots in real time as `owner`, `collaborator`, or `viewer`. Every command, event, effect, and audit row carries `actorUserId`, `runAsPolicy`, and `authorityTerm`.
5. **Full web-native Blazor SSR + SignalR OLED UI.** Pages render with **Blazor SSR + Interactive Server** (`/_blazor`) backed by the authenticated SignalR hub (`/hubs/noe`) and `NoeRealtimeBroker`, self-hosted **Monaco Editor 0.58.0** for C# & Markdown editing/diff/syntax highlighting, and a dark inbox with a workspace switcher, project rail and Settings. Installable as an online-only PWA (`manifest.webmanifest`, network-only `sw.js`, auto-refresh via `/_noe/version`) with no native desktop shell, no WASM runtime, and no Node build step.

## Architecture at a Glance

| Area | Design |
|---|---|
| **UI & surfaces** | Full web-native **Blazor SSR + Interactive Server (SignalR)** (`/_blazor` + `/hubs/noe` + `NoeRealtimeBroker`), self-hosted **Monaco Editor 0.58.0** (C# & Markdown editing, diff, syntax highlighting), lightweight Web Components (`<noe-composer>`, `<noe-terminal>`, `<noe-diff>`, `<noe-stream-scroll>`), and installable **online-only PWA** (`manifest.webmanifest`, network-only `sw.js`, auto-refresh via `/_noe/version`, VAPID Web Push). |
| **Theme** | Dark only. Inbox, projects and attention items live on the left. Workspace configuration, reviews, fleet and diagnostics live in Settings. |
| **Workspace isolation** | Each workspace has its own vault-backed provider subscriptions, CLI accounts, model catalog and defaults. |
| **Projects & Live Mission Checklist** | **Multi-repo projects** coordinated by **1 Project Bot** + **Live Mission Checklist** (zero Kanban): brain-dump triage into ordered steps (`MissionId`, `StepOrder`, `LiveStatusLine`), auto-spawned scoped workers, **`Needs You`** gate for destructive/external actions, and compaction-proof pinned memory (`ProjectBotDigest`). |
| **Bot Soul, Routines & Skills** | **Auto-Capturing Bot Soul** (detects `when`/`always`/PT-BR standing rules from chat with undo/pin controls) + **Auto-Learning Routines & `SKILL.md` Skills** that distill conventions and worker lessons into reusable skill bundles. |
| **3-Tier Voice** | Automatic voice cascade (`/api/voice/*`): **1. Model audio where supported** → **2. Browser STT** → **3. HomeLab `stt-proxy`** (OpenAI-compatible Whisper fallback). |
| **Native agents** | `Noe.Host/Agents` runs chat, worker turns and compaction. The vendored CodeAlta bridge remains for compatibility tests that explicitly inject a legacy provider. |
| **Storage & queues** | Two-tier SQLite (`Microsoft.EntityFrameworkCore.Sqlite` + raw `Microsoft.Data.Sqlite` `UPDATE … RETURNING *` hot paths), single-writer group commit, `DeadlineScheduler` (no polling), and transactional `ui_outbox` → `noe-stream.db`. |
| **Authority** | Symmetric `noe` binary (`anchor`, `desktop`, `worker`, `sandbox`, `builder`). **Mode A** (anchor-authoritative, default) or **Mode B** (3-voter `DotNext.Net.Cluster` Raft quorum). |
| **Mesh & VPN** | **NetBird** behind `IMeshProvider` with three deployments: Cloud + BYOP, self-hosted embedded proxy, or direct private HTTPS. Separate private UI and public webhook Kestrel listeners. Tailscale remains pluggable. |
| **Sandboxes** | **Agent 37** behind `ISandboxProvider` plus `StaticHostProvider` (BYO hosts). `$0.08/GB-mo` disk and stored snapshots; `default` (4 vCPU / 16 GB) costs `$14.40/mo` compute-only (`$17.60/mo` awake with requested 40 GB disk, `$3.20/mo` asleep). `auto_wake: false`, `auto_delete_seconds: null`, reactive sleep (~12 min), verified-evacuation delete (~10 days). |
| **Harnesses** | **6 harnesses, 7 parity contracts**: Direct API, OpenCode v1, OpenCode v2, Codex app-server, Claude Code `stream-json`, Antigravity ACP, and Pi RPC—each backed by recorded replay fixtures (T01–T06) and staged live validation. |
| **Reactive events & Auto-merge** | Webhook ingress (streaming HMAC, durable receipt before `202`), JSON-Pointer filters, deadline-bounded coalescing, `@noe/events` on Jint, clean-worktree evidence runner, immutable `evidence_records`, trusted C# `VerificationRound` reducer, and serialized merge executor. |

## Quick Start

```bash
# 1. Build the single symmetric binary (requires .NET 11 SDK 11.0.100)
dotnet build Noe.slnx -c Release

# 2. Initialize your homelab/VPS anchor node
noe init --role anchor --mesh-deployment cloud-byop

# 3. Start the node and verify mesh, TLS, SQLite, Agent 37, and GitHub protection
noe up
noe doctor

# 4. Join a workstation or BYO worker over NetBird
noe join "<enrollment-uri>"
```

See [docs/quickstart-homelab.md](docs/quickstart-homelab.md) for full `noe.toml`, NetBird deployment options, multi-team provider setup, 3-tier voice `stt-proxy` configuration, Agent 37 cost budgeting, and GitHub App onboarding.

## Documentation

| Guide | What it covers |
|---|---|
| [Homelab Quickstart](docs/quickstart-homelab.md) | Anchor bootstrap, NetBird deployment matrix, `noe.toml`, multi-team provider subscriptions, 3-tier voice, Agent 37 `$0.08/GB-mo` sizing, joining peers, Mode B quorum, online-only PWA & push, CLI cheat sheet. |
| [Architecture](docs/architecture.md) | Topology, Blazor SSR + SignalR (`/_blazor`, `/hubs/noe`, `NoeRealtimeBroker`), online-only PWA (`/_noe/version`), Multi-Team isolation (`CodeAltaTeamRuntimePool`), Multi-Repo Projects + Live Mission Checklist, Bot Soul / Routines / `SKILL.md`, Monaco 0.58.0, 3-Tier Voice, zero-drift `Noe.CodeAlta.Bridge`, Mode A/B authority, SQLite & queues, `VerificationRound`. |
| [Packaging & Release](docs/packaging.md) | Pre-release license, notice, Monaco 0.58.0 & CodeAlta closure checks, ReadyToRun host builds, anchor Docker image, and private sandbox templates. |
| [Specialists & Harnesses](docs/specialists.md) | Project Bot specialists (PM/Coding/QA/Review), worktree mutation leases, flash profiles, 6 harnesses / 7 parity contracts, compaction & 7-state migration, AIMD & quotas. |
| [Events Cookbook](docs/events-cookbook.md) | Streaming HMAC webhooks, coalescing, `@noe/events` Jint facade, `CallIdentity` replay rules, capability manifests, executable TypeScript handler recipes. |
| [Multiplayer](docs/multiplayer.md) | NetBird workspace roles, invites & step-up auth, viewer-independent shared realtime chat, `runAs` attribution, `aside` chat, atomic `Needs you` claims, Drive learning proposals, HMAC snapshot links. |

## Repository Layout

```text
Noe/
├── Noe.slnx · Directory.Build.props · Directory.Packages.props · global.json (SDK 11.0.100)
├── OWNERS.toml                  # exclusive file-ownership registry
├── LICENSE                      # MIT License
├── THIRD_PARTY_NOTICES.md       # generated dependency notice inventory
├── docker/ · deploy/            # anchor and operator-built private sandbox images/manifests
├── tools/upstream/              # placeholder (.gitkeep); CodeAlta dev tools stay in src/upstream/codealta/
├── src/
│   ├── upstream/codealta/       # zero-drift CodeAlta harvest (BSD-2-Clause; 28 runtime libs + 3 dev tools)
│   ├── Noe.CodeAlta.Bridge/     # thin upstream adapter (CodeAltaTeamRuntimePool, dispatcher, audio, compaction)
│   ├── Noe.Upstream.Extract/    # extracted Fleet move helpers + LiveTool utilities
│   ├── Noe.Primitives/ · Noe.Contracts/ · Noe.Abstractions/
│   ├── Noe.Data/ · Noe.Queues/ · Noe.Ledger/ · Noe.Authority/
│   ├── Noe.Policy/ · Noe.Identity/ · Noe.Mesh/ · Noe.Vpn/
│   ├── Noe.Secrets/ · Noe.Registry/ · Noe.Sandboxes/ · Noe.Git/
│   ├── Noe.Providers/ · Noe.Provider.{OpenCode,Antigravity,Pi}/
│   ├── Noe.Compaction/ · Noe.Execution/ · Noe.Agents/ · Noe.Events/ · Noe.GitHub/
│   ├── Noe.Web/                 # Blazor SSR + Interactive Server, SignalR /hubs/noe, Monaco 0.58.0, Voice, PWA
│   └── Noe.Host/                # composition root + noe CLI
└── tests/                       # Unit, Replay, Integration, Load, Benchmarks, Bridge, Web, Events, E2E, SandboxSmoke
```

## Explicit Non-Goals (v1)

- Native desktop wrappers or offline-first local sync shells (Noe is web-native and online-only PWA).
- Forge polling loops in `@noe/events` (event handlers are webhook-driven; scheduled checks live only as explicit Project Bot routines or persisted infrastructure deadlines inside `Noe.Queues`).
- Multi-tenant SaaS billing or untrusted-tenant isolation (designed for trusted teams sharing a mesh, with strict per-Team Vault & runtime isolation).
- Zero-knowledge E2EE server, Cedar-class policy engines, or hardware-key ceremonies on every read.
- External chat connectors (Slack, Discord) and non-GitHub forges/trackers (seams remain).
- Host-side Git/LLM MITM credential proxies or Native AOT for the host (JIT + `PublishReadyToRun=true`).
- Wire compatibility with unmodified T3 Code clients.

## Licensing & Attribution

Noe's original code is licensed under the **[MIT License](LICENSE)**. Third-party attributions and dependency licenses are tracked in **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**.

- **CodeAlta** and **codealta-factory** — BSD-2-Clause (vendored zero-drift runtime closure / ported patterns).
- **Monaco Editor 0.58.0** — MIT (self-hosted bundle under `src/Noe.Web/wwwroot/vendor/monaco/` with vendored `LICENSE`).
- **vmbridge** — MIT (ported Agent 37 operational patterns).
- **t3code** — MIT (**unofficial derivative notice:** Noe ports selected algorithms—such as compaction, handoff budgets, migration recovery, AIMD, and harness probing—from `t3code` under the MIT License; Noe is an unofficial derivative and is not endorsed by or affiliated with T3 Tools Inc., and all T3 trademarks, logos, branding, and assets are excluded per `t3code`'s `TRADEMARK.md`).
- **NetBird** — BSD-3-Clause unmodified client/CLI invoked over its API/CLI. AGPLv3 server directories are **never** vendored.
- **openbot-hub/openbot** — PolyForm Noncommercial. **Ideas only; zero source code copied.**
- **Vendor CLIs** (Claude Code, Codex CLI, OpenCode, Pi, Antigravity `agy`) — Not redistributed by Noe. Operators install them in operator-built private templates under each vendor's terms using official login flows.
