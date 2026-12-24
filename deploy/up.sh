#!/bin/bash
# Creates the four containers of Noe on a Mac with Apple's `container`, or replaces the ones that are named:
# `up.sh [builder] [accounts] [brain] [bots]`. Everything that must last is in volumes and in ~/noe. See docs/deploy.md.
set -eu
export PATH=/usr/local/bin:$PATH
root="$HOME/noe"
# NOE_ORIGIN, NOE_OWNER, NOE_LISTEN (address and port for the proxy), NOE_BRAIN (the same place as the bots see it) and
# NOE_ACCOUNTS (address and port of the accounts). Without the last one Noe has no accounts of its own. NOE_PORTS is
# optional: the host names for the ports of threads, such as https://*.apps.example.com.
. "$root/settings"
common=(-d -l homelab.autostart=true)

replace() {
    container stop -t 40 "$1" >/dev/null 2>&1 || true
    container rm "$1" >/dev/null 2>&1 || true
}

all="builder ${NOE_ACCOUNTS:+accounts }brain bots"
for part in "${@:-$all}"; do for name in $part; do
    replace "noe-$name"
    case $name in
        builder)
            container run "${common[@]}" --name noe-builder --cpus 8 --memory 5G \
                -v noe-build:/work -v "$root/releases:/releases" noe-builder ;;
        accounts)
            container run "${common[@]}" --name noe-accounts --cpus 2 --memory 2G -p "$NOE_ACCOUNTS:8080" \
                -v noe-accounts:/data -v "$root/secrets/accounts:/secrets:ro" -e "NOE_BRAIN=$NOE_BRAIN" noe-accounts ;;
        brain)
            container run "${common[@]}" --name noe-brain --cpus 4 --memory 1G -p "$NOE_LISTEN:8080" \
                -v noe-brain:/data -v "$root/releases:/releases:ro" -v "$root/secrets/brain:/secrets:ro" \
                -e "NOE_ORIGIN=$NOE_ORIGIN" -e "NOE_OWNER=$NOE_OWNER" -e NOE_DATABASE=main \
                -e "NOE_ACCOUNTS=${NOE_ACCOUNTS:-}" -e "NOE_PORTS=${NOE_PORTS:-}" noe-brain ;;
        bots)
            container run "${common[@]}" --name noe-bots --cpus 8 --memory 7G \
                -v noe-bots:/data -v "$root/releases:/releases:ro" -v "$root/secrets/bots:/secrets:ro" \
                -e "NOE_BRAIN=$NOE_BRAIN" noe-bots ;;
        *) echo "There is no part named $name." >&2; exit 1 ;;
    esac
done; done
