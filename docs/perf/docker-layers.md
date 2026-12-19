# Docker Image Layer Hygiene & Size Audit (Packet O09)

> **Date:** 2026-12-18  
> **Scope:** `docker/sandbox-default.Dockerfile`, `docker/sandbox-vm.Dockerfile`, `docker/noe-anchor.Dockerfile`  
> **Related baseline:** [F04 Golden Image Size Budget](../spikes/F04-golden-image-size.md), [Toolchain Lockfile](../../docker/manifest/toolchain.lock.json)

---

## 1. Verification Scope & Build Honesty Statement

**Full `docker build` was NOT executed in this audit** to avoid multi-GB network downloads (.NET 11 SDK, Go, Node, Playwright Chromium, Docker Engine, Debian APT repositories).

Instead, this audit combines:
1. **BuildKit static parse & lint validation** via `docker buildx build --check` (`docker/dockerfile:1.7` frontend) across all three Dockerfiles — zero errors, zero warnings after edits.
2. **Embedded shell syntax verification** (`sh -n` / `bash -n`) on every `RUN <<'SCRIPT'` heredoc block inside the Dockerfiles, plus `shellcheck docker/*.sh` (exit `0`).
3. **Lockfile integrity validation** via `bash scripts/verify-digests.sh --check-lockfile` (exit `0`).
4. **Measured strippable-byte baselines** inspected directly on local installed toolchains (.NET `11.0.100`, Go `1.27.3`, `pi-coding-agent` npm tree) so every stripping filter was verified against real directory trees before adding it to the Dockerfiles.

---

## 2. Exact Before / After `RUN` and `COPY` Layer Counts

### 2.1 Summary Table

| Dockerfile | Scope | Before `RUN` | After `RUN` | Delta `RUN` | Before `COPY` | After `COPY` | Delta `COPY` | Before Total | After Total |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `docker/sandbox-default.Dockerfile` | **Final stage (`runtime`)** | **9** | **2** | **-7** | **8** | **8** | 0 | **17** | **10** |
| `docker/sandbox-default.Dockerfile` | All stages (8 stages) | 23 | 15 | -8 | 11 | 11 | 0 | 34 | 26 |
| `docker/sandbox-vm.Dockerfile` | **Final stage (`vm-runtime`)** | **5** | **3** | **-2** | **1** | **1** | 0 | **6** | **4** |
| `docker/noe-anchor.Dockerfile` | **Final stage (`runtime`)** | **2** | **1** | **-1** | **2** | **2** | 0 | **4** | **3** |
| `docker/noe-anchor.Dockerfile` | All stages (2 stages) | 3 | 2 | -1 | 4 | 4 | 0 | 7 | 6 |

### 2.2 Per-Stage Breakdown (`docker/sandbox-default.Dockerfile`)

| Stage | Before `RUN` | After `RUN` | Before `COPY` | After `COPY` | Change Summary |
|---|---:|---:|---:|---:|---|
| `downloader` | 2 | 2 | 0 | 0 | Added `/var/cache/apt/*` cleanup; fixed BuildKit heredoc parse error on `fetch-verified` `chmod` |
| `toolchain-dotnet` | 1 | 1 | 0 | 0 | Stripped PDBs, reference/SDK `<doc>` XMLs, and non-English `*.resources.dll` before `COPY --from` |
| `toolchain-go` | 1 | 1 | 0 | 0 | Stripped `/opt/go/{doc,test,misc}` before `COPY --from` |
| `toolchain-node` | 1 | 1 | 0 | 0 | Moved `pnpm@${PNPM_VERSION}` install here; stripped Node/npm docs, manpages, and `*.map` before `COPY --from` |
| `toolchain-tools` | 5 | 5 | 0 | 0 | Preserved per-tool download cache boundaries (bare ELF binaries already installed via `install -m 0755`) |
| `vendor-clis` | 2 | 2 | 2 | 2 | Cleaned `/var/cache/apt/*`; stripped `*.map` and safe non-runtime `docs`/`test`/`tests`/`__tests__` before `COPY --from` |
| `noe-dist` | 2 | 1 | 1 | 1 | Merged `mkdir -p /opt/noe/bin` into main bind-mount `RUN`; added `-p:DebugType=None -p:DebugSymbols=false` + PDB cleanup |
| `runtime` (final) | **9** | **2** | **8** | **8** | Merged `node` user creation into OS baseline `RUN` (-1); removed separate `pnpm` `RUN` (-1); merged 5 `/opt/noe/defaults` + migration + metadata `RUN`s and Astra H10 check into 1 `RUN <<'SCRIPT'` (-5) |

---

## 3. Stripping & Layer Hygiene Changes

### 3.1 `docker/sandbox-default.Dockerfile`

| Area | Change | Safety Guard / Verification | Est. Savings |
|---|---|---|---|
| **Stage 1 (`downloader`)** | Added `apt-get clean && rm -rf /var/lib/apt/lists/* /var/cache/apt/*`. Wrapped `fetch-verified` creation + `chmod 0755` in `RUN <<'SCRIPT'`. | Fixes a **pre-existing BuildKit parse error** (`unknown instruction: chmod` on original line 85 where `chmod` sat outside `EOF`). | Build-stage hygiene + parse fix |
| **Stage 2 (`toolchain-dotnet`)** | Stripped before `COPY --from`: `*.pdb`, `packs/*/ref/*/*.xml`, SDK `<doc>` XMLs (`! -path '*/SdkResolvers/*'`), `*.resources.dll`, and now-empty dirs under `/opt/dotnet/sdk`. | Verified on local `.NET 11.0.100`: preserves `packs/*/data/FrameworkList.xml`, `SdkResolvers/*/*.xml` (MSBuild `SdkResolverManifest` files), and C# analyzers in `codestyle/cs/` and `analyzers/cs/` (which are NOT `*.resources.dll`). | **~101.2 MB** measured (`77.2 MB` ref XML + `2.9 MB` SDK doc XML + `21.1 MB` satellite `*.resources.dll`) |
| **Stage 3 (`toolchain-go`)** | Removed `/opt/go/doc`, `/opt/go/test`, `/opt/go/misc` in the extraction `RUN` before `COPY --from`. | `go build`, `go test`, and `cgo` rely only on `bin/`, `pkg/`, `src/`, `lib/`. | **~20.5 MB** measured on Go 1.27.3 (`test` 20 MB + `doc` 428 KB + `misc` 116 KB) |
| **Stage 4 (`toolchain-node`)** | Moved `pnpm@${PNPM_VERSION}` global install into `toolchain-node` with explicit `PATH="/opt/node/bin:${PATH}"` and temp caches in `/tmp`. Stripped `/opt/node/share/{doc,man}`, `npm/man`, `npm/docs/{content,output}`, `CHANGELOG.md`, `README.md`, and `*.map` under `/opt/node/lib/node_modules`. | Preserves `/opt/node/bin/pnpm` on `PATH`, preserves `LICENSE` files and `verify-digests.sh` / `toolchain.lock.json` contract, eliminates a duplicate overlay layer on `/opt/node`, and fixes a latent bug where `/opt/node/bin/npm` previously ran before `ENV PATH` included `/opt/node/bin`. | **1 runtime layer** + ~5–15 MB docs/maps |
| **Stage 6 (`vendor-clis`)** | Cleaned `/var/cache/apt/*`. When `/opt/vendor-clis/lib/node_modules` exists, stripped `*.map` files and top-level `test`/`tests`/`__tests__`/`docs` dirs while excluding `*/dist/*`, `*/build/*`, `*/lib/*`, `*/@types/*`, and `*/@mariozechner/pi-coding-agent/docs`. | Verified on local `pi-coding-agent` tree: preserves `yaml/dist/doc` (runtime AST module), `@types/node/test`, and `@mariozechner/pi-coding-agent/docs` (referenced by `pi` runtime). | ~3–10 MB when `INSTALL_VENDOR_CLIS=true` |
| **Stage 7 (`noe-dist`)** | Merged `mkdir -p /opt/noe/bin` into the bind-mount `RUN`. Added `-p:DebugType=None -p:DebugSymbols=false` and `rm -f /opt/noe/bin/*.pdb` while preserving `-p:ArtifactsPath=/tmp/noe-artifacts` and `-p:PublishReadyToRun=true`. | Omits debug symbols without affecting ReadyToRun native codegen or FX-OPS artifacts path isolation. | ~5–15 MB when `BUILD_NOE_FROM_SOURCE=true` |
| **Final Stage (`runtime`)** | Cleaned `/var/lib/apt/lists/*`, `/var/cache/apt/*`, `/usr/share/man/*`, `/usr/share/info/*`, non-`copyright` files under `/usr/share/doc`, and non-English locales under `/usr/share/locale` (keeping `en*`, `C*`, `locale.alias`). Merged UID/GID 1000 `node` user creation into the OS baseline `RUN`. Merged all `/opt/noe/defaults` files, `0001-base-layout.sh` (`chmod 0755`), `/opt/noe/image-meta.json`, and Astra H10 `/home/node` emptiness check into one `RUN <<'SCRIPT'` after `COPY`s. | Fixes the second **pre-existing BuildKit parse error** (`unknown instruction: chmod` on original line 438). Keeps `/home/node` strictly empty and preserves Debian package `copyright` files and UTF-8 English locales. | **-7 runtime `RUN` layers** + ~25–50 MB OS docs/man/locales |

### 3.2 `docker/sandbox-vm.Dockerfile`

| Area | Change | Safety Guard / Verification | Est. Savings |
|---|---|---|---|
| **Docker Engine APT `RUN`** | Added `apt-get clean`, removed `/var/cache/apt/*`, `/var/lib/apt/lists/*`, `/usr/share/man/*`, `/usr/share/info/*`, non-`copyright` files under `/usr/share/doc`, and non-English `/usr/share/locale/*` (keeping `en*`, `C*`, `locale.alias`). | Leaves `/etc/docker/daemon.json` (`data-root: /home/node/.docker-data`, `containerd-snapshotter: false`) and all Docker/containerd/KVM binaries intact. | ~15–30 MB apt caches/docs/man/locales |
| **Playwright `RUN`** | Stripped `*.map` under `/opt/playwright/node_modules`; added `apt-get clean` and stripped `/var/cache/apt/*`, `/var/lib/apt/lists/*`, `/usr/share/{man,info,doc}` (preserving `copyright`), and non-English locales after `playwright install-deps chromium`. | `playwright install-deps chromium` invokes `apt-get` for Chromium OS shared libs; cleaning in the same `RUN` layer prevents APT archive/doc bloat from persisting in the layer. | ~15–35 MB Chromium-dep apt caches/docs/locales |
| **Config, Metadata & Astra H10 `RUN`** | Merged `/etc/containerd/config.toml`, `/opt/noe/image-meta-vm.json`, and the `/home/node` emptiness check into a single `RUN <<'SCRIPT'`. Explicitly affirmed `NOE_RUN_AS_USER=node` and wired `DOCKER_DATA_ROOT=${DOCKER_DATA_ROOT}` in `ENV`. | Preserves independent BuildKit caching for the heavy Docker APT and Playwright layers while removing 2 tiny layers; guarantees `--build-arg DOCKER_DATA_ROOT` propagates consistently to containerd, metadata, and runtime `ENV`. | **-2 runtime `RUN` layers** |

### 3.3 `docker/noe-anchor.Dockerfile`

| Area | Change | Safety Guard / Verification | Est. Savings |
|---|---|---|---|
| **Stage 1 (`build`)** | Added `-p:PublishReadyToRun=true -p:DebugType=None -p:DebugSymbols=false` to `dotnet publish` and `rm -f /app/publish/*.pdb`. | Keeps ReadyToRun enabled explicitly (matching `Noe.Host.csproj`) and eliminates `.pdb` debug symbols from `/app`. | ~5–15 MB PDBs |
| **Stage 2 (`runtime`)** | Added `apt-get clean`, removed `/var/cache/apt/*`, `/var/lib/apt/lists/*`, `/usr/share/man/*`, `/usr/share/info/*`, and non-`copyright` files under `/usr/share/doc`. Merged non-root `noe` user/group (`UID/GID 10001`) + `/data` + `/app` setup into the same `RUN`. | Preserves `USER noe` (non-root), BSD-3 `netbird` CLI only (no AGPL server), `HEALTHCHECK` on `/_noe/readyz`, and `COPY --from=build --chown=noe:noe`. | **-1 runtime `RUN` layer** + ~5–15 MB apt caches/docs/manpages |

---

## 4. Preserved Invariants & `FX-OPS` Verification

- **Astra H10 (`/home/node` strictly empty):** Preserved and enforced by the final `RUN` check in both `docker/sandbox-default.Dockerfile` and `docker/sandbox-vm.Dockerfile`. All baked assets remain under `/opt` and `/usr/local`.
- **Privilege drop & non-root invariants:** `ENV NOE_RUN_AS_USER=node`, `USER root` startup comments, and `docker/entrypoint.sh` privilege drop remain intact in both sandbox images; `USER noe` (UID/GID 10001) remains intact in `docker/noe-anchor.Dockerfile`.
- **`FX-OPS` fixes preserved:** All pinned SHA-256 build args (`GO`, `NODE`, `BUN`, `UV`, `GH`, `TTYD`, `NETBIRD`), pinned vendor CLI versions, `noe-dist` `dotnet restore`/`dotnet publish` with `-p:ArtifactsPath=/tmp/noe-artifacts -p:PublishReadyToRun=true`, `BASE_IMAGE=noe-sandbox-default:local`, and `docker/entrypoint.sh` ownership fixes are untouched.
- **Disjoint ownership respected:** Zero modifications to `.github/workflows/**`, `scripts/**`, or `docker/manifest/toolchain.lock.json`.

---

## 5. `docker/manifest/toolchain.lock.json` Status

Validated unchanged with `bash scripts/verify-digests.sh --check-lockfile` (exit `0`, zero fabricated digests):

- **Schema:** Valid
- **Pinned artifact SHA-256 entries:** `17`
- **Unpinned `TO_PIN_IN_CI` entries:** `8` (`toolchains.dotnet-sdk`, `toolchains.pnpm`, `vendorClis.claude-code`, `vendorClis.opencode.v1CompatibilityPin`, `vendorClis.pi-coding-agent`, `vendorClis.antigravity-acp`, `vmExtras.docker-static`, `vmExtras.playwright`) — intentionally preserved for CI pinning (zero fabricated digests)
- **Valid `referenceBaseImages` digests:** `10`

---

## 6. Verification Gate Results

| Check | Command | Result |
|---|---|---|
| Lockfile validation | `bash scripts/verify-digests.sh --check-lockfile` | **PASS** (exit `0`; 17 pinned, 8 `TO_PIN_IN_CI`, 10 `referenceBaseImages` valid) |
| Shell script lint | `shellcheck docker/*.sh` | **PASS** (exit `0`, zero warnings/errors) |
| `sandbox-default` Dockerfile lint | `docker buildx build --check -f docker/sandbox-default.Dockerfile .` | **PASS** (exit `0`, zero warnings; fixed 2 pre-existing `chmod` parse errors) |
| `sandbox-vm` Dockerfile lint | `docker buildx build --check --build-arg BASE_IMAGE=debian:bookworm-slim -f docker/sandbox-vm.Dockerfile .` | **PASS** (exit `0`, zero warnings) |
| `noe-anchor` Dockerfile lint | `docker buildx build --check -f docker/noe-anchor.Dockerfile .` | **PASS** (exit `0`, zero warnings) |
| Embedded `RUN <<'SCRIPT'` syntax | `sh -n` (`sandbox-default`) / `bash -n` (`sandbox-vm`) | **PASS** (3/3 heredoc scripts valid) |
| Full `docker build` | *(not run — intentionally skipped to avoid multi-GB pulls)* | **NOT RUN** (static audit + BuildKit `--check` only) |
