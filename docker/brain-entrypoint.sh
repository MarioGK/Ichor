#!/bin/bash
# Keep both children in the foreground and reap them before Incus stops us.
set -u
# Alpha mounts one file with settings and secrets. The brain reads secrets from files, so that they are not in the
# environment of a process. They live in memory only.
settings="${NOE_ENV_FILE:-/secrets/noe-brain.env}"
if [ -r "$settings" ]; then
    # shellcheck disable=SC1090
    . "$settings"
    umask 077
    folder=/dev/shm/noe
    mkdir -p "$folder"
    if [ -n "${NOE_TERRASCALE_KEY:-}" ]; then printf '%s\n' "$NOE_TERRASCALE_KEY" > "$folder/terrascale"; export NOE_TERRASCALE_KEY_FILE="$folder/terrascale"; fi
    if [ -n "${NOE_OAUTH:-}" ]; then printf '%s\n' "$NOE_OAUTH" > "$folder/oauth"; export NOE_OAUTH_FILE="$folder/oauth"; fi
    if [ -n "${NOE_AGE_KEY:-}" ]; then printf '%s\n' "$NOE_AGE_KEY" > "$folder/age"; export NOE_AGE_KEY_FILE="$folder/age"; fi
    export NOE_ORIGIN NOE_OWNER
fi
: "${NOE_ORIGIN:?set the public origin}"
stop() {
    trap '' TERM INT
    kill -TERM "$brain" "$proxy" 2>/dev/null || :
    wait
    exit "$1"
}
caddy run --config /app/Caddyfile &
proxy=$!
/app/noe-brain &
brain=$!
trap 'stop 0' TERM INT
wait -n
stop 1
