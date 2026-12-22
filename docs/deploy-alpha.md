# Deploying `noe-brain` to `alpha`

Fast, layer-cached OCI builds and incremental deploys for `noe-brain` on HomeLab host **`alpha`** (`10.10.10.7`), served over Tailscale Serve at `https://alpha.tail057f.ts.net:18410`.

## Architecture & Layer Caching

[`docker/noe-brain.Containerfile`](../docker/noe-brain.Containerfile) uses a multi-stage Buildah/Docker-compatible build tuned for sub-minute code-only iterations:

1. **Layer 1 (NuGet restore cache):** Copies only `global.json`, `Directory.Build.props`, `Directory.Packages.props`, `Noe.slnx`, `src/upstream/codealta/Directory.Build.{props,targets}`, and every `src/**/*.csproj` (including `src/upstream/codealta/**/*.csproj`), then runs:
   ```bash
   dotnet restore src/Noe.Host/Noe.Host.csproj -r linux-x64
   ```
   Code-only edits (`*.cs`, `*.razor`, `*.css`, `*.js`) hit this cached layer and skip NuGet restore completely.
2. **Layer 2 (ReadyToRun publish):** Copies `src/` and runs `dotnet publish src/Noe.Host/Noe.Host.csproj -c Release -r linux-x64 --no-restore --no-self-contained -p:PublishReadyToRun=true -p:InformationalVersion="${NOE_BUILD_VERSION}" -o /app/publish`.
3. **Provider CLIs.** A separate build stage fetches and verifies the official Codex executable. The public image omits the Claude Code binary. If no host executable is mounted, **Sign in with Claude** downloads the pinned official release into the private server volume and checks its SHA-256 before installation. The initial sign-in needs HTTPS access to Anthropic and enough disk space for the binary. The image contains no provider accounts. See [workspace setup](quickstart-homelab.md#connect-a-workspace-model).
4. **Runtime stage:** Lean `aspnet:11.0.0-resolute` image with `git`, `ca-certificates`, and `curl`, running as non-root `noe` (`UID=1654`, `GID=1654` to match the HomeLab Incus idmap convention). Probes `http://127.0.0.1:8080/_noe/livez` and launches:
   ```bash
   /app/noe up --bind 0.0.0.0 --port 8080 --data-dir /data
   ```

### Build Arguments

| Arg | Default | Purpose |
|---|---|---|
| `SDK_IMAGE` | `registry.mariogk.com/mcr/dotnet/sdk:11.0.100-resolute` | Harbor-mirrored .NET 11 SDK |
| `RUNTIME_IMAGE` | `registry.mariogk.com/mcr/dotnet/aspnet:11.0.0-resolute` | Harbor-mirrored ASP.NET 11 runtime |
| `NOE_BUILD_VERSION` | `dev` | Stamped into `InformationalVersion` and runtime `ENV NOE_BUILD_VERSION` |

## Pre-Flight Check

Before building or after adding/removing any `.csproj` under `src/`, run:

```bash
bash scripts/fast-build-check.sh
```

This verifies the Containerfile structure, non-root `USER 1654:1654`, `HEALTHCHECK`, `PublishReadyToRun=true`, `NOE_BUILD_VERSION`, `noe up` flags, and that every `src/**/*.csproj` in the repo matches the restore layer.

## Fast Incremental Deploy Flow (`alpha` / `10.10.10.7`)

Pipeline: **`images/noe-brain/build.py` → Harbor digest → `tofu-on-alpha.py` → Tailscale Serve (`https://alpha.tail057f.ts.net:18410`) → client auto-refresh (`/_noe/version`)**

1. **Build & push image to Harbor** (from the HomeLab repo):
   ```bash
   # Builds docker/noe-brain.Containerfile with Buildah layer caching,
   # sets NOE_BUILD_VERSION=<git-sha>, and pushes to Harbor.
   python3 images/noe-brain/build.py
   ```
   Record the emitted immutable Harbor digest (`registry.mariogk.com/homelab/noe-brain@sha256:...`).

2. **Apply updated Harbor digest on `alpha` (`10.10.10.7`)**:
   ```bash
   # Reconciles the Incus OCI instance on alpha with the pinned Harbor digest,
   # keeping persistent /data volume (UID/GID 1654:1654) intact.
   python3 scripts/tofu-on-alpha.py
   ```

3. **Verify Tailscale Serve ingress & health**:
   Tailscale Serve terminates TLS on `alpha` and forwards `https://alpha.tail057f.ts.net:18410` to the `noe-brain` container on port `8080`.
   ```bash
   curl -fsS https://alpha.tail057f.ts.net:18410/_noe/livez
   curl -fsS https://alpha.tail057f.ts.net:18410/_noe/version
   ```
   Confirm `/_noe/version` reports the newly built `NOE_BUILD_VERSION`.

4. **Instant client auto-refresh**:
   Connected browser / PWA clients poll or observe `/_noe/version` on reconnect and automatically refresh when the server's `NOE_BUILD_VERSION` changes—no manual cache clearing required.

## Runtime Environment & Voice STT Configuration

Configure these variables on the `noe-brain` Incus OCI instance in HomeLab:

| Variable | Value / Example | Notes |
|---|---|---|
| `NOE_BUILD_VERSION` | Baked at build time (`<git-sha>`) | Exposed by `/_noe/version` for client auto-refresh |
| `NOE_DATA_DIR` | `/data` | Persistent volume owned by `1654:1654` |
| `NOE_PRIVATE_LISTEN` | `http://0.0.0.0:8080` | Plain HTTP behind Tailscale Serve TLS |
| `NOE_PUBLIC_LISTEN` | `""` (empty) | Disables unconfigured public webhook listener |
| `NOE_PUBLIC_BASE_URL` | `https://alpha.tail057f.ts.net:18410` | External Tailscale Serve origin |
| `NOE_ALLOWED_HOSTS` | `alpha.tail057f.ts.net:18410,alpha.tail057f.ts.net` | Host-guard allowlist for reverse-proxied requests |
| `NOE_TRUSTED_PROXIES` | `127.0.0.1,::1,10.10.10.7` | Enables `X-Forwarded-*` handling from Tailscale Serve |
| `NOE_STT_PROXY_URL` | `http://stt-proxy.incus:5092/v1` | Internal Incus Whisper STT proxy endpoint |
| `NOE_STT_PROXY_TOKEN` | *(secret from HomeLab vault)* | Bearer token for `stt-proxy.incus` |
| `NOE_STT_PROXY_MODEL` | `whisper-large-v3-turbo` *(optional default)* | Override only if targeting a different STT model |

## Local Build Smoke Test

To test a local incremental Buildah or Docker build directly from the Noe repo root:

```bash
buildah bud --layers \
  -f docker/noe-brain.Containerfile \
  --build-arg NOE_BUILD_VERSION="$(git rev-parse --short HEAD)" \
  -t noe-brain:local .
```

## Publishing changes from the Noe project

**Publishing is off in the server.** Repository work must never run inside the Noe coordination server, and the bot has no other machine to work on yet. `/data/auto-deploy.json` has no effect until that exists. A person commits and pushes the bot's edits.

The rest of this section describes the publishing code for when it runs on a separate machine. In an owner's **Build** turn the bot publishes by itself:

1. Each thread, including every worker, edits its own Git worktree under `/data/worktrees/agents/<thread ID>`. It starts from the latest `main`, so threads work at the same time and never see each other's unfinished files.
2. `repo_publish` commits all edits of the thread with the bot's message, applies them on top of the latest `main` and pushes. If someone else pushed first, it fetches and tries again. It never force-pushes. Edits that remain when the turn succeeds are published too.
3. If `main` changed the same lines, the edits move onto the latest `main` with conflict markers. The bot resolves them and publishes again.
4. `repo_status` shows unpublished edits, the CI result with compiler errors and failed tests, and the `deploy/alpha` status. With `wait` it returns after CI and the deployment have finished. CI results come from the public GitHub API, without a token.

A deployment restarts Noe. A turn that was running goes back to the queue and continues from its journal in the new process. A published revision is live when `/_noe/version` matches its first 12 characters and `/_noe/readyz` returns 200.

The bot has no build or test tool. CI is the check, and only a commit that passes CI is deployed. A commit that fails CI stays on `main` until the bot or a person fixes it.

The installation opts in through `/data/auto-deploy.json`. The service account must own this file and have read access. Keep credentials out of this file and use a repository-specific deploy key with a pinned SSH host.

```json
{
  "workspace": "<workspace ID>",
  "project": "<project ID>",
  "checkout": "/data/repos/Noe",
  "origin": "<exact origin fetch URL>",
  "pushOrigin": "<exact origin push URL>"
}
```

Noe checks the workspace, project, actor and remotes before each publication. Plan turns, failed turns and collaborators never publish. Protected paths, such as `.github/workflows/**` and `docker/**`, and edits that contain a workspace credential are refused. The state of the shared checkout does not matter.

A worktree is removed after its work is on `main`. Unpublished work stays there, and the thread's next turn continues with it. Remove the configuration file to disable publication for future runs.

## Rollback

Pin the previous known-good Harbor `@sha256:...` digest in HomeLab and re-run `python3 scripts/tofu-on-alpha.py`. The `/data` SQLite volume is preserved across image swaps; `/_noe/version` updates immediately and clients auto-refresh to the rolled-back build.
