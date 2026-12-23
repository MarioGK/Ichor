#!/bin/bash
# Keep both children in the foreground and reap them before Incus stops us.
set -u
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
