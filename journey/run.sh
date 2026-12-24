#!/usr/bin/env bash
# Runs the journey, all parts at the same time: `journey/run.sh`, or only some: `journey/run.sh bots missions`.
# Blood stops a test after 30 seconds unless it is told otherwise, and the journey takes minutes.
set -euo pipefail
cd "$(dirname "$0")/.."
limit=900000
if [[ " $* " == *" tools "* || " $* " == *" mcp "* || " $* " == *" quests "* || " $* " == *" projectx "* || $# == 0 ]]; then limit=1800000; fi
# The worker retries after 5, 20 and 80 real minutes.
if [[ " $* " == *" backoff "* || $# == 0 ]]; then limit=7800000; fi
# Restarts, updates and backups of whole servers follow one another here.
if [[ " $* " == *" ops "* ]] && (( limit < 2700000 )); then limit=2700000; fi
export BLOOD_TEST_TIMEOUT_MS="${BLOOD_TEST_TIMEOUT_MS:-$limit}"
# NixOS keeps the headers of C outside the usual folders.
if [[ -z ${BLOOD_CC:-} && -e /etc/NIXOS ]]; then BLOOD_CC=$(scripts/nix-cc.sh); export BLOOD_CC; fi
# A real TerraScale server on this machine is faster than the one in the cloud, and the hundreds of databases of the tests
# are no load for production. The image is built in the repository of TerraScale:
# `docker build --target local --tag terrascale-local:799abd697 .`
if [[ -z ${ICHOR_TERRASCALE_URL:-} && -z ${ICHOR_TERRASCALE_KEY_FILE:-} ]]; then
    image=terrascale-local:799abd697 container=terrascale-tests-2 at=127.0.0.1:18091 local_key=ts_key_local_tests
    answers() { curl -fsS -m 2 -o /dev/null "http://$at/ready" 2>/dev/null; }
    if ! answers && docker image inspect $image >/dev/null 2>&1; then
        docker start $container >/dev/null 2>&1 || docker run -d --name $container --restart unless-stopped --memory 3g \
            -p "$at:8080" -e "TS_LOCAL_KEY=$local_key" $image >/dev/null 2>&1 || true
        for _ in {1..30}; do if answers; then break; fi; sleep 1; done
    fi
    if answers; then
        mkdir -p out/journey
        printf 'Authorization: Bearer %s\n' "$local_key" > out/journey/terrascale.header
        export ICHOR_TERRASCALE_URL="http://$at" ICHOR_TERRASCALE_KEY_FILE="$PWD/out/journey/terrascale.header"
    elif [[ -z ${ICHOR_JOURNEY_CLOUD:-} ]]; then
        echo "There is no local TerraScale server. ICHOR_JOURNEY_CLOUD=1 uses the one in the cloud." >&2; exit 1
    fi
fi
case ${ICHOR_TERRASCALE_URL:-} in
    http://127.0.0.1:*|http://localhost:*|http://\[::1\]:*) ;;
    *) echo 'The journey requires a local TerraScale server.' >&2; exit 1 ;;
esac
# Some machines reach Claude Code through a gateway with a key of their own.
keys="$HOME/.config/homelab/agents.env"
if [[ -z ${ICHOR_SKIP_MODELS:-} && -z ${ANTHROPIC_AUTH_TOKEN:-} && -r $keys ]]; then
    ANTHROPIC_AUTH_TOKEN=$(sed -En 's/^(export[[:space:]]+)?CLIPROXYAPI_API_KEY=//p' "$keys")
    ANTHROPIC_BASE_URL=${ICHOR_CLAUDE_GATEWAY:-https://alpha.tail057f.ts.net:8317}
    export ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL
fi
# The usual names can be wrappers that need the real home folder. The agents of the journey have their own.
tools=out/journey/tools
mkdir -p "$tools"
for name in node python3 claude codex agy opencode; do
    real=$(mise which "$name" 2>/dev/null || command -v "$name" || true)
    if [[ -n $real ]]; then ln -sfn "$(readlink -f "$real")" "$tools/$name"; else rm -f "$tools/$name"; fi
done
# npm and npx belong to that Node.
for name in npm npx; do
    real=$(dirname "$(readlink -f "$tools/node" 2>/dev/null || echo /none/node)")/$name
    if [[ -e $real ]]; then ln -sfn "$(readlink -f "$real")" "$tools/$name"; fi
done
# The program that keeps the accounts, the same version as in deploy/Containerfile. Without it their steps are reported
# as missing.
case "$(uname -sm)" in
    'Linux x86_64') proxy=linux_amd64 sum=10073e56f0b3daf96fb91ebdd8ff441958c58a885e0700606eb1ded12b4a4c8a ;;
    'Linux aarch64') proxy=linux_aarch64 sum=1fb18f0228e9b2f151e21e3e1b07277a6f1577a819d084fb258e816575fbe4b8 ;;
    *) proxy='' ;;
esac
cache="${XDG_CACHE_HOME:-$HOME/.cache}/ichor/cli-proxy-api-8.1.37"
if [[ -n $proxy && ! -x $cache/cli-proxy-api ]]; then
    mkdir -p "$cache"
    part=$(mktemp "$cache/part.XXXXXX")
    if curl -fsSL --retry 3 --max-time 240 -o "$part" "https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.1.37/CLIProxyAPI_8.1.37_${proxy}_no-plugin.tar.gz" &&
        echo "$sum  $part" | sha256sum -c - >/dev/null; then tar xzf "$part" -C "$cache" cli-proxy-api; fi
    rm -f "$part"
fi
if [[ -x $cache/cli-proxy-api ]]; then ln -sfn "$cache/cli-proxy-api" "$tools/cli-proxy-api"; else rm -f "$tools/cli-proxy-api"; fi
# Antigravity renews its sign-in only when it runs, and the copy for the agents cannot renew it.
if [[ -z ${ICHOR_SKIP_MODELS:-} && -z ${ICHOR_JOURNEY_GATEWAY_ONLY:-} && " $* " != *" signins "* ]]; then timeout 60 agy models >/dev/null 2>&1 || true; fi
ICHOR_JOURNEY=$(IFS=,; echo "$*")
export ICHOR_JOURNEY
exec blood test journey --show-output
