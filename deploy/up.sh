#!/bin/bash
set -eu
export PATH=/usr/local/bin:$PATH
root=$HOME/ichor-app here=$(cd "$(dirname "$0")" && pwd)
. "$root/settings"
container build --platform linux/arm64 -t ichor-app -f "$here/Containerfile" "$here"
container volume create ichor-app >/dev/null 2>&1 || true
container stop -t 15 ichor-app >/dev/null 2>&1 || true
container rm ichor-app >/dev/null 2>&1 || true
container run -d -l homelab.autostart=true --cap-add CAP_NET_ADMIN --name ichor-app --cpus 4 --memory 2G -p "$ICHOR_LISTEN:8080" -v ichor-app:/data -v "$root/secrets:/secrets:ro" \
    -e "ICHOR_ORIGIN=$ICHOR_ORIGIN" -e "ICHOR_OWNER=$ICHOR_OWNER" -e "ICHOR_SERVERS=$ICHOR_SERVERS" -e "TS_DATABASE=${TS_DATABASE:-main}" -e "ICHOR_BRANCH=${ICHOR_BRANCH:-main}" -e "TZ=America/Sao_Paulo" ichor-app
