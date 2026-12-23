#!/bin/bash
# Creates the three containers of Noe on a Mac with Apple's `container`, or replaces the ones that are named:
# `up.sh [builder] [brain] [bots]`. Everything that must last is in volumes and in ~/noe. See docs/deploy.md.
set -eu
export PATH=/usr/local/bin:$PATH
root="$HOME/noe"
# NOE_ORIGIN, NOE_OWNER, NOE_LISTEN (address and port for the proxy) and NOE_BRAIN (the same place as the bots see it).
. "$root/settings"
common=(-d -l homelab.autostart=true)

replace() {
    container stop -t 40 "$1" >/dev/null 2>&1 || true
    container rm "$1" >/dev/null 2>&1 || true
}

for part in "${@:-builder brain bots}"; do for name in $part; do
    replace "noe-$name"
    case $name in
        builder)
            container run "${common[@]}" --name noe-builder --cpus 8 --memory 5G \
                -v noe-build:/work -v "$root/releases:/releases" noe-builder ;;
        brain)
            container run "${common[@]}" --name noe-brain --cpus 4 --memory 1G -p "$NOE_LISTEN:8080" \
                -v noe-brain:/data -v "$root/releases:/releases:ro" -v "$root/secrets/brain:/secrets:ro" \
                -e "NOE_ORIGIN=$NOE_ORIGIN" -e "NOE_OWNER=$NOE_OWNER" -e NOE_DATABASE=main noe-brain ;;
        bots)
            container run "${common[@]}" --name noe-bots --cpus 8 --memory 7G \
                -v noe-bots:/data -v "$root/releases:/releases:ro" -v "$root/secrets/bots:/secrets:ro" \
                -e "NOE_BRAIN=$NOE_BRAIN" noe-bots ;;
        *) echo "There is no part named $name." >&2; exit 1 ;;
    esac
done; done
