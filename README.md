# Noe

**Noe** is a self-hosted, symmetric-mesh AI software-engineering platform. Each repository is represented by **one persistent, persona-free Project Bot** accessible from a native desktop shell, a browser, or a mobile PWA. Under the Bot, functional specialists (**PM, Coding, QA, Review**) spawn, compact, migrate, and settle parallel swarms of cheap flash-model subagents (`DeepSeek-V4.1-Flash-1214`, `Meta Muse Ember 1.1`) across a shared, autoscaled **Agent 37** sandbox pool plus your own homelab, laptop, or servers.

> **Status:** Active v2 architecture implementation (`Noe.slnx`, .NET 11 SDK `11.0.100`).

---

## Five Foundations

1. **One authority, explicit consistency.** Every replicated record has a defined consistency class (`L`, `R-LWW`, `R-SET`, `R-CAS`, `R-APPEND`, `AUTH`, `DET-ID`). Irreversible operations are serialized by one authority: the anchor in **Mode A** (default), or a 3-voter Raft quorum in **Mode B**. Sandboxes never vote.
2. **SQLite is the queue, the stream, and the ledger.** `noe.db` (`WAL`, `synchronous=FULL`, group-committed) holds authoritative state, durable queues (`Noe.Queues`), and the execution ledger (`Noe.Ledger`). `noe-stream.db` (`WAL`, `synchronous=NORMAL`) holds the hot UI ring. A post-commit `CommitNotifier` delivers changes in under 1 ms in-process with zero polling.
3. **Trusted policy.** Agents and bot-authored automation act autonomously only within capabilities granted by a policy evaluated from the **trusted base revision** and admin settings—never from an untrusted PR head. A small protected-path set is enabled by default.
4. **Multiplayer by construction.** Teammates on the same NetBird mesh share workspaces and Project Bots in real time as `owner`, `collaborator`, or `viewer`. Every command, event, effect, and audit row carries `actorUserId`, `runAsPolicy`, and `authorityTerm`.
5. **Server-rendered OLED UI.** The UI is pure **Blazor Static SSR `.razor` components** rendered through a pooled `HtmlRenderer` and delivered over **Datastar 1.0.5 (MIT core) SSE** on a true-black **OLED** theme (`#000000`). No persistent per-viewer UI circuit, no WASM runtime, and no Node build step.

## Architecture at a Glance

| Area | Design |
|---|---|
| **UI & surfaces** | Pure Blazor Static SSR (`.razor`) + Datastar 1.0.5 SSE (`GET /sse/app`, one multiplexed stream per tab) + 4 `data-ignore-morph` Web Components (`<noe-composer>`, `<noe-terminal>`, `<noe-diff>`, `<noe-stream-scroll>`). Desktop shell (NeoAstra 1.15.1), browser, and mobile PWA (VAPID Web Push). |
| **Theme** | True-black OLED default (`#000000`, surfaces `#080808` / `#101010` / `#161616`, hairlines `#1f1f1f` / `#2a2a2a`, vibrant semantic & per-Bot accents) in pure CSS (`wwwroot/css/tokens.css`). Secondary light theme toggle. |
| **Storage & queues** | Two-tier SQLite (`Microsoft.EntityFrameworkCore.Sqlite` + raw `Microsoft.Data.Sqlite` `UPDATE … RETURNING *` hot paths), single-writer group commit, `DeadlineScheduler` (no polling), and transactional `ui_outbox` → `noe-stream.db`. |
| **Authority** | Symmetric `noe` binary (`anchor`, `desktop`, `worker`, `sandbox`, `builder`). **Mode A** (anchor-authoritative, default) or **Mode B** (3-voter `DotNext.Net.Cluster` Raft quorum). |
| **Mesh & VPN** | **NetBird** behind `IMeshProvider` with three deployments: Cloud + BYOP, self-hosted embedded proxy, or direct private HTTPS. Separate private UI and public webhook Kestrel listeners. Tailscale remains pluggable. |
| **Sandboxes** | **Agent 37** behind `ISandboxProvider` plus `StaticHostProvider` (BYO hosts). `$0.08/GB-mo` disk and stored snapshots; `default` (4 vCPU / 16 GB) costs `$14.40/mo` compute-only (`$17.60/mo` awake with requested 40 GB disk, `$3.20/mo` asleep). `auto_wake: false`, `auto_delete_seconds: null`, reactive sleep (~12 min), verified-evacuation delete (~10 days). |
| **Harnesses** | **6 harnesses, 7 parity contracts**: Direct API, OpenCode v1, OpenCode v2, Codex app-server, Claude Code `stream-json`, Antigravity ACP, and Pi RPC—each backed by recorded replay fixtures (T01–T06) and staged live validation. |
| **Reactive events** | Webhook ingress (streaming HMAC, durable receipt before `202`), JSON-Pointer filters, 3-way routing, deadline-bounded coalescing, and `@noe/events` on a dedicated Jint 4.18.2 runtime. **Zero recurring user-authored cron or schedules.** |
| **Auto-merge** | Clean-worktree evidence runner, immutable `evidence_records`, trusted C# `VerificationRound` reducer, and serialized merge executor (GitHub Merge Queue preferred; strict up-to-date fallback without App bypass). |

## Quick Start

```bash
# 1. Build the single symmetric binary (requires .NET 11 SDK 11.0.100)
dotnet build Noe.slnx -c Release

# 2. Initialize your homelab/VPS anchor node
noe init --role anchor --mesh-deployment cloud-byop

# 3. Start the node and verify mesh, TLS, SQLite, Agent 37, and GitHub protection
noe up
noe doctor

# 4. Join a laptop or BYO worker over NetBird
noe join "<enrollment-uri>"
```

See [docs/quickstart-homelab.md](docs/quickstart-homelab.md) for full `noe.toml`, NetBird deployment options, Agent 37 cost budgeting, and GitHub App onboarding.

## Documentation

| Guide | What it covers |
|---|---|
| [Homelab Quickstart](docs/quickstart-homelab.md) | Anchor bootstrap, NetBird deployment matrix, `noe.toml`, Agent 37 `$0.08/GB-mo` sizing, joining peers, Mode B quorum, PWA push, CLI cheat sheet. |
| [Architecture](docs/architecture.md) | Topology, solution layout, Mode A/B authority, two-tier SQLite & queue engine, execution ledger, trusted policy, mesh/VPN, sandboxes, `VerificationRound`, Blazor Static SSR + Datastar SSE, OLED theme. |
| [Specialists & Harnesses](docs/specialists.md) | One Project Bot per repo, Drive & `AGENTS.md`, PM/Coding/QA/Review specialists, worktree mutation leases, flash profiles, 6 harnesses / 7 parity contracts, compaction & 7-state migration, AIMD & quotas. |
| [Events Cookbook](docs/events-cookbook.md) | Zero-cron invariant, streaming HMAC webhooks, coalescing, `@noe/events` Jint facade, `CallIdentity` replay rules, capability manifests, executable TypeScript handler recipes. |
| [Multiplayer](docs/multiplayer.md) | NetBird workspace roles, invites & step-up auth, viewer-independent shared SSE chat, `runAs` attribution, `aside` chat, atomic `Needs you` claims, Drive learning proposals, HMAC snapshot links. |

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
│   ├── upstream/codealta/       # CodeAlta harvest (BSD-2-Clause; 37 projects currently, trimmed to 31: 28 runtime libs + 3 dev tools)
│   ├── Noe.Upstream.Extract/    # extracted Fleet move helpers + LiveTool utilities
│   ├── Noe.Primitives/ · Noe.Contracts/ · Noe.Abstractions/
│   ├── Noe.Data/ · Noe.Queues/ · Noe.Ledger/ · Noe.Authority/
│   ├── Noe.Policy/ · Noe.Identity/ · Noe.Mesh/ · Noe.Vpn/
│   ├── Noe.Secrets/ · Noe.Registry/ · Noe.Sandboxes/ · Noe.Git/
│   ├── Noe.Providers/ · Noe.Provider.{OpenCode,Antigravity,Pi}/
│   ├── Noe.Compaction/ · Noe.Execution/ · Noe.Agents/ · Noe.Events/ · Noe.GitHub/
│   ├── Noe.Web/                 # Static SSR .razor, HtmlRenderer, Datastar SSE, wwwroot/
│   ├── Noe.Desktop/             # NeoAstra WebView shell
│   └── Noe.Host/                # composition root + noe CLI
└── tests/                       # Unit, Replay, Integration, Load, Benchmarks, Web, Events, E2E, SandboxSmoke
```

## Explicit Non-Goals (v1)

- **Recurring user-authored routines** (cron expressions, user schedules, forge polling loops). Persisted infrastructure deadlines are allowed inside `Noe.Queues`.
- Multi-tenant SaaS billing or untrusted-tenant isolation (designed for a trusted small team on one mesh).
- Zero-knowledge E2EE server, Cedar-class policy engines, or hardware-key ceremonies on every read.
- External chat connectors (Slack, Discord) and non-GitHub forges/trackers (seams remain).
- Host-side Git/LLM MITM credential proxies or Native AOT for the host (JIT + `PublishReadyToRun=true`).
- Wire compatibility with unmodified T3 Code clients.

## Licensing & Attribution

Noe's original code is licensed under the **[MIT License](LICENSE)**. Third-party attributions and dependency licenses are tracked in **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)** (generated by packaging packet `U12e`).

- **CodeAlta** and **codealta-factory** — BSD-2-Clause (vendored runtime closure / ported patterns).
- **vmbridge** — MIT (ported Agent 37 operational patterns).
- **t3code** — MIT (**unofficial derivative notice:** Noe ports selected algorithms—such as compaction, handoff budgets, migration recovery, AIMD, and harness probing—from `t3code` under the MIT License; Noe is an unofficial derivative and is not endorsed by or affiliated with T3 Tools Inc., and all T3 trademarks, logos, branding, and assets are excluded per `t3code`'s `TRADEMARK.md`).
- **NetBird** — BSD-3-Clause unmodified client/CLI invoked over its API/CLI. AGPLv3 server directories are **never** vendored.
- **openbot-hub/openbot** — PolyForm Noncommercial. **Ideas only; zero source code copied.**
- **Vendor CLIs** (Claude Code, Codex CLI, OpenCode, Pi, Antigravity `agy`) — Not redistributed by Noe. Operators install them in operator-built private templates under each vendor's terms using official login flows.
