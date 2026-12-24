# Deploy Ichor

Beta, a Mac mini, runs Ichor as four Linux containers with Apple's `container`. A push to `main` is live about
five minutes later. Nothing else is needed: no image and no command.

| Container | What it does | What it keeps |
|---|---|---|
| `ichor-builder` | Looks at `main` every 5 seconds and downloads the finished release of a new commit from GitHub | Nothing |
| `ichor-brain` | Runs the brain, with Caddy in front of it and as its way to TerraScale and the push services | Volume `ichor-brain`: the journal of writes that TerraScale does not have yet |
| `ichor-accounts` | Keeps the accounts of Claude, Codex and Antigravity, with one CLIProxyAPI for each workspace. Everything that a turn asks Claude or Codex goes through it | Volume `ichor-accounts`: the sign-ins |
| `ichor-bots` | Runs the bot server: an agent with the provider programs. Models work here with full permission | Volume `ichor-bots`: the repositories of the bots, their home folder and the sign-ins |

The builder, the brain and the bots share only the folder `~/ichor/releases`, which the last two can read and not write. The bots never see the
secrets of the brain.

## What happens after a push

1. The job `brain` in `.github/workflows/ci.yml` builds both programs on an arm64 machine of GitHub and publishes them with the
   web files as the release `brain-<commit>`. The brain needs 7.5 GB of memory to build, which beta does not have. If a program
   does not compile, there is no release and nothing changes. The builder waits for the release, checks its SHA-256, makes
   `releases/<commit>` and then writes the commit into `releases/current`.
2. The brain copies the release, ends the old version and starts the new one. Caddy holds requests during that second.
   If the new version does not answer within 30 seconds, the old one starts again.
3. The brain asks the bot server to update as soon as nothing runs there, so a deployment never ends a turn.

The other jobs of CI run beside it. They check the code and publish the agents for the other servers as the release
`agent-<commit>`, which update themselves the same way. GitHub has no key for the journey, so it does not run there. Because beta
waits for none of these jobs, run the journey before you push.

When the job `release` is stuck, publish the agents by hand: download the artifacts `agent-ubuntu-24.04` and
`agent-ubuntu-24.04-arm` of the run, write `SHA256SUMS` over the files `ichor-*`, and run the `gh release create` of that job.

## Look at it

```sh
ssh beta '/usr/local/bin/container logs --follow ichor-builder'   # or ichor-brain, ichor-bots
ssh beta 'cat ichor/releases/current'
curl https://ichor.mariogk.com/_ichor/version
```

To go back, revert the commit and push. To go back at once, write an older commit from `releases/` into
`releases/current`; the builder goes on with the next push.

## Rehearse on the real machines

`ICHOR_STAGE=delta journey/run.sh bots` clicks through the bots with a second brain and a second bot server on beta and a
second agent on delta, against its own database. `gamma` works the same way, also at the same time. It uses the release
that is live and the sign-ins of these machines, and removes everything at the end. Only `bots` and `missions` make
sense here: the other parts look into files of the programs.

## Set up a Mac

`~/ichor` holds what is not in Git, readable only by its owner:

- `settings`: `ICHOR_ORIGIN`, `ICHOR_OWNER` (the email address of the TerraScale account that owns this Ichor; without it only
  people on the list can enter), `ICHOR_LISTEN` (address and port for the proxy in front) and `ICHOR_BRAIN` (the same
  place as an address for the bots, because containers cannot reach each other on macOS 15). `ICHOR_ACCOUNTS` is the
  address and port of the accounts, such as `10.10.10.106:18320`. Without it Ichor has no accounts of its own, and every
  server uses what it is signed in to itself. `ICHOR_PORTS` is optional, see [below](#addresses-for-the-ports-of-threads).
  `ICHOR_DATABASE` is optional too: the database at TerraScale, `main` without it.
- `secrets/brain`: `terrascale` (the API key), `oauth` (`{"client_id":"...","client_secret":"..."}`), `age` (the
  identity that encrypts the secrets of Ichor; keep a copy, without it they are lost) and
  `servers`: one line for each server that the brain knows from the start, such as `bots Bots TOKEN` or
  `workers Delta TOKEN`. More servers can be added on the page Servers.
- `secrets/accounts`: `key`, 64 random hexadecimal digits (`openssl rand -hex 32`). The brain needs the same file as
  `secrets/brain/accounts`. All keys between the brain and the accounts are made from it.
- `secrets/bots`, or `secrets/bots-<name>` for [one of several](#one-server-for-each-workspace): `bots-token`, the token of the line with `bots`: 64 random hexadecimal digits. Optionally
  `env`, with keys for the providers. Claude Code uses the gateway of HomeLab: `ANTHROPIC_BASE_URL` and
  `ANTHROPIC_AUTH_TOKEN`.

Copy `deploy/` to `~/ichor/image`, then:

```sh
cd ~/ichor/image
for t in builder accounts brain bots; do container build --platform linux/arm64 --target $t -t ichor-$t -f Containerfile .; done
for v in ichor-accounts ichor-brain ichor-bots; do container volume create $v; done
./up.sh
```

After a change in `deploy/`, copy it again, build the image and replace the container, for example with `./up.sh brain`. The
brain reaches GitHub through its own Caddy (`ICHOR_GITHUB_URL`), for the questions with the secret `GITHUB_TOKEN`; webhooks
work without that. The label `homelab.autostart=true` starts them after
a restart of the Mac. The proxy on alpha sends `ichor.mariogk.com` to `ICHOR_LISTEN`.

Then sign in on the page Settings, Accounts. A server can still be signed in itself on the page Servers.

## Signing in, and the key of the vault

- `podman exec -u ichor -e ICHOR_DATA=/data ichor-brain /run/ichor/$(podman exec ichor-brain cat /releases/current)/ichor-brain link` prints a link that
  signs the owner in once. Use it when TerraScale does not answer, or for the first sign-in.
- The key in `secrets/brain/age` is the first one. When somebody changes it in Settings, Secrets, the new key is
  `/data/vault/key` and the file on the host is not used any more. **Copy `/data/vault/key` to a safe place after a change**:
  without it no value of the vault can be read again.
- Another address, for example inside a tailnet: `tailscale serve --bg --https=443 http://127.0.0.1:8080` on the machine
  gives the brain an HTTPS name. Add that name in Settings, Devices, Addresses for links. `tailscale serve --https=443 off`
  takes it back. Signing in with TerraScale leads to `ICHOR_ORIGIN`, so sign in there with a link.

## Accounts

`deploy/accounts.sh` asks the brain every two seconds which workspaces there are (`/agent/pools`) and runs one CLIProxyAPI
for each. Its own process, folder, port and key are the simplest border that is certain: the program has no notion of a
workspace, and any of its accounts serves any of its keys. One process takes about 80 MB.

A turn never sees a key. Claude Code and Codex send their requests to `<brain>/model/v1` with the token of the turn, also
from outside through the public address. Caddy in front of the brain asks it at `/agent/model` who that is, gets the port and
the key of the right workspace, and sends the request there. So the brain carries no traffic, and a token is worth nothing
when its turn is over. The proxy on alpha has to pass `/model/*` on without buffering and without a short time limit.

- The brain signs in with version 8 of the management API. For Antigravity that matters: only there it uses the Google client
  of `agy`, which can then renew the sign-in. A sign-in made in another way works for one hour in a turn.
- `agy` cannot use another address, because the accounts do not speak its protocol. It gets the sign-in for the turn, in a
  folder of the thread that only the agent can read, and the agent deletes it afterwards.
- With an empty list of keys CLIProxyAPI answers everybody. The script therefore always writes one. Never remove it.
- To update it, change the version and both checksums in `deploy/Containerfile` and `journey/run.sh`, then
  `./up.sh accounts`. Turns that run at that moment lose their connection and try again.

Notifications need nothing else: the brain makes their key at the first start, with `openssl` and the key in `age`. They
reach phones through `127.0.0.1:8792` of Caddy, which only leads to the push services of Google, Mozilla, Apple and
Microsoft. `ICHOR_ORIGIN` must be the HTTPS address, because the push services get it as the contact of this Ichor.

The image of the bots has Chromium. After a change in `deploy/Containerfile`, copy `deploy/` again, build the image and run
`./up.sh bots`. Until then the agent downloads its own Chromium, which lacks the libraries that it needs there.

## Addresses for the ports of threads

A dev server on a worker gets an address of its own, such as `https://5173-0190aaaa.apps.example.com`, for every browser
of a signed-in person. Without `ICHOR_PORTS` the page Forwarded ports says that this Ichor has no domain for them, and
nothing listens. To switch it on:

1. Reserve a wildcard such as `*.ichor-apps.example.com` for worker programs. Prefer a separate registered domain from
   the one serving Ichor. Keep the wildcard separate from the main site, accounts, and public ingress. See
   [architecture.md](architecture.md#the-ports-of-a-thread).
2. Add a DNS record for the star, to the same address as the one of Ichor.
3. Give the proxy on alpha a certificate for the star. Certificate authorities only give one after a DNS challenge, so
   Caddy there needs the plugin of the DNS service. It sends these names to `ICHOR_LISTEN`, as for Ichor itself, and has to keep
   `Host`, pass WebSockets on, not buffer, and not cut long answers:

   ```caddyfile
   *.ichor-apps.example.com {
   	tls {
   		dns cloudflare {env.CLOUDFLARE_API_TOKEN}
   	}
   	reverse_proxy 10.10.10.106:8080 {
   		flush_interval -1
   		transport http {
   			keepalive off
   		}
   	}
   }
   ```

   `keepalive off` is not needed for safety, because the gate ends every connection itself.
4. Put `ICHOR_PORTS='https://*.ichor-apps.example.com'` into `~/ichor/settings`.
5. Copy `deploy/` to `~/ichor/image`, build the image of the brain, and run `./up.sh brain`.

The workers need nothing: their agents open the lines to the brain, on the way that they use already. An agent outside of
Tailscale reaches it through the proxy on alpha, which has to pass on `/agent/line`, a connection that changes its protocol
to `ichor-line`.

## Machines that Ichor makes itself

Ichor can start workers at Agent 37 when the own servers have enough to do, see
[install/agent37.md](../install/agent37.md). The key is set in Settings. The way there is `deploy/agent37.caddy`, which
is part of the image of the brain: after a change in it run `./up.sh brain` with a new image.

## Connect Cloudflare Artifacts

Once Ichor is live, the owner connects Artifacts in the browser. The namespace `ichor` exists already and is empty. The token for it can do
nothing at Cloudflare but Artifacts. On gamma it lies in `~/.config/ichor-artifacts/token`, and the account ID beside it in
`~/.config/ichor-artifacts/account`. Only the user of that machine can read both files.

1. Switch to the workspace that gets the connection. Each workspace has a connection of its own.
2. Open **Settings → Source control → Open Cloudflare Artifacts**.
3. Paste the account ID and the API token, then choose **Check and connect**. Ichor asks Cloudflare first and then keeps the token
   encrypted in its vault. A token that was made just now can take a minute to work.
4. Under **Namespaces** choose `ichor`.
5. Under **Create repository** enter a name and choose **Create repository**. The namespace is filled in after step 4.
6. Choose what to do with the repository: **Publish a project** for a project without a remote, **Clone as a project** for a repository with files, or
   **Store the God’s repository** for the files, the memory and the history of the God. The last one needs an empty repository, and is pushed after every change.
7. When every workspace that needs it is connected, delete `~/.config/ichor-artifacts/token` and `~/.config/ichor-artifacts/header` on gamma.

**Disconnect** on the same page removes the token from the vault and keeps the repositories. To make the token worthless everywhere, delete
"Ichor - Artifacts only" at Cloudflare under My Profile → API Tokens.

**Price** (December 2026): the account has Workers Paid, which includes 10,000 operations and 1 GB for each month. After that 1,000 operations cost
$0.15 and 1 GB costs $0.50 a month. A clone, fetch, push, creation or deletion is one operation, and five new Git tokens are one more. Cloudflare has announced
a price for repositories, $0.01 for each one after the first 100,000 in a month. One repository holds at most 1 GB, one push 64 MiB and one file 32 MiB.

## Install an agent

In **Settings → Servers → Add server**, name the Linux machine and choose bots or workers.
If Ichor cannot reach the new machine, copy the private installation line to it once. The agent
needs Git, Bash, curl and a SHA-256 tool. For HTTPS it uses Caddy on loopback port 8791.
Use plain HTTP only over a private encrypted link.

**Let the machine ask instead** gives a line without a secret. Compare the code on the machine
with the request in Ichor, or paste the machine key fingerprint to pair it. Reject any request you
do not recognize.

Open a server to see its log, restart it, repair it or remove it. **Ways to Ichor** lets you test
and order alternative addresses. **Settings → Updates** shows installed versions and the
controls for managed services. The Linux agent uses a systemd user service when available.
Without a user service manager, the installer starts a background supervisor that lasts until shutdown.

For the browser of the threads the agent uses `chromium` or Google Chrome on `PATH`, or the one in the folder of
Playwright. Without one it downloads a pinned build of about 120 MB, and checks its SHA-256, when a thread first needs it.
That takes `unzip`, `bsdtar` or `python3`, and the libraries of Chromium on the machine: installing the package `chromium`
is the easy way. `ICHOR_BROWSER_PROGRAM` names another program. Chromium needs user namespaces for its sandbox. Where the
machine itself is the border, such as a sandbox or container, `ICHOR_BROWSER_SANDBOX=optional` lets it run without.

Under **Settings → Updates**, the owner can check release notes, review offline machines and copy the install command. Managed Linux services can prepare a verified release in advance. Automatic downloads skip metered or unknown networks. Choose **Update now** to install it. Other release agents follow the brain when idle. An agent waits for provider installations and service operations before restarting.

The agent writes the wanted commit to
`ICHOR_UPDATE_FILE` and ends. The service then checks the checksum of the release,
tries the program and keeps it when it is alive after 10 seconds. Otherwise the
old version starts again, and the brain asks again after ten minutes.

The stable feed is `releases/current`. Installations with a separately published `releases/nightly` can also switch tracks from Updates. Both pointers name complete read-only release directories. Switching requires `ichor-brain`, `ichor-agent`, `web/` and a matching `data-format` marker (`ichor-docs-v1`). Only publish that marker for builds that can read the same stored documents. The switch waits for the journal and any backup. Ichor adds defaults for new fields and does not run an in-place database migration.

## One server for each workspace

Work of all workspaces on one server is **not separated**: every model has full rights as the system user of the agent, so
it can read the files, the sign-ins and the running programs of the other workspaces there. Where that matters, give each
workspace a server of its own. Several of them can be on one machine, in one of two ways:

| | Container | System user |
|---|---|---|
| Files, programs, `/tmp` | Separate | Separate, with the settings below |
| Ports of dev servers on `127.0.0.1` | Separate | **Shared**: another workspace on the machine can open them |
| Root for the models | Yes, only inside | No |
| Restart of the machine | By itself, after the two commands below | By itself |

Then limit both in Ichor. Without that a server takes the work of all workspaces:

1. **Settings → Servers → Add server**: one server for each workspace, such as `acme`. Choose **Gods**, and under **Works
   for** the workspace. Copy its token. Ichor then refuses all other work there: turns, terminals, files, secrets, accounts,
   moved threads and copies.
2. Install the agent in one of the two ways.
3. For a server that is there already, open it, tick its workspace under **Workspaces** and save.
4. **Settings → Workspaces →** the workspace shows its servers, with **Only this workspace** or **Shared with**.

A God that lives on a shared server moves with all its conversations, its files and its memory: open its chat, then **Continue
on another server** in the menu. Threads of its party move in the same way. Until the new server has everything, the God
belongs to the old one, so a move can be stopped or fail at any moment. Then the old server deletes the files. It keeps the
copies of the conversations that Codex, Antigravity and OpenCode write into the home folder themselves, such as
`~/.codex/sessions`: delete them there when the workspace should leave nothing behind.

Every model can read the keys in `env` of its own server. So give each server keys of its own there, or none: a key that is
in the `env` of two servers is shared by both workspaces. A server that works for only one workspace lends it what it is signed in to.

### In a container

On Linux with Podman, without root. `acme` is the name of the workspace here. Every container has its own volume, its own
token and its own network.

```sh
name=acme
mkdir -p ~/ichor/secrets/bots-$name ~/ichor/image && chmod 700 ~/ichor ~/ichor/secrets
cp -r deploy/. ~/ichor/image/
(umask 077; cat > ~/ichor/secrets/bots-$name/bots-token)   # paste the token, then Ctrl+D
cat > ~/ichor/settings <<'END'
ICHOR_CONTAINER=podman
ICHOR_BRAIN=https://ichor.example.com
ICHOR_BOTS="bots:acme"
ICHOR_BOTS_CPUS=4
ICHOR_BOTS_MEMORY=4G
END
podman build --target bots -t ichor-bots -f ~/ichor/image/Containerfile ~/ichor/image
~/ichor/image/up.sh bots:$name
podman logs --follow ichor-bots-$name
```

With the name of a server behind it, a setting is only for that one: `ICHOR_BOTS_MEMORY_acme=8G`, and the same for
`ICHOR_BOTS_CPUS`, `ICHOR_BOTS_IMAGE` and `ICHOR_BOTS_RUN` (more options for `podman run`). The image `ichor-workshop`
(`--target workshop`) has Blood and a C compiler too, so a server with it can build and test Ichor itself.

Building the image takes some minutes. The log of the agent itself is on the page of the server in Ichor.

For the next workspace write its token into `secrets/bots-<name>/bots-token`, add `bots:<name>` to `ICHOR_BOTS`, and run
`up.sh bots:<name>`. The agent installs itself from Ichor and updates itself. To start all these containers with the machine, once:

```sh
sudo loginctl enable-linger "$USER"
systemctl --user enable podman-restart.service
```

On the Mac it is the same `up.sh bots:<name>`, without `ICHOR_CONTAINER`: the containers use the releases of the builder. Remove one
with `podman rm -f ichor-bots-<name>`. Its files stay in the volume until `podman volume rm ichor-bots-<name>`.

Sign in to the providers on the page of the server, or give the workspace accounts in **Settings → Accounts**.

### As a system user

As root, once for each workspace. The agent of a user sees neither the files nor the programs of the other users: the home
folder is closed, and `ProtectProc` and `PrivateTmp` hide the processes and `/tmp` of the others. systemd has to be the
service manager.

```sh
name=acme
user=ichor-$name
sudo useradd --create-home --shell /bin/bash "$user"
sudo chmod 700 "/home/$user"
sudo mkdir -p "/etc/systemd/system/user@$(id -u "$user").service.d"
printf '[Service]\nProtectProc=invisible\nPrivateTmp=yes\n' | sudo tee "/etc/systemd/system/user@$(id -u "$user").service.d/ichor.conf"
sudo systemctl daemon-reload
sudo loginctl enable-linger "$user"
sudo -iu "$user" bash -c 'umask 077; cat > ~/token'          # paste the token, then Ctrl+D
sudo -iu "$user" bash -c 'curl -fsSL https://ichor.example.com/web/agent.sh | bash -s -- --brain https://ichor.example.com --token-file ~/token && rm ~/token'
```

The token is in a file, because everybody on a machine can read the command line of a program. Each agent finds free ports
for its door to Ichor and keeps them in `~/.local/share/ichor-agent/port`. Look at one, and take it away again:

```sh
sudo -iu "$user" .local/share/ichor-agent/service --service status
sudo -iu "$user" .local/share/ichor-agent/service --remove
```

The programs of the providers have to be on the `PATH` of all users, or in `~/.local/bin` of each.

When the machine asks instead (`--for you@example.com`), give it a name with `--name acme`: all agents on a machine have the
same host name.

## Recovery and diagnostics

1. In **Settings → Backups**, create a snapshot, download it and verify it. Keep the vault identity separately. Database pages and the manifest are encrypted with age. Repository and attachment archives are separate: the worker encrypts them using only the public recipient.
2. Choose **Rehearse** to restore and read back every page in a fresh database, then delete that database. **Restore** keeps the new database in quarantine. Neither operation replaces the running database or dispatches work from a restored queue.
3. **Settings → Storage** shows the JSON size at the last snapshot, current brain memory and the space used by older encrypted backups. Removal verifies the newest copy and preserves the latest two. TerraScale manages physical compaction.

Usage counts and scrubbed client errors stay inside Ichor. OpenTelemetry export starts only after the owner enters and saves a destination for that agent and signal, then restarts the exporter. Testing sends an empty request. Clearing the field and saving stops export. A configured environment endpoint restricts the address; headers stay with the agent. Use HTTPS outside a trusted private network.
