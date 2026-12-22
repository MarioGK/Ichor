# Deploying `noe-brain` to `alpha`

Fast, layer-cached OCI builds and incremental deploys for `noe-brain` on HomeLab host **`alpha`** (`10.10.10.7`), served over Tailscale Serve at `https://alpha.tail057f.ts.net:18410`.

## Architecture & Layer Caching

[`docker/noe-brain.Containerfile`](../docker/noe-brain.Containerfile) uses a multi-stage Buildah/Docker-compatible build tuned for sub-minute code-only iterations:

1. **Layer 1 (NuGet restore cache):** Copies only `global.json`, `Directory.Build.props`, `Directory.Packages.props`, `Noe.slnx`, `src/upstream/codealta/Directory.Build.{props,targets}`, and every `src/**/*.csproj` (including `src/upstream/codealta/**/*.csproj`), then runs:
   ```bash
   dotnet restore src/Noe.Host/Noe.Host.csproj -r linux-x64
   ```
   Code-only edits (`*.cs`, `*.razor`, `*.css`, `*.js`) hit this cached layer and skip NuGet restore completely.
2. **Layer 2 (ReadyToRun publish):** Copies `src/`. One stage publishes the portable worker package for connected servers to `/app/worker/noe-worker.tar.gz`. The other runs `dotnet publish src/Noe.Host/Noe.Host.csproj -c Release -r linux-x64 --no-restore --no-self-contained -p:PublishReadyToRun=true -p:InformationalVersion="${NOE_BUILD_VERSION}" -o /app/publish`.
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

In the Noe project, ask the project bot for a change in **Build** mode. The bot can keep plans in `@bot/plans/` outside the Git checkout. When the owner’s turn succeeds, Noe commits the repository files it wrote, pushes the commit to `main`, and reports the revision. The usual CI checks gate the Alpha rollout. A published revision is live when `/_noe/version` matches its first 12 characters and `/_noe/readyz` returns 200.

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

Every publishing turn edits its own Git worktree under `/data/worktrees/bot-turns/`, so the bot and its workers run at the same time. Noe orders only the short fetch and publish steps. When another worker published first, Noe replays the turn’s commit on top of the new `main`. If the two edits conflict, nothing is pushed and the reply names the worktree that keeps the commit. Noe removes a worktree once its edits are published. A later turn in the same thread finds the edits of an interrupted turn there.

The checkout must be clean, on `main`, and able to fast-forward to the remote. Otherwise turns edit the checkout directly and publication pauses. Noe checks the configured workspace, project, actor, remote and file contents before publishing. Plan mode and failed turns never publish. A paused publication keeps local work. If a push fails, the bot reports the saved commit so the operator can compare it with `origin/main` and resolve the difference without force-pushing. Remove the configuration file to disable publication for future runs.

## Parallel workers

A project bot can start any number of workers per turn. Steps of a mission without prerequisites start together, and a step with prerequisites starts by itself once they are done. There is no worker, step or process limit to configure.

## Servers that run the work

The `noe-brain` container never runs work. It keeps the queue, journals, database and Git checkouts. Every model call and every project file tool runs on a connected server. Without a connected server, work waits two minutes and then fails with a message that says so.

Noe places each call on the server with the most free memory and CPU. A server takes calls until its memory or processor is full. A thread keeps its server while there is room, and moves between two steps when another server has clearly more room. When a server disconnects, its running calls start again on another one. Files that a step changed are stored on `noe-brain` after every tool call, so a move loses nothing.

### Add a server

1. Register and pair the server on the Fleet page. See `scripts/noe-fleet-report.py --init`.
2. Install the ASP.NET Core 11 runtime and sign-in-free copies of the CLIs you use, `claude` or `codex`. Linux and macOS work.
3. Copy `scripts/noe-worker.py` to the server and run:
   ```bash
   python3 noe-worker.py install --url https://alpha.tail057f.ts.net:18410 --key-file ~/.config/noe/monitor.key
   ```

The program starts at boot as a systemd user service or a launchd agent. It downloads the worker that matches the deployed Noe version from `/api/fleet/worker/package`. After a Noe update it starts the new version first, and the old one finishes its running calls for up to 30 minutes.

Logs are in `journalctl --user -u noe-worker` or `~/Library/Logs/noe-worker.log`. Project copies are in `~/.local/share/noe-worker/state` and can be deleted while the worker is stopped.

**What a server receives.** A pairing key lets its machine run work for the workspace. The server gets the project files that Git does not ignore, the conversation of the call, and an API key or a short-lived access token. Refresh tokens stay on `noe-brain`. Pair only machines you trust.

**Limits.** Ignored files such as `.env` or `node_modules` are not copied, so agents cannot read them. A file over 4 MB is listed but not copied. A provider URL such as `http://localhost:11434` points to the server that runs the call. Antigravity sign-ins cannot be shared as a short-lived token, so models that use one do not run.

### Extra servers from Agent 37

When work waits 15 seconds for room, Noe starts servers on Agent 37 with 4 cores and 16 GB each. It starts as many as the waiting work needs, at the same time. A server sleeps after 10 idle minutes and is deleted after 24 hours of sleep. Waiting work wakes sleeping servers first.

Add the Agent 37 API key in **Settings**. The first use builds a private image from `/app/worker`, which takes a few minutes. `sandboxes.agent37.monthly_budget_usd` stops further starts when the month's budget is used up. The Fleet page shows why no server can be started.

## Rollback

Pin the previous known-good Harbor `@sha256:...` digest in HomeLab and re-run `python3 scripts/tofu-on-alpha.py`. The `/data` SQLite volume is preserved across image swaps; `/_noe/version` updates immediately and clients auto-refresh to the rolled-back build.
