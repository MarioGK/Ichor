# Noe Container Images & Toolchain Manifest

This directory holds the lockfile and documentation for Noe's container images.

## Images

Noe defines three images with distinct roles and ownership:

| Image | Dockerfile | Owner | Purpose |
| --- | --- | --- | --- |
| **`noe-anchor`** | `docker/noe-anchor.Dockerfile` | C09 | Always-on anchor/homelab host. Multi-stage `linux/amd64` and `linux/arm64` build (`mcr.microsoft.com/dotnet/sdk:11.0` -> `mcr.microsoft.com/dotnet/aspnet:11.0`). Runs as non-root `noe` user with `NOE_HOME=/data`, `HEALTHCHECK` against `/_noe/readyz` (never `/health`), separate listeners on `8420` (private UI/SSE) and `8421` (public webhook listener), and the unmodified BSD-3-Clause `netbird` client CLI (NetBird's AGPLv3 server is never vendored). |
| **`sandbox-default`** | `docker/sandbox-default.Dockerfile` | S06 | Agent 37 `default` (gVisor) golden image for `linux/amd64`. Development-capable toolchain (.NET 11 SDK, Go, Node 24, pnpm, Bun, Python/`uv`, git, `gh`, ripgrep, fd, jq), mandatory Pi plus operator-installed vendor CLIs, `noe`, and `netbird` or `nblink`. Explicitly requests a 40 GB persistent disk (`auto_sleep: true`, `idle_timeout_seconds: 3600`, `auto_wake: false`, `auto_delete_seconds: null`). CI warns above 12 GB and fails at the 15 GB platform limit (the 10 GB writable OS layer is tracked separately). |
| **`sandbox-vm`** | `docker/sandbox-vm.Dockerfile` | S07 | Agent 37 `vm` (KVM) golden image for `linux/amd64` (up to 100 GB persistent disk, kernel WireGuard). Builds on `sandbox-default` and adds `dockerd`, `containerd`, Compose, `buildx`, Chromium, and Playwright. Docker and containerd storage (`data-root` and containerd root) live on the billed persistent disk under `/home/node/.docker-data` because image pulls onto the writable overlay fail. |

### Shared guest conventions

- Baked defaults live under `/opt/noe/defaults` and seed an empty mounted `/home/node` on first boot; upgrades run idempotent migrations from `home-migrations/`.
- Guest HTTP listens on port `18420`. Ports `22022`, `22023`, `3737`, and `7681` are reserved.
- Health endpoints are `/_noe/livez` and `/_noe/readyz`. **`/health` is never used** because the Agent 37 edge reserves it.

## Operator-Built Private Template Rule

Noe **never publishes public golden images containing Anthropic or other vendor CLIs**.

- Vendor CLIs (Claude Code, Codex CLI, OpenCode, Antigravity `agy`, and Pi) are installed only in **operator-built private templates** produced by each operator's own build pipeline.
- Follow each vendor's licensing and authentication policy: use official login flows only. Consumer subscription credentials are not centralized in the workspace vault.
- Snapshot builder runs (`noe --role builder`) stay **credential-free**: they never join the production mesh, create no peer identity or instance token, read no vault data, and create no provider homes (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, git config, OAuth homes).
- Machine-specific identities and credentials are generated only after a child sandbox boots from the snapshot.

## `toolchain.lock.json` Verification Workflow

`docker/manifest/toolchain.lock.json` (created and owned by packet **S06**) is the single source of truth for pinned sandbox toolchain versions, platform variants, and SHA-256 digests.

1. **Pin**: Record every downloaded toolchain, runtime, and vendor CLI with its exact version, target platform (`linux/amd64`, plus `linux/arm64` where applicable), and SHA-256 checksum in `docker/manifest/toolchain.lock.json`.
2. **Verify during build**: Multi-stage Dockerfiles download artifacts and verify their SHA-256 digest against `toolchain.lock.json` before unpacking or installing them into the image layer.
3. **Measure size and storage**: Measure the final image size and runtime filesystem high-water mark against the 12 GB warning threshold, 15 GB platform cap, and 10 GB writable OS layer limit. Confirm caches and browsers sit under `/home/node/.caches/` (Playwright at `/home/node/.caches/ms-playwright`) and Docker/containerd roots sit under `/home/node/.docker-data`.
4. **Build a `filesystem` snapshot**: Compute the snapshot stamp from:
   ```text
   sha256(templateDigest, setupScriptDigest, noeVersion, cliVersions,
          region, runtimeType, diskGb, architecture, templateSettings)
   ```
5. **Run the hygiene test**: Boot two children from the same snapshot and verify distinct NetBird/peer identities, empty credential stores, and independent persistent storage.
6. **Promote after parity verification**: A CLI version bump in `toolchain.lock.json` becomes `ready` only after passing that harness's replay fixtures and a scripted live validation on a staging sandbox.
