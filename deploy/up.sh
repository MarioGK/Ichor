#!/usr/bin/env bash
# Creates the four containers of Ichor on a Mac with Apple's `container`, or replaces the ones that are named:
# `up.sh [builder] [accounts] [brain] [bots] [bots:NAME]...`. Everything that must last is in volumes and in ~/ichor. See
# docs/deploy.md. `bots:acme` is a bot server of its own, with the volume ichor-bots-acme and the folder secrets/bots-acme.
set -eu
export PATH=/usr/local/bin:$PATH
root="$HOME/ichor"
# ICHOR_ORIGIN, ICHOR_OWNER, ICHOR_LISTEN (address and port for the proxy), ICHOR_BRAIN (the same place as the bots see it) and
# ICHOR_ACCOUNTS (address and port of the accounts). Without the last one Ichor has no accounts of its own. ICHOR_PORTS is
# optional: the host names for the ports of threads, such as https://*.apps.example.com. ICHOR_DATABASE names another database than main.
# ICHOR_BOTS lists the bot servers that `up.sh` alone starts, such as "bots:acme bots:zoo". ICHOR_BOTS_CPUS and ICHOR_BOTS_MEMORY
# are the most that each of them gets. ICHOR_CONTAINER is `podman` on Linux. ICHOR_REPO and ICHOR_BRANCH name another source of releases.
# ICHOR_BOTS_IMAGE is the image of the bot servers, such as ichor-workshop. ICHOR_BOTS_RUN are more options for them, such as
# "--network pasta:-T,18091": then port 18091 of this machine is also on 127.0.0.1 in the container. With the name of a server
# behind it, each of these is only for that one, such as ICHOR_BOTS_MEMORY_acme=8G.
. "$root/settings"
common=(-d -l homelab.autostart=true)
if [[ ${ICHOR_CONTAINER##*/} == podman ]]; then common+=(--restart always); fi
container() { command "${ICHOR_CONTAINER:-container}" "$@"; }

# The setting of one bot server, or the one for all of them.
of() { local own=$1_${part#bots-}; own=${own//-/_}; echo "${!own:-${!1:-$2}}"; }

replace() {
    container stop -t 40 "$1" >/dev/null 2>&1 || true
    container rm "$1" >/dev/null 2>&1 || true
}

all="builder ${ICHOR_ACCOUNTS:+accounts }brain ${ICHOR_BOTS:-bots}"
# A machine without a brain has only bot servers.
if [[ -z ${ICHOR_LISTEN:-} ]]; then all=${ICHOR_BOTS:-bots}; fi
for list in "${@:-$all}"; do for name in $list; do
    [[ $name =~ ^(builder|accounts|brain|bots|bots:[a-z0-9-]+)$ ]] || { echo "There is no part named $name." >&2; exit 1; }
    part=${name/:/-}
    if [[ $name == bots* && ! -s $root/secrets/$part/bots-token ]]; then echo "Write the token of this server to $root/secrets/$part/bots-token first." >&2; exit 1; fi
    replace "ichor-$part"
    case $name in
        builder)
            container run "${common[@]}" --name ichor-builder --cpus 1 --memory 512M \
                -v "$root/releases:/releases" -e "ICHOR_REPO=${ICHOR_REPO:-https://github.com/MarioGK/Ichor}" -e "ICHOR_BRANCH=${ICHOR_BRANCH:-main}" ichor-builder ;;
        accounts)
            container run "${common[@]}" --name ichor-accounts --cpus 2 --memory 2G -p "$ICHOR_ACCOUNTS:8080" \
                -v ichor-accounts:/data -v "$root/secrets/accounts:/secrets:ro" -e "ICHOR_BRAIN=$ICHOR_BRAIN" ichor-accounts ;;
        brain)
            container run "${common[@]}" --name ichor-brain --cpus 4 --memory 1G -p "$ICHOR_LISTEN:8080" \
                -v ichor-brain:/data -v "$root/releases:/releases:ro" -v "$root/secrets/brain:/secrets:ro" \
                -e "ICHOR_ORIGIN=$ICHOR_ORIGIN" -e "ICHOR_OWNER=$ICHOR_OWNER" -e "ICHOR_DATABASE=${ICHOR_DATABASE:-main}" \
                -e "ICHOR_ACCOUNTS=${ICHOR_ACCOUNTS:-}" -e "ICHOR_PORTS=${ICHOR_PORTS:-}" ichor-brain ;;
        bots*)
            # Each has its own volume and its own token, and sees nothing of the others.
            container volume create "ichor-$part" >/dev/null 2>&1 || true
            # A Linux machine has no builder and no folder of releases: there the agent installs and updates itself.
            releases=(); if [[ -d $root/releases ]]; then releases=(-v "$root/releases:/releases:ro"); fi
            container run "${common[@]}" --name "ichor-$part" --cpus "$(of ICHOR_BOTS_CPUS 8)" --memory "$(of ICHOR_BOTS_MEMORY 7G)" \
                -v "ichor-$part:/data" ${releases[@]+"${releases[@]}"} -v "$root/secrets/$part:/secrets:ro" \
                $(of ICHOR_BOTS_RUN "") -e "ICHOR_BRAIN=$ICHOR_BRAIN" "$(of ICHOR_BOTS_IMAGE ichor-bots)" ;;
    esac
done; done
