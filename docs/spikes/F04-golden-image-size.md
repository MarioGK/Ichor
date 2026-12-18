# F04 — Golden Image Size Budget & `toolchain.lock.json`

> **Status:** Complete (feasibility **PASS** — both images fit comfortably under the 12 GB CI warning and 15 GB decimal Agent 37 cap, provided persistent data lives under `/home/node/.noe`).
> **Date:** 2026-12-18
> **References:** Plan §10.7–§10.8, Astra H10 & H11, Agent 37 `custom-image` / `vm-instances` / `llms-full.txt` docs.
> **Lock manifest:** [`docker/manifest/toolchain.lock.json`](../../docker/manifest/toolchain.lock.json)

---

## 1. Executive Summary

| Image | Projected unpacked size | 1.35× layer/safety bound | vs 12 GB CI warning | vs 15 GB Agent 37 cap | Verdict |
|---|---:|---:|---:|---:|---|
| **`sandbox-default`** (gVisor, with `build-essential`) | **3.90 GB** (3,904.6 MB) | **5.27 GB** | 8.10 GB headroom (67.5%) | 11.10 GB headroom (74.0%) | **PASS** |
| **`sandbox-default`** (minimal, no `build-essential`) | **3.52 GB** (3,524.6 MB) | **4.76 GB** | 8.48 GB headroom (70.6%) | 11.48 GB headroom (76.5%) | **PASS** |
| **`sandbox-vm`** (KVM + dockerd + Playwright libs, **browsers on persistent disk**) | **4.63 GB** (4,630.9 MB) | **6.25 GB** | 7.37 GB headroom (61.4%) | 10.37 GB headroom (69.1%) | **PASS** |
| **`sandbox-vm`** (if Chromium + headless shell baked into image) | **5.32 GB** (5,318.8 MB) | **7.18 GB** | 6.68 GB headroom (55.7%) | 9.68 GB headroom (64.5%) | **PASS** (not recommended; violates persistent-cache layout) |
| **`sandbox-vm`** (worst-case: + OpenCode v1 + baked Chromium + ~1.5 GB Firefox/WebKit) | **7.03 GB** (7,034.6 MB) | **9.50 GB** | 4.97 GB headroom (41.4%) | 7.97 GB headroom (53.1%) | **PASS** (still < 12 GB CI warning) |

All budgets above use **decimal MB/GB** (1 GB = `1,000,000,000` bytes) because Agent 37 enforces its cap in decimal bytes.

**Key takeaways:**
1. **Both images easily fit.** Astra's 6-component sample (`1.28 GB`) becomes **`1.54 GB`** once real `pi-coding-agent` dependencies (`199 MiB` disk vs `11.2 MB` package-only) and `@pnpm/exe.linux-x64` (`64.5 MB` vs `5.1 MB` wrapper) are counted. Even with `.NET 11 SDK`, `Go 1.27`, `uv`, `gh`, `netbird`, `agy`, `Noe`, `dockerd` + `compose` + `buildx`, and Chromium OS shared libraries, total unpacked image size stays around **3.9 GB (`default`)** and **4.6 GB (`vm`)** — leaving **> 60% headroom** below the 12 GB CI warning.
2. **Do not confuse the two independent platform limits.** The **15 GB decimal image cap** governs the immutable OCI image. The **10 GB writable OS overlay** governs runtime writes *outside* `mount_path` (`/home/node`) and fails Docker image pulls.
3. **Avoid baking `/home/node` or caches.** Agent 37 masks `/home/node` at runtime with the persistent volume. Baked defaults belong in `/opt/noe/defaults`; Docker `data-root`, containerd storage, Playwright browsers, and package caches belong under `/home/node/.noe/`.
4. **Snapshot hygiene (Astra H11).** Local inspection showed `~/.t3/.../antigravity-acp/` holds **9.83 GB** of runtime state (`brain/` 5.7 GB, `conversations/` 3.8 GB, `log/` 51 MB, OAuth token, `installation_id`) alongside a **331.2 MB** `agy` binary. Only the clean binary belongs in the image — never home/state directories.

---

## 2. Verified Agent 37 Platform Limits (2026-12-18)

Directly verified against [`agent37.com/docs/agents-api/custom-image`](https://www.agent37.com/docs/agents-api/custom-image), [`agent37.com/docs/agents-api/vm-instances`](https://www.agent37.com/docs/agents-api/vm-instances), and [`agent37.com/docs/llms-full.txt`](https://www.agent37.com/docs/llms-full.txt):

| Limit / Contract | Verified Value | Enforcement / Consequence |
|---|---|---|
| **Golden image cap** | **15 GB decimal** (`15,000,000,000` bytes) | API returns HTTP `400` if staged/built image exceeds cap. |
| **Noe CI warning threshold** | **12 GB decimal** (`12,000,000,000` bytes) | CI warns above 12 GB; fails build above 15 GB. |
| **Template build concurrency & timeout** | Up to **10 concurrent** per workspace; **45 min** timeout | Multi-stage `linux/amd64` build keeps layer count & pull time small. |
| **Writable root OS layer** | **10 GB** (independent from image cap and billed disk) | Shared by all writes *outside* `mount_path`. Reset on image update; **pulling Docker images onto this overlay fails**. |
| **`mount_path` (persistent volume)** | **`/home/node`** on system templates (configurable via `mount_path`) | Mounted at runtime and **masks anything baked into `/home/node`**. |
| **Billed persistent disk** | **`default` 4/16 defaults to 12 GB**; Noe requests **40 GB**; `vm` max **100 GB** | `$0.08/GB-mo` (same price for stored `filesystem` snapshots). |
| **Docker on VM instances** | Must keep `data-root` on persistent disk | Docs recommend `/etc/docker/daemon.json` with `"features": { "containerd-snapshotter": false }` and `data-root` on `$HOME` / persistent disk. |

---

## 3. Measurement Methodology & Data Sources

Every size below is labeled explicitly as **measured** (exact live byte count) or **estimated** (derived from compressed archive/OCI size):

- **npm registry metadata** (`npm view <pkg> version dist.unpackedSize dist.integrity dist.tarball`): `pnpm`, `@pnpm/exe.linux-x64`, `@oven/bun-linux-x64`, `@anthropic-ai/claude-code`, `@anthropic-ai/claude-code-linux-x64`, `@openai/codex`, `@openai/codex@0.179.0-linux-x64`, `opencode-ai`, `opencode-linux-x64`, `@opencode/cli`, `@opencode/cli-linux-x64`, `@mariozechner/pi-coding-agent`, `playwright`, `playwright-core`.
- **Official release metadata & checksums**: `nodejs.org/dist/v24.24.0/SHASUMS256.txt`, `go.dev/dl/?mode=json&include=all`, `dotnetcli.blob.core.windows.net/dotnet/release-metadata/11.0/releases.json`, GitHub Releases API (`gh api` + unauthenticated REST) + official `SHA256SUMS` / `sha256.sum` / `checksums.txt`.
- **HTTP HEAD content lengths**: `dotnet-sdk-11.0.100`, `node-v24.24.0`, `go1.27.5`, `docker-29.10.2.tgz`, `jq-1.8.2`, `netbird-0.85.2`, `nblink-0.85.2`.
- **Local installed byte counts** (`du -sb` / `du -sBM`): clean `.NET 11.0.100` subset, `go 1.27.3`, `node 24.21.0` (excl. unrelated global `cf` package), `bun 1.4.5`, `pnpm 12.30.1`, `uv 0.13.7`, `rg 15.1.0`, `fd 10.4.2`, `gh 2.108.0`, `claude 2.1.352`, `codex 0.179.0`, `opencode 2.6.1`, `pi 0.73.1`, `agy 1.6.0`, and `~/.cache/ms-playwright/`.
- **OCI Registry v2 manifests** (direct HTTPS queries for `linux/amd64` compressed layer sums).

**Note on `toolchain.lock.json` digests:**
- 17 artifacts carry **live-verified `sha256` digests** fetched from official checksum files, `go.dev`, `nodejs.org`, or GitHub Release API `asset.digest` (cross-checked verbatim for `uv`, `ripgrep`, `gh`, `jq`, `bun`, `opencode v2.6.4`, and `ttyd`).
- 8 remaining entries (`.NET 11.0.100`, `pnpm`, `claude-code`, `opencode-ai` v1, `pi-coding-agent`, `playwright`, `docker-static`, `antigravity-acp`) explicitly set `"sha256": "TO_PIN_IN_CI"` with verified upstream `sha512` / npm SRI `integrity` stored alongside where published. All 10 reference base images carry full live-fetched `linux/amd64` manifest digests. Zero digests were fabricated.

---

## 4. Reference OCI Base Image Manifest Sizes (`linux/amd64`, compressed)

| Image | Layers | Compressed | Notes |
|---|---:|---:|---|
| `debian:bookworm-slim` | 1 | **28.2 MB** (26.9 MiB) | Slim glibc base candidate |
| `debian:trixie-slim` | 1 | **29.8 MB** (28.5 MiB) | Newer slim glibc base candidate |
| `ubuntu:24.04` | 1 | **29.8 MB** (28.4 MiB) | Matches Playwright `-noble` ABI |
| `node:24-bookworm-slim` | 5 | **81.3 MB** (77.5 MiB) | Reference Node 24 base |
| `docker:29-dind` | 16 | **115.5 MB** (110.1 MiB) | Alpine-based Docker-in-Docker reference |
| `mcr.microsoft.com/dotnet/runtime-deps:11.0` | 4 | **60.4 MB** (57.6 MiB) | Native libs + base OS (Ubuntu 26.04) |
| `mcr.microsoft.com/dotnet/runtime:11.0` | 6 | **99.2 MB** (94.6 MiB) | + .NET runtime (+38.9 MB) |
| `mcr.microsoft.com/dotnet/aspnet:11.0` | 7 | **112.5 MB** (107.3 MiB) | + ASP.NET Core runtime (+13.2 MB) |
| `mcr.microsoft.com/dotnet/sdk:11.0` | 12 | **347.1 MB** (331.0 MiB) | Full SDK `11.0.101`, Ubuntu 26.04 |
| `mcr.microsoft.com/playwright:v1.66.1-noble` | 7 | **997.6 MB** (951.4 MiB) | Ubuntu 24.04 + OS libs + Chromium/Firefox/WebKit |

---

## 5. Component-by-Component Size Budget

### 5.1 `sandbox-default` (gVisor)

| Component | Version pinned | Download | Unpacked (decimal MB) | Basis | SHA-256 status |
|---|---|---:|---:|---|---|
| Base OS (`debian:trixie-slim` / `ubuntu:24.04`) + core apt tools (`git`, `curl`, `ca-certificates`, `openssh-client`, `locales`, `tzdata`, `procps`, `libicu`, `libssl`) | — | ~110 MB | **320.0** | Estimated | Base digest pinned in S06 |
| `build-essential` (`gcc`, `g++`, `make`, `pkg-config`, `libc6-dev`) | distro | ~120 MB | **380.0** | Estimated | Optional (omitting saves 380 MB) |
| `.NET 11 SDK` (single SDK, no RCs/WASM) | `11.0.100` | 211.5 MB | **550.5** | Measured (local clean subset: `550,464,778 B`) | `TO_PIN_IN_CI` (verified `sha512`) |
| `Go` (`linux/amd64`) | `1.27.5` | 70.8 MB | **253.4** | Measured (local `1.27.3`: `253,385,117 B`) | Verified |
| `Node.js` + `npm` + `corepack` | `24.24.0` (LTS) | 32.3 MB | **200.6** | Measured (local `24.21.0` core: `200,575,466 B`) | Verified |
| `pnpm` (`@pnpm/exe.linux-x64`) | `12.30.1` | ~20 MB | **64.5** | Measured (`npm dist.unpackedSize: 64,474,385 B`) | `TO_PIN_IN_CI` (verified `sha512` SRI) |
| `Bun` (`@oven/bun-linux-x64`) | `1.4.5` | 51.3 MB | **107.4** | Measured (`npm dist.unpackedSize: 107,395,466 B`) | Verified |
| `Python 3` runtime (apt slim, no pip cache) | distro | ~20 MB | **65.0** | Estimated | Distro apt |
| `uv` (`uv` + `uvx`) | `0.14.0` | 17.3 MB | **37.8** | Measured (local `0.13.7`: `37,843,539 B`) | Verified |
| `ripgrep` (`rg`) | `16.0.0` | 2.0 MB | **6.4** | Measured (local `15.1.0`: `6,377,360 B`) | Verified |
| `fd` | `10.5.2` | 1.7 MB | **4.1** | Measured (local `10.4.2`: `4,093,168 B`) | Verified |
| `jq` | `1.8.2` | 2.3 MB | **2.3** | Measured (static ELF: `2,267,912 B`) | Verified |
| `gh` (GitHub CLI) | `2.108.0` | 15.3 MB | **41.7** | Measured (local ELF: `41,722,016 B`) | Verified |
| `ttyd` | `1.7.7` | 1.4 MB | **1.4** | Measured (static ELF: `1,362,040 B`) | Verified |
| `netbird` + `nblink` | `0.85.2` | 16.6 + 15.5 MB | **96.0** | Estimated (~3× Go tar.gz expansion) | Verified |
| `Claude Code` (`@anthropic-ai/claude-code-linux-x64`) | `2.1.352` | — | **319.9** | Measured (`npm dist.unpackedSize` & local binary) | `TO_PIN_IN_CI` (verified `sha512` SRI) |
| `OpenAI Codex` (`@openai/codex@0.179.0-linux-x64`) | `0.179.0` | 162.0 MB | **432.9** | Measured (`npm dist.unpackedSize: 432,916,458 B`) | Verified (GitHub tarball) |
| `OpenCode` v2 (`@opencode/cli-linux-x64`) | `2.6.4` | 129.2 MB | **270.5** | Measured (`npm dist.unpackedSize`; local `2.6.1`: `269.4 MB`) | Verified (GitHub tarball) |
| `Pi` (`@mariozechner/pi-coding-agent` + full deps) | `0.73.1` | — | **199.0** | Measured (local disk `du -sBM`; apparent `151.5 MB`, pkg-only `11.2 MB`) | `TO_PIN_IN_CI` (verified `sha512` SRI) |
| `Antigravity ACP` (`agy`, operator-installed) | `1.6.0` | — | **331.2** | Measured (local `/home/mariogk/.local/bin/agy`) | `TO_PIN_IN_CI` (operator binary) |
| `Noe` binary (ReadyToRun `linux-x64`) + `/opt/noe/defaults` | — | — | **220.0** | Estimated (pending C07c publish) | Built in CI |
| **Subtotal — `sandbox-default` (with `build-essential`)** | | | **3,904.6 MB (3.90 GB)** | | |
| **Subtotal — `sandbox-default` (minimal)** | | | **3,524.6 MB (3.52 GB)** | | |
| *Optional add-on: OpenCode v1 (`opencode-linux-x64`)* | `1.19.6` | — | *+215.8 MB* | Measured (`npm dist.unpackedSize: 215,845,177 B`) | `TO_PIN_IN_CI` (verified `sha512` SRI) |

> **Comparison vs Astra H10's 6-component sample:**
> Astra counted Claude (`320 MB`) + Codex (`419 MB`) + OpenCode v1 (`216 MB`) + Node (`191 MB`) + Bun (`107 MB`) + Pi pkg-only (`25 MB`) + pnpm wrapper (`5 MB`) = **`1.28 GB`**.
> Our live re-measurement with current versions gives **`1.29 GB`** on the same narrow basis (`319.9 + 432.9 + 215.8 + 200.6 + 107.4 + 11.2 + 5.1`), or **`1.54 GB`** once real `pi` dependencies (`199.0 MB` disk) and `@pnpm/exe.linux-x64` (`64.5 MB`) are included.
>
> **Important discovery on OpenCode:** `opencode-ai` on npm tracks **v1 (`1.19.6`)**, while **`@opencode/cli`** on npm and `anomalyco/opencode` on GitHub track **v2 (`2.6.4`)**. Plan D19 mandates parity contracts for both generations; `toolchain.lock.json` pins v2 as the default binary and records v1 under `v1CompatibilityPin` for dual-generation fixture runs.

### 5.2 `sandbox-vm` Additions (KVM + Docker + Playwright/Chromium)

| Component | Version pinned | Download | Unpacked (decimal MB) | Placement | Basis |
|---|---|---:|---:|---|---|
| Docker static bundle (`docker`, `dockerd`, `containerd`, `runc`, `ctr`, `docker-init`, `docker-proxy`) | `29.10.2` | 78.9 MB | **240.0** | `/usr/local/bin` (image) | Estimated (~3× tgz; avoids double-counting standalone `containerd`/`runc`) |
| `docker-compose` CLI plugin | `5.8.1` | 33.7 MB | **33.7** | `/usr/local/lib/docker/cli-plugins/` (image) | Measured (GitHub ELF) |
| `docker-buildx` CLI plugin | `0.39.1` | 68.3 MB | **68.3** | `/usr/local/lib/docker/cli-plugins/` (image) | Measured (GitHub ELF) |
| Docker/KVM runtime utils (`iptables`, `pigz`, `fuse-overlayfs`, `slirp4netns`) | distro | ~15 MB | **45.0** | Image | Estimated |
| `playwright` + `playwright-core` npm packages | `1.66.1` | — | **19.3** | `/opt/playwright` (image) | Measured (`npm dist.unpackedSize`: `5.1 + 14.2 MB`) |
| Chromium OS shared libs (X11/NSS/GBM/Pango/ALSA/fonts) | distro | ~110 MB | **320.0** | Image | Estimated (cannot live in `/home/node`) |
| **Image-only delta over `sandbox-default`** | | | **+726.3 MB** | | |
| **Total `sandbox-vm` image (recommended)** | | | **4,630.9 MB (4.63 GB)** | | |
| *Chromium + headless shell + ffmpeg (Playwright rev 1243)* | `1243` / `1011` | ~290 MB | *687.9 MB* | **Persistent disk** `/home/node/.noe/cache/ms-playwright` | Measured locally (`410.3 + 272.5 + 5.1 MB`) |

*(Note: standalone `containerd v2.4.3` [36.0 MB tgz, verified SHA-256] and `runc v1.6.1` [8.4 MB ELF, verified SHA-256] are also pinned in `toolchain.lock.json` in case S07 splits them out of `docker-static`.)*

---

## 6. Persistent Disk vs Writable Root Overlay Layout

Agent 37 separates three storage pools. Putting caches or container data on the writable root overlay causes silent resets on image updates and **hard failures on `docker pull`**.

```text
/                                   ← Immutable OCI image (≤ 12 GB CI warn, ≤ 15 GB decimal cap)
├── /opt/
│   ├── dotnet/                     ← .NET 11.0.100 SDK (immutable)
│   ├── go/                         ← Go 1.27.5 (immutable)
│   ├── node/                       ← Node 24.24.0 + npm (immutable)
│   ├── bun/                        ← Bun 1.4.5 (immutable)
│   ├── playwright/                 ← playwright / playwright-core JS packages (immutable)
│   └── noe/
│       ├── bin/noe                 ← Noe binary + recovery helpers (immutable)
│       └── defaults/               ← Baked seed configs + home-migrations/ (copied into /home/node on first boot)
├── /usr/local/bin/                 ← pnpm, uv, uvx, rg, fd, jq, gh, ttyd, netbird, nblink,
│                                     claude, codex, opencode, pi, agy, docker*, containerd*, runc
├── /etc/docker/daemon.json         ← Points Docker at persistent disk (see below)
│
├── /tmp, /var/log, /var/cache      ← 10 GB writable OS overlay (ephemeral; reset on image update!)
│
└── /home/node/                     ← Agent 37 mount_path (billed persistent disk: 40 GB default, ≤ 100 GB vm)
    └── .noe/                       ← All mutable runtime, cache, build, and container state
        ├── state/                  ← Per-child generated NetBird identity, peer keys, SQLite DBs (NEVER baked!)
        ├── homes/                  ← Per-project CLAUDE_CONFIG_DIR, CODEX_HOME, git config (post-boot only)
        ├── docker/                 ← Docker daemon data-root ("features": { "containerd-snapshotter": false })
        ├── containerd/             ← containerd root (if containerd run separately)
        ├── worktrees/              ← Git clones and linked worktrees
        ├── scratch/                ← Build scratch (TMPDIR=/home/node/.noe/scratch or size-bounded /tmp)
        └── cache/
            ├── ms-playwright/      ← PLAYWRIGHT_BROWSERS_PATH (688 MB Chromium + headless shell + ffmpeg)
            ├── nuget/              ← NUGET_PACKAGES
            ├── go/                 ← GOMODCACHE + GOCACHE
            ├── npm/                ← npm_config_cache
            ├── pnpm/               ← PNPM_STORE_DIR
            ├── bun/                ← BUN_INSTALL_CACHE_DIR
            └── uv/                 ← UV_CACHE_DIR
```

### Mandatory `/etc/docker/daemon.json` (`sandbox-vm`)

```json
{
  "data-root": "/home/node/.noe/docker",
  "features": {
    "containerd-snapshotter": false
  }
}
```

### Mandatory Environment Variables

```env
DOTNET_ROOT=/opt/dotnet
DOTNET_CLI_HOME=/home/node/.noe/state/dotnet
NUGET_PACKAGES=/home/node/.noe/cache/nuget
GOROOT=/opt/go
GOPATH=/home/node/.noe/cache/go
GOMODCACHE=/home/node/.noe/cache/go/pkg/mod
GOCACHE=/home/node/.noe/cache/go/build
npm_config_cache=/home/node/.noe/cache/npm
PNPM_STORE_DIR=/home/node/.noe/cache/pnpm
BUN_INSTALL_CACHE_DIR=/home/node/.noe/cache/bun
UV_CACHE_DIR=/home/node/.noe/cache/uv
PLAYWRIGHT_BROWSERS_PATH=/home/node/.noe/cache/ms-playwright
```

> **Snapshot hygiene guard (Astra H11):** Builder mode (`noe --role builder`) warms caches only under `/home/node/.noe/cache/` — it never joins NetBird, never creates `/home/node/.noe/state/` keys or provider OAuth homes, and never touches `antigravity-acp` `brain/`/`conversations/`.

---

## 7. Runtime Filesystem High-Water Marks (for S06/S07 CI Checks)

Because the **10 GB writable OS overlay** is independent of the 40 GB persistent disk, CI and smoke tests must measure **both** pools:

| Workload | Writable OS overlay (`/`, outside `/home/node`) | Persistent disk (`/home/node/.noe`) |
|---|---:|---:|
| Idle fresh boot | < 0.2 GB (systemd/logs/sockets) | < 0.1 GB (seeded defaults + empty DBs) |
| Full `dotnet build` + `npm/pnpm` install + `go test` | < 0.5 GB (small `/tmp` intermediates) | ~2.5–4.5 GB (NuGet, pnpm store, Go mod cache, `obj/`/`bin/`) |
| `sandbox-vm` Playwright Chromium download + 1 Docker image pull (`~1 GB`) | < 0.5 GB (must NOT receive Docker layers or browsers!) | ~3.0–5.0 GB (688 MB Chromium + ~1.5–2.5 GB unpacked Docker layers) |
| CI hard gate (recommended in S06/S07) | Fail if `>` **2 GB** during smoke test (headroom 5× below 10 GB) | Warn if `>` **30 GB** on a 40 GB disk (leaves 10 GB working space; placement floor is 4 GiB free) |

---

## 8. Remaining Items for S06 / S07 Implementation

1. **Pin remaining `TO_PIN_IN_CI` SHA-256 digests** in `docker/manifest/toolchain.lock.json` during the first CI download step (especially `.NET 11.0.100`, `pnpm 12.30.1`, `claude-code 2.1.352`, `pi-coding-agent 0.73.1`, `docker-29.10.2.tgz`, `playwright 1.66.1`, and operator-supplied `agy`).
2. **Measure actual built OCI image size** (`docker image inspect --format '{{.Size}}'`) and **10 GB overlay high-water mark** in S06 (`sandbox-default`) and S07 (`sandbox-vm`) after C07c produces the real `linux-x64` `Noe` ReadyToRun binary (currently estimated at 220 MB).
3. **Decide `OpenCode v1` packaging** — ship only v2 (`2.6.4`) in the default image, or keep v1 (`1.19.6`, `+215.8 MB`) alongside it for dual-generation fixture runs.
4. **Decide `build-essential` inclusion** — recommended in `sandbox-default` (`+380 MB`) because native Node addons and CGo builds are common in agent tasks and headroom is > 8 GB.
5. **Confirm `dotnet/sdk:11.0` patch pin** — `global.json` requests `11.0.100` (`rollForward: latestMinor`); `toolchain.lock.json` pins `11.0.100`, while MCR `dotnet/sdk:11.0` currently ships `11.0.101` (Ubuntu 26.04). Align deliberately before S06.
6. **Verify `ms-playwright` compatibility with `debian:trixie-slim` vs `ubuntu:24.04`** — Playwright publishes `-noble` (`ubuntu:24.04`) as its primary Linux image; consider `ubuntu:24.04` as the shared base for `sandbox-vm` to avoid OS library mismatches.
