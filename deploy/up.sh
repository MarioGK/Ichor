#!/bin/bash
# Creates the four containers of Ichor on a Mac with Apple's `container`, or replaces the ones that are named:
# `up.sh [builder] [accounts] [brain] [bots]`. Everything that must last is in volumes and in ~/ichor. See docs/deploy.md.
set -eu
export PATH=/usr/local/bin:$PATH
root="$HOME/ichor"
# ICHOR_ORIGIN, ICHOR_OWNER, ICHOR_LISTEN (address and port for the proxy), ICHOR_BRAIN (the same place as the bots see it) and
# ICHOR_ACCOUNTS (address and port of the accounts). Without the last one Ichor has no accounts of its own. ICHOR_PORTS is
# optional: the host names for the ports of threads, such as https://*.apps.example.com. ICHOR_DATABASE names another database than main.
. "$root/settings"
common=(-d -l homelab.autostart=true)

replace() {
    container stop -t 40 "$1" >/dev/null 2>&1 || true
    container rm "$1" >/dev/null 2>&1 || true
}

all="builder ${ICHOR_ACCOUNTS:+accounts }brain bots"
for part in "${@:-$all}"; do for name in $part; do
    replace "ichor-$name"
    case $name in
        builder)
            container run "${common[@]}" --name ichor-builder --cpus 8 --memory 5G \
                -v ichor-build:/work -v "$root/releases:/releases" ichor-builder ;;
        accounts)
            container run "${common[@]}" --name ichor-accounts --cpus 2 --memory 2G -p "$ICHOR_ACCOUNTS:8080" \
                -v ichor-accounts:/data -v "$root/secrets/accounts:/secrets:ro" -e "ICHOR_BRAIN=$ICHOR_BRAIN" ichor-accounts ;;
        brain)
            container run "${common[@]}" --name ichor-brain --cpus 4 --memory 1G -p "$ICHOR_LISTEN:8080" \
                -v ichor-brain:/data -v "$root/releases:/releases:ro" -v "$root/secrets/brain:/secrets:ro" \
                -e "ICHOR_ORIGIN=$ICHOR_ORIGIN" -e "ICHOR_OWNER=$ICHOR_OWNER" -e "ICHOR_DATABASE=${ICHOR_DATABASE:-main}" \
                -e "ICHOR_ACCOUNTS=${ICHOR_ACCOUNTS:-}" -e "ICHOR_PORTS=${ICHOR_PORTS:-}" ichor-brain ;;
        bots)
            container run "${common[@]}" --name ichor-bots --cpus 8 --memory 7G \
                -v ichor-bots:/data -v "$root/releases:/releases:ro" -v "$root/secrets/bots:/secrets:ro" \
                -e "ICHOR_BRAIN=$ICHOR_BRAIN" ichor-bots ;;
        *) echo "There is no part named $name." >&2; exit 1 ;;
    esac
done; done
