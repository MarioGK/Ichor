#!/bin/bash
# Makes the home of the Gods on beta beside Ichor, or replaces it: `up.sh`. What the Gods wrote stays in the volume ichor-gods.
# It is a machine of its own with limits of its own, so a hungry God never takes the memory of Ichor. Ichor itself is not touched.
set -eu
export PATH=/usr/local/bin:$PATH
root=$HOME/ichor-app here=$(cd "$(dirname "$0")" && pwd) keys=$HOME/ichor-app/gods-keys
. "$root/settings"
door=${GODS_LISTEN:-10.10.10.106:18422}
# The mount of a Mac folder does not keep the rights of its files: every user could read them. So it lies in /root, where only root gets in.
mkdir -p "$keys"; chmod 700 "$keys"
for f in model_url model_key; do install -m 600 "$root/secrets/$f" "$keys/$f"; done
install -m 600 "$root/ssh_key.pub" "$keys/ichor.pub"
# The builder takes up to 4 GB and stays after a build. When it did not run before, it goes again.
builder=$(container ls 2>/dev/null | awk '$1=="buildkit"')
container build --platform linux/arm64 -t ichor-gods -f "$here/Containerfile" "$here"
[ -n "$builder" ] || container builder stop >/dev/null 2>&1 || true
container volume create ichor-gods >/dev/null 2>&1 || true
container stop -t 15 ichor-gods >/dev/null 2>&1 || true
container rm ichor-gods >/dev/null 2>&1 || true
container run -d --cap-add CAP_NET_ADMIN -l homelab.autostart=true --name ichor-gods --cpus "${GODS_CPUS:-6}" --memory "${GODS_MEMORY:-5G}" -p "$door:22" -e "ICHOR_NEAR=http://$ICHOR_LISTEN" -v ichor-gods:/data -v "$keys:/root/keys:ro" ichor-gods
