# Deploy Noe

Alpha follows main. CI publishes `ghcr.io/mariogk/noe-brain:<full commit SHA>`.
The deployer waits for `checks`, `test` and `build`, allows 45 seconds to stop,
then polls `http://127.0.0.1:18410/_noe/readyz` for 180 seconds before rollback.
Agent releases run separately. The brain has no provider tools.

## Before the first roll

1. Set the Actions secret `TERRASCALE_KEY` for the journey. Without it the test
   job reports a skip and passes. The journey must honor `NOE_SKIP_MODELS=1`.
2. Deliver three files from HomeLab's encrypted secret store to
   `/etc/homelab/secrets/noe/` on Alpha. Use owner 1654:1654, directory 0700,
   files 0400. Put the raw TerraScale key in `terrascale`, the OAuth client ID
   and secret in `oauth` (one line: `{"client_id":"...","client_secret":"..."}`), and an age identity in `age`.
   Keep an encrypted backup of that identity. Losing it loses stored secrets.
3. Review [the HomeLab patch](../install/homelab.patch) against the final
   brain routes. It adds the read-only mount, public origin, static files and
   two agent endpoints. Confirm the sign-in callback and page routes before
   rollout. The old edge blocks `/oauth/*`. Retain old mounts for rollback.
4. Check readiness through Alpha loopback, then sign in and open a live page.
   The current empty brain entry point cannot pass readiness.

The image defaults to `NOE_DATA=/data`, `NOE_WEB=/app/web`, `NOE_DATABASE=main`
and the commit as `NOE_VERSION`. Override secret paths with
`NOE_TERRASCALE_KEY_FILE`, `NOE_OAUTH_FILE` and `NOE_AGE_KEY_FILE`.
Set `NOE_ORIGIN=https://noe.mariogk.com`. Caddy forwards port 8080 to
127.0.0.1:8081 and `NOE_TERRASCALE_URL=http://127.0.0.1:8790` to TerraScale.
Build on Ubuntu 24.04 x86-64 with Blood 0.0.19, Clang and Docker Buildx.

```sh
mkdir -p out
blood build brain.main -o out/noe-brain
scripts/image.sh "$(git rev-parse HEAD)"
```

## Install an agent

Use a dedicated account on beta for bots, or on a worker for workers.
Install Git, curl, a SHA-256 tool and the provider CLIs. For HTTPS install
Caddy 2 in PATH and reserve loopback port 8791. Use plain HTTP only over
a private encrypted link. No Blood installation is needed.

```sh
bash install/agent.sh --brain https://noe.mariogk.com --role workers < /private/noe-token
```

Use `--role bots` on beta. Alternatively pass `--token-file PATH`.
Pin a release with `--version FULL_SHA`. Linux uses systemd user services
(`journalctl --user -u noe-agent`). Enable lingering for unattended startup.
On macOS the LaunchAgent runs while the user is logged in
(`launchctl print gui/$UID/com.mariogk.noe-agent`).

The service sets `NOE_BRAIN`, `NOE_ROLE`, `NOE_TOKEN_FILE`, `NOE_DATA` and
`NOE_VERSION`. On `Do.Update`, drain turns, atomically write the 64-character
commit to `NOE_UPDATE_FILE` and exit. On restart the wrapper checks the
release checksum, tries the binary and switches the current version after
10 seconds alive. An earlier exit keeps the old version for the next restart.
This checks process startup only. The agent must implement the drain and exit.
