#!/bin/bash
set -eu
export PATH=/usr/local/bin:$PATH
root=$HOME/ichor-app here=$(cd "$(dirname "$0")" && pwd) keys=$HOME/ichor-app/gods-keys
. "$root/settings"
door=${GODS_LISTEN:-10.10.10.106:18422}
mkdir -p "$keys"; chmod 700 "$keys"
for f in model_url model_key; do install -m 600 "$root/secrets/$f" "$keys/$f"; done
install -m 600 "$root/ssh_key.pub" "$keys/ichor.pub"
builder=$(container ls 2>/dev/null | awk '$1=="buildkit"')
container build --platform linux/arm64 -t ichor-gods -f "$here/Containerfile" "$here"
[ -n "$builder" ] || container builder stop >/dev/null 2>&1 || true
container volume create ichor-gods >/dev/null 2>&1 || true
container stop -t 15 ichor-gods >/dev/null 2>&1 || true
container rm ichor-gods >/dev/null 2>&1 || true
container run -d --cap-add CAP_NET_ADMIN -l homelab.autostart=true --name ichor-gods --cpus "${GODS_CPUS:-6}" --memory "${GODS_MEMORY:-5G}" -p "$door:22" -e "ICHOR_NEAR=http://$ICHOR_LISTEN" -v ichor-gods:/data -v "$keys:/root/keys:ro" ichor-gods
