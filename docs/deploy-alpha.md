# Deploying `noe-brain` to `alpha`

Fast, layer-cached OCI builds and incremental deploys for `noe-brain` on HomeLab host **`alpha`** (`10.10.10.7`), served over Tailscale Serve at `https://alpha.tail057f.ts.net:18410`.

## Architecture & Layer Caching

[`docker/noe-brain.Containerfile`](../docker/noe-brain.Containerfile) uses a multi-stage Buildah/Docker-compatible build tuned for sub-minute code-only iterations:

1. **Layer 1 (NuGet restore cache):** Copies only `global.json`, `Directory.Build.props`, `Directory.Packages.props`, `Noe.slnx`, and every `src/**/*.csproj`, then runs:
   ```bash
   dotnet restore src/Noe.Host/Noe.Host.csproj -r linux-x64
   ```
   Code-only edits (`*.cs`, `*.razor`, `*.css`, `*.js`) hit this cached layer and skip NuGet restore completely.
2. **Layer 2 (ReadyToRun publish):** Copies `src/` and runs `dotnet publish src/Noe.Host/Noe.Host.csproj -c Release -r linux-x64 --no-restore --no-self-contained -p:PublishReadyToRun=true -p:NoeBuildVersion="${NOE_BUILD_VERSION}" -o /app/publish`. `docker/package-worker.sh` then packs the build output as the portable worker package for connected servers, `/app/worker/noe-worker.tar.gz`.
3. **Provider CLIs.** A separate build stage fetches and verifies the official Codex executable. The public image omits the Claude Code binary. If no host executable is mounted, **Sign in with Claude** downloads the pinned official release into the private server volume and checks its SHA-256 before installation. The initial sign-in needs HTTPS access to Anthropic and enough disk space for the binary. The image contains no provider accounts. See [workspace setup](quickstart-homelab.md#connect-a-workspace-model).
4. **Base and runtime stages:** The base holds everything that does not depend on the commit. The runtime stage adds the application and its version, and must not use `RUN`. Lean `aspnet:11.0.0-resolute` image with `git`, `ca-certificates`, and `curl`, running as non-root `noe` (`UID=1654`, `GID=1654` to match the HomeLab Incus idmap convention). Probes `http://127.0.0.1:8080/_noe/livez` and launches:
   ```bash
   /app/noe up --bind 0.0.0.0 --port 8080 --data-dir /data
   ```

### How CI stays fast

A commit on `main` should be live in under two minutes. GitHub runs `checks`, `test`, `analyze` and `build` at the same time, and commits never queue behind each other.

- **Saved build output.** The .NET jobs restore `artifacts/` from an earlier commit ([`.github/actions/prepare-dotnet`](../.github/actions/prepare-dotnet/action.yml)). A checkout makes every file look new to MSBuild, so [`scripts/build-cache.py`](../scripts/build-cache.py) compares contents and gives unchanged files an old date. Only changed projects and the projects that use them compile again.
- **Saved packages.** `dotnet restore` only runs when a project, a package version or the SDK changed.
- **One project carries the version.** Set it with `-p:NoeBuildVersion`. `InformationalVersion`, or a commit ID from Git, would recompile every project for each commit.
- **One compilation per job.** The worker package comes from the build output of the host, before it is precompiled for Linux. `Noe.Host` is built as `AnyCPU` for this, because servers with ARM processors run the same file.
- **No runtime profiling.** `DOTNET_TieredPGO=0` stops .NET from collecting profiles of the compiler and the test hosts. They end before a profile pays off, and a large build takes about a third less time.
- **Analyzers run on their own.** They take a third of the compile time. `analyze` reports their findings, but a deployment does not wait for it.
- **Image without Docker.** `ghcr.io/mariogk/noe-brain:base-<week>-<hash of docker/>` holds the system packages, Codex and all runtime settings. CI builds it when it is missing. For each commit [`scripts/push-image.py`](../scripts/push-image.py) adds the application to it inside the registry, in layers that are split by how often they change. A layer without changes is not uploaded again.
- **Tests do not wait for timers.** The longest test decides how long a deployment takes. Test classes run at the same time, so split a long class. Shorten an interval with a setting, such as `node.recovery_interval_seconds`, instead of waiting for it.
- **Weekly fresh start.** The week number is part of the names of the output and the base image, so stale output and old packages last a week at most. A run early on Monday prepares the new week. A change to `build-cache.py`, the action, `global.json` or `Directory.Build.props` also starts afresh. The first run after such a change, or after a change to a project most others use, takes longer.

### How a rollout stays fast

The deployer on alpha rolls a commit once `checks` and `test` have passed and its image exists. Most images differ from the running one only in the application. The deployer unpacks such an application to `/opt/noe/releases/<commit>` in the running container while the tests still run. Then it points `current` at it and restarts the container, which takes seconds. [`docker/brain-entrypoint.sh`](../docker/brain-entrypoint.sh) starts that release, and the version comes from its `build-version` file.

A new base image or new runtime settings rebuild the container, which takes about a minute longer. So does a rollback. The label `io.noe.app-layers` tells the deployer which layers hold the application, so a commit must not put anything outside `/app` into them.

If a commit takes longer than two minutes, find the part that was slow:

1. Compare the start of its CI run with the end of `checks`, `test` and `build`. The last of them decides when the rollout can start.
2. Compare that with the time of the commit status `deploy/alpha`. The rollout itself should take a few seconds.
3. On alpha, `journalctl -u homelab-deployer` says whether the application was unpacked next to the running one or the container needed a rebuild.

### Build Arguments

| Arg | Default | Purpose |
|---|---|---|
| `SDK_IMAGE` | `registry.mariogk.com/mcr/dotnet/sdk:11.0.100-resolute` | Harbor-mirrored .NET 11 SDK |
| `RUNTIME_IMAGE` | `registry.mariogk.com/mcr/dotnet/aspnet:11.0.0-resolute` | Harbor-mirrored ASP.NET 11 runtime |
| `NOE_BUILD_VERSION` | `dev` | Stamped into the host's `InformationalVersion` and runtime `ENV NOE_BUILD_VERSION` |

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

## Public address

`https://noe.mariogk.com` goes through a proxy on `alpha` that forwards only the paths on its list, [`ops/caddy-edge/Caddyfile`](https://github.com/MarioGK/HomeLab/blob/main/ops/caddy-edge/Caddyfile) in HomeLab, and answers 404 for all others. A page whose scripts are not on the list looks normal but ignores every click. The tailnet address has no list.

[`scripts/check-public-paths.py`](../scripts/check-public-paths.py) runs in the `checks` job of CI. It reads the pages, asset folders and requests of the web app from the source and asks the public address about each. If the proxy blocks one, `checks` fails and the commit is not deployed. Then:

1. Add the path to the `@noe` list in HomeLab and push it.
2. Install the file on `alpha` with `ops/caddy-edge/install.py`. A commit alone changes nothing.
3. Run the failed job again.

If a path must stay private, add it to `PRIVATE` in the script. If the public address does not answer within 20 seconds, the check only warns, because an unreachable address must not hold back a release. Between deployments, Gatus alerts when the public address stops serving the scripts (**Home / Noe Scripts**).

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

### Logs

- `/data/logs/noe-*.log` holds warnings, errors and the lifecycle of the host, turns and servers as JSON lines. It survives a deploy. Read it under **Settings → Logs** (instance administrator only), or with `GET /api/diagnostics/logs?all=true`, which also returns lifecycle entries.
- The folder holds at most 20 MB and 14 days. Change this with `Logging__File__MaxMegabytes` and `Logging__File__RetentionDays`.
- Request logging of ASP.NET is off. Turn it on with `Logging__LogLevel__Microsoft=Information`.

## Local Build Smoke Test

To test a local incremental Buildah or Docker build directly from the Noe repo root:

```bash
buildah bud --layers \
  -f docker/noe-brain.Containerfile \
  --build-arg NOE_BUILD_VERSION="$(git rev-parse --short HEAD)" \
  -t noe-brain:local .
```

## Publishing changes from the Noe project

Repository work must never run inside the Noe coordination server. A project that publishes itself has its Git clone, worktrees and push access on [the connected servers](#servers-that-run-the-work). The checkout on `noe-brain` is never changed for it. See [let a server publish a project](#let-a-server-publish-a-project).

In an owner's turn the bot publishes by itself, on one of those servers:

1. Each thread, including every worker, edits its own Git worktree under `~/.local/share/noe-worker/worktrees/<thread ID>` on the server. It starts from the latest `main`, so threads work at the same time and never see each other's unfinished files.
2. `repo_publish` commits all edits of the thread with the bot's message, applies them on top of the latest `main` and pushes. If someone else pushed first, it fetches and tries again. It never force-pushes. Edits that remain when the turn succeeds are published too.
3. If `main` changed the same lines, the edits move onto the latest `main` with conflict markers. The bot resolves them and publishes again.
4. `repo_status` shows unpublished edits, the CI result with compiler errors and failed tests, and the `deploy/alpha` status. With `wait` it returns after CI and the deployment have finished. CI results come from the public GitHub API, without a token. GitHub allows 60 such reads an hour for all programs behind one address, so a wait reads less often when few are left and continues after the reset if that is less than 30 minutes away.

A deployment restarts Noe. A turn that was running goes back to the queue and continues from its journal in the new process. A published revision is live when `/_noe/version` matches its first 12 characters and `/_noe/readyz` returns 200.

The bot can build and test with [shell commands](#shell-commands) before it publishes. CI tests each commit again, and only a commit that passes CI is deployed. A commit that fails CI stays on `main` until the bot or a person fixes it.

If the connection to the server is lost during a turn, the turn waits up to two minutes for the same server and continues with the same worktree. If the server stays away, the bot says so and the edits wait there for the next turn.

A thread with unpublished work stays on the server that holds it. If that server is not connected, the turn waits two minutes and then fails with a message that says so. Any other thread goes to the server with the most room. `noe-brain` remembers the server of each thread in `/data/agent-repositories`.

Noe checks the workspace, project, actor and remotes before each publication. Plan turns, failed turns and collaborators never publish. Protected paths, such as `.github/workflows/**` and `docker/**`, and edits that contain a workspace credential are refused. The state of the shared checkout does not matter.

A worktree is removed after its work is on `main`. Unpublished work stays there, and the thread's next turn continues with it. Remove the configuration file to disable publication for future runs.

### Let a server publish a project

Both sides must agree, so neither a server nor `noe-brain` can start publishing alone.

1. On `noe-brain`, name the project in `/data/auto-deploy.json`. Its other fields are ignored.

   ```json
   { "workspace": "<workspace ID>", "project": "<project ID>" }
   ```

2. On each [connected server](#add-a-server) that may publish it, write `~/.local/share/noe-worker/projects.json`. Keep credentials out of it.

   ```json
   [{ "workspace": "<workspace ID>", "project": "<project ID>", "origin": "https://github.com/MarioGK/Noe.git" }]
   ```

3. Restart the worker there, because it reports its projects when it connects. The first turn clones the repository to `~/.local/share/noe-worker/repos`.

The server pushes with the Git sign-in of its own account, and only to `origin`. While no server publishes the project, its turns fail instead of changing the checkout on `noe-brain`. The Files and Git panels show the server's clone of `main`. The side pane of a thread shows the changes in that thread's worktree, and its terminals start there.

### Shell commands

The bots of all projects and their workers can run any command with `bash` on a connected server. There is no sandbox. Commands have all rights of the account that runs the worker, and root if that account can use `sudo` without a password.

- **Who:** turns of a workspace owner, in build and in plan mode. This includes turns that a bot, a worker report or another project's bot starts for an owner. Turns of collaborators have no shell. Noe checks this again before each command.
- **Where:** in the project's checkout on the server that has it, or in the thread's worktree if the project publishes itself. The bot can name another connected server.
- **How long:** there is no time limit. The bot waits up to 10 minutes at a time, and the command goes on afterwards. It also goes on while Noe or the worker is updated, and runs only once. Restarting the worker service or the server ends it. Stopping a turn ends the commands that the turn started. On a Mac, a process that started its own session (`setsid`) stays.
- **What is kept:** agent threads and the audit log show each command and its outcome. The bot's own chat leaves them out. The whole output is in `~/.local/share/noe-worker/commands/<command ID>` on the server. It is deleted three days after the command ended. A command with more than 1 GB of output is ended.
- **Secrets:** a bot asks for a token with `user.secret`, and you enter it on a form in the chat. You can also add one in **Settings → Vault**, for one project or for the bots of all projects. The bot only knows the names. A command gets the values that it names as environment variables. Noe replaces them in the output that the bot sees, but the file with the whole output on the server keeps what the command printed.

The checks of `repo_publish` do not apply to commands. A command can read everything that the account can read, including its Git sign-in and the key of the worker, and it can change other programs on the server. Use an account of its own if that is too much.

An installation from before December 2026 blocks `sudo`. Copy `scripts/noe-worker.py` to the server and run its `install` command again. `systemctl --user show noe-worker -p NoNewPrivileges` then says `no`.

## Parallel workers

A project bot can start any number of workers per turn. Steps of a mission without prerequisites start together, and a step with prerequisites starts by itself once they are done. There is no worker, step or process limit to configure.

## Servers that run the work

The `noe-brain` container never runs work. It keeps the queue, journals and database, and a copy of the project files as data. Every model call, every file tool and command, and the Files, Git, Search and Terminal panels run on a connected server. See [where project files live](architecture.md#where-project-files-live). Without a connected server, work waits two minutes and then fails with a message that says so.

Noe places each call on the server with the most free memory and CPU. A server takes calls until its memory or processor is full. A thread keeps its server while there is room, and moves between two steps when another server has clearly more room. When a server disconnects, its running calls start again on another one. A project's files stay on one server. If that server is away for more than two minutes (`node.server_patience_seconds`), the project continues on another one from the copy on `noe-brain`, which is updated after every step that changes files.

### Attach a repository

Attach a repository in **Settings → Repositories** or with `noe repo attach <project> <alias> <address>`. Use its Git address. The first server that needs it clones it with the Git sign-in of its own account, so sign Git in on every server. A folder on `noe-brain` also works: it is copied to a server once, with uncommitted files, and never read or changed again. A new repository of an existing project is brought to the server at the next step.

### Add a server

1. Register and pair the server on the Fleet page. See `scripts/noe-fleet-report.py --init`.
2. Install Git, Python 3, the ASP.NET Core 11 runtime and the CLIs you use, `claude`, `codex` or `agy`. The CLIs do not need a sign-in there. Linux and macOS work.
3. Copy `scripts/noe-worker.py` to the server and run:
   ```bash
   python3 noe-worker.py install --url https://alpha.tail057f.ts.net:18410 --key-file ~/.config/noe/monitor.key
   ```

On Linux the program starts at boot as a systemd user service. On macOS it is a launchd agent, which macOS loads at boot only if the user signs in on the screen. After a restart of a Mac without a signed-in user, load it by hand: `launchctl bootstrap user/$(id -u) ~/Library/LaunchAgents/net.noe.worker.plist`. The same applies to the utilization reporter.

The program downloads the worker that matches the deployed Noe version from `/api/fleet/worker/package`. After a Noe update it starts the new version first, and the old one finishes its running calls for up to 30 minutes. While Noe restarts, a worker tries to connect about every two seconds. The program keeps the files of the two newest versions and of every version that still finishes a call.

Logs are in `journalctl --user -u noe-worker` or `~/Library/Logs/noe-worker.log`. Keep `projects`, `repos` and `worktrees` in `~/.local/share/noe-worker`: they hold the project files, also unpublished work. `projects/older` holds checkouts from before a project moved. Delete those by hand when you do not need them. `state` can be deleted while the worker is stopped.

**What a server receives.** A pairing key lets its machine run work for the workspace. The server gets all files of the projects that it works on, the conversation of the call, and an API key or a short-lived access token. Refresh tokens stay on `noe-brain`. Pair only machines you trust.

**Limits.** Large ignored files such as `node_modules` stay behind when a project moves to another server. A provider URL such as `http://localhost:11434` points to the server that runs the call.

### Extra servers from Agent 37

When work waits 15 seconds for room, Noe starts servers on Agent 37 with 4 cores and 16 GB each. It starts as many as the waiting work needs, at the same time. A server sleeps after 10 idle minutes and is deleted after 24 hours of sleep. Waiting work wakes sleeping servers first.

These servers have the same shell as the others. The account has `sudo` without a password, and Git, Python 3, a C compiler and common command-line tools are installed. Only a private repository needs more: the servers have no Git sign-in, so such a project gets its files from the copy on `noe-brain`. A command that still runs when a server goes to sleep ends.

Add the Agent 37 API key in **Settings**. The first use builds a private image from `/app/worker`, which takes a few minutes. `sandboxes.agent37.monthly_budget_usd` stops further starts when the month's budget is used up. The Fleet page shows why no server can be started.

A rollout that replaces the container while a turn is running does not end the turn. The new container continues it and publishes edits made before the restart. Give the container a stop period longer than `node.shutdown_timeout_seconds` (30 seconds by default) and an automatic restart policy. See [Agent Turns Across Restarts](architecture.md#agent-turns-across-restarts).

## Rollback

Pin the previous known-good Harbor `@sha256:...` digest in HomeLab and re-run `python3 scripts/tofu-on-alpha.py`. The `/data` SQLite volume is preserved across image swaps; `/_noe/version` updates immediately and clients auto-refresh to the rolled-back build.
