#!/bin/bash
# Starts in the container as root, hands the data and copies of the secrets to the user `bun`, and keeps the follower running:
# the one of the live version, or the one of the image when that one does not hold.
set -u
umask 077
# The network of Apple's `container` passes joined packets on unsplit, and Cloudflare resets a connection that sends more than 1400 bytes at once.
# So Linux splits them itself. Only this script may change the network: Ichor starts without that right.
ethtool -K eth0 tso off || echo "Packets may be too large: tso stays on." >&2
# SSH looks in the home folder that the system knows, not in $HOME.
mkdir -p /home/bun/.ssh /data/home /data/releases /dev/shm/ichor
cp /secrets/* /dev/shm/ichor/
cp /secrets/ssh_key /home/bun/.ssh/id_ed25519 && cp /secrets/known_hosts /home/bun/.ssh/known_hosts
[ "$(stat -c %U /data)" = bun ] || chown -R bun:bun /data
chown -R bun:bun /home/bun/.ssh /dev/shm/ichor
export HOME=/data/home ICHOR_HOME=/data/ichor ICHOR_RELEASES=/data/releases ICHOR_HOST=0.0.0.0 ICHOR_PORT=8080
for x in TS_KEY:terrascale TS_OAUTH:oauth AGENT37_KEY:agent37 TAILSCALE_ID:tailscale_id TAILSCALE_SECRET:tailscale_secret GITHUB_TOKEN:github SPEECH:speech MODEL_URL:model_url MODEL_KEY:model_key; do
    [ -s "/dev/shm/ichor/${x#*:}" ] && export "${x%%:*}_FILE=/dev/shm/ichor/${x#*:}"
done
pid=''
trap '[ -n "$pid" ] && kill -TERM "$pid"; wait "$pid"; exit 0' TERM INT
short=0
while :; do
    follow=/data/releases/current/deploy/follow.ts
    if [ ! -f "$follow" ] || [ "$short" -ge 2 ]; then follow=/app/follow.ts; short=0; fi
    began=$SECONDS
    setpriv --reuid=bun --regid=bun --init-groups --bounding-set=-net_admin bun "$follow" &
    pid=$!
    wait "$pid"
    if [ $((SECONDS - began)) -lt 10 ]; then short=$((short + 1)); else short=0; fi
    sleep 1
done
