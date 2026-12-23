# Deploy Noe

Beta, a Mac mini, runs Noe as three Linux containers with Apple's `container`. A push to `main` is live in under a
minute. Nothing else is needed: no image, no CI and no command.

| Container | What it does | What it keeps |
|---|---|---|
| `noe-builder` | Looks at `main` every 4 seconds and builds both programs for a new commit | Volume `noe-build`: the checkout and the compiler's store |
| `noe-brain` | Runs the brain, with Caddy in front of it and as its way to TerraScale and the push services | Volume `noe-brain`: the journal of writes that TerraScale does not have yet |
| `noe-bots` | Runs the bot server: an agent with the provider programs. Models work here with full permission | Volume `noe-bots`: the repositories of the bots, their home folder and the sign-ins |

They share only the folder `~/noe/releases`, which the brain and the bots can read and not write. The bots never see the
secrets of the brain.

## What happens after a push

1. The builder makes `releases/<commit>` and then writes the commit into `releases/current`. If a program does not
   compile, it says so in its log and nothing changes.
2. The brain copies the release, ends the old version and starts the new one. Caddy holds requests during that second.
   If the new version does not answer within 30 seconds, the old one starts again.
3. The brain asks the bot server to update as soon as nothing runs there, so a deployment never ends a turn.

CI runs beside it. It checks the code, runs the journey and publishes the agents for the other servers, which update
themselves the same way. Because beta does not wait for CI, run the journey before you push.

## Look at it

```sh
ssh beta '/usr/local/bin/container logs --follow noe-builder'   # or noe-brain, noe-bots
ssh beta 'cat noe/releases/current'
curl https://noe.mariogk.com/_noe/version
```

To go back, revert the commit and push. To go back at once, write an older commit from `releases/` into
`releases/current`; the builder goes on with the next push.

## Rehearse on the real machines

`NOE_STAGE=delta journey/run.sh bots` clicks through the bots with a second brain and a second bot server on beta and a
second agent on delta, against its own database. `gamma` works the same way, also at the same time. It uses the release
that is live and the sign-ins of these machines, and removes everything at the end. Only `bots` and `missions` make
sense here: the other parts look into files of the programs.

## Set up a Mac

`~/noe` holds what is not in Git, readable only by its owner:

- `settings`: `NOE_ORIGIN`, `NOE_OWNER` (the email address of the TerraScale account that owns this Noe; without it only
  people on the list can enter), `NOE_LISTEN` (address and port for the proxy in front) and `NOE_BRAIN` (the same
  place as an address for the bots, because containers cannot reach each other on macOS 15).
- `secrets/brain`: `terrascale` (the API key), `oauth` (`{"client_id":"...","client_secret":"..."}`), `age` (the
  identity that encrypts the secrets of Noe; keep a copy, without it they are lost) and
  `servers`: one line for each server that the brain knows from the start, such as `bots Bots TOKEN` or
  `workers Delta TOKEN`. More servers can be added on the page Servers.
- `secrets/bots`: `bots-token`, the token of the line with `bots`: 64 random hexadecimal digits. Optionally
  `env`, with keys for the providers. Claude Code uses the gateway of HomeLab: `ANTHROPIC_BASE_URL` and
  `ANTHROPIC_AUTH_TOKEN`.

Copy `deploy/` to `~/noe/image`, then:

```sh
cd ~/noe/image
for t in builder brain bots; do container build --platform linux/arm64 --target $t -t noe-$t -f Containerfile .; done
for v in noe-build noe-brain noe-bots; do container volume create $v; done
./up.sh
```

After a change in `deploy/`, copy it again, build the image and replace the container, for example with `./up.sh brain`. The
brain reaches GitHub through its own Caddy (`NOE_GITHUB_URL`), for the questions with the secret `GITHUB_TOKEN`; webhooks
work without that. The label `homelab.autostart=true` starts them after
a restart of the Mac. The proxy on alpha sends `noe.mariogk.com` to `NOE_LISTEN`.

Sign the other providers in on the page Servers.

Notifications need nothing else: the brain makes their key at the first start, with `openssl` and the key in `age`. They
reach phones through `127.0.0.1:8792` of Caddy, which only leads to the push services of Google, Mozilla, Apple and
Microsoft. `NOE_ORIGIN` must be the HTTPS address, because the push services get it as the contact of this Noe.

The image of the bots has Chromium. After a change in `deploy/Containerfile`, copy `deploy/` again, build the image and run
`./up.sh bots`. Until then the agent downloads its own Chromium, which lacks the libraries that it needs there.

## Install an agent

For servers other than beta. Use a dedicated account.
Install Git, curl, a SHA-256 tool and the provider CLIs. For HTTPS the script brings
its own Caddy, which uses loopback port 8791. Use plain HTTP only over
a private encrypted link. No Blood installation is needed.

```sh
bash install/agent.sh --brain https://noe.mariogk.com < /private/noe-token
```

The brain knows from the token whether a server runs bots or workers. Alternatively pass `--token-file PATH`.
Pin a release with `--version FULL_SHA`. Linux uses systemd user services
(`journalctl --user -u noe-agent`). Enable lingering for unattended startup.

For the browser of the threads the agent uses `chromium` or Google Chrome on `PATH`, or the one in the folder of
Playwright. Without one it downloads a pinned build of about 120 MB, and checks its SHA-256, when a thread first needs it.
That takes `unzip`, `bsdtar` or `python3`, and the libraries of Chromium on the machine: installing the package `chromium`
is the easy way. `NOE_BROWSER_PROGRAM` names another program. Chromium needs user namespaces for its sandbox. Where the
machine itself is the border, such as a sandbox or container, `NOE_BROWSER_SANDBOX=optional` lets it run without.

When nothing runs on a server that has an older version than the brain, the
brain asks it to update. The agent writes the wanted commit to
`NOE_UPDATE_FILE` and ends. The service then checks the checksum of the release,
tries the program and keeps it when it is alive after 10 seconds. Otherwise the
old version starts again, and the brain asks again after ten minutes.
