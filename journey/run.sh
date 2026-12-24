#!/usr/bin/env bash
# Runs the journey, all parts at the same time: `journey/run.sh`, or only some: `journey/run.sh bots missions`.
# Blood stops a test after 30 seconds unless it is told otherwise, and the journey takes minutes.
set -euo pipefail
cd "$(dirname "$0")/.."
# The tools part includes a real forge, its polling interval and up to two minutes per model turn.
limit=900000
if [[ " $* " == *" tools "* || $# == 0 ]]; then limit=1800000; fi
export BLOOD_TEST_TIMEOUT_MS="${BLOOD_TEST_TIMEOUT_MS:-$limit}"
# NixOS keeps the headers of C outside the usual folders.
if [[ -z ${BLOOD_CC:-} && -e /etc/NIXOS ]]; then BLOOD_CC=$(scripts/nix-cc.sh); export BLOOD_CC; fi
# A real TerraScale server on this machine is faster than the one in the cloud, and the hundreds of databases of the tests
# are no load for production. `terrascale-local` is built with `make local-image` in the repository of TerraScale.
if [[ -z ${NOE_TERRASCALE_URL:-} && -z ${NOE_TERRASCALE_KEY_FILE:-} ]]; then
    local_key=ts_key_noe_tests
    answers() { curl -fsS -m 2 -o /dev/null http://127.0.0.1:18090/ready 2>/dev/null; }
    if ! answers && docker image inspect terrascale-local >/dev/null 2>&1; then
        docker start terrascale-tests >/dev/null 2>&1 || docker run -d --name terrascale-tests --restart unless-stopped --memory 2g \
            -p 127.0.0.1:18090:8080 -e "TS_LOCAL_KEY=$local_key" terrascale-local >/dev/null 2>&1 || true
        for _ in {1..30}; do if answers; then break; fi; sleep 1; done
    fi
    if answers; then
        mkdir -p out/journey
        printf 'Authorization: Bearer %s\n' "$local_key" > out/journey/terrascale.header
        export NOE_TERRASCALE_URL=http://127.0.0.1:18090 NOE_TERRASCALE_KEY_FILE="$PWD/out/journey/terrascale.header"
    fi
fi
# Some machines reach Claude Code through a gateway with a key of their own.
keys="$HOME/.config/homelab/agents.env"
if [[ -z ${NOE_SKIP_MODELS:-} && -z ${ANTHROPIC_AUTH_TOKEN:-} && -r $keys ]]; then
    ANTHROPIC_AUTH_TOKEN=$(sed -En 's/^(export[[:space:]]+)?CLIPROXYAPI_API_KEY=//p' "$keys")
    ANTHROPIC_BASE_URL=${NOE_CLAUDE_GATEWAY:-https://alpha.tail057f.ts.net:8317}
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
cache="${XDG_CACHE_HOME:-$HOME/.cache}/noe/cli-proxy-api-8.1.37"
if [[ -n $proxy && ! -x $cache/cli-proxy-api ]]; then
    mkdir -p "$cache"
    part=$(mktemp "$cache/part.XXXXXX")
    if curl -fsSL --retry 3 --max-time 240 -o "$part" "https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.1.37/CLIProxyAPI_8.1.37_${proxy}_no-plugin.tar.gz" &&
        echo "$sum  $part" | sha256sum -c - >/dev/null; then tar xzf "$part" -C "$cache" cli-proxy-api; fi
    rm -f "$part"
fi
if [[ -x $cache/cli-proxy-api ]]; then ln -sfn "$cache/cli-proxy-api" "$tools/cli-proxy-api"; else rm -f "$tools/cli-proxy-api"; fi
kept="${XDG_CACHE_HOME:-$HOME/.cache}/noe"
# Real forges for the steps with pull requests. They run on this machine only and are thrown away with the test.
# forge NAME VERSION ADDRESS SHA256
forge() {
    local dir="${XDG_CACHE_HOME:-$HOME/.cache}/noe/$1-$2" part
    if [[ -n $parts && $parts != *" pull"* && $parts != *" merge"* && $parts != *" issue"* && $parts != *" forges "* ]]; then
        [[ $1 == forgejo && ( $parts == *" apps "* || $parts == *" tools "* || $parts == *" flows "* ) ]] || return 0
    fi
    if [[ ! -x $dir/$1 ]]; then
        mkdir -p "$dir"
        part=$(mktemp "$dir/part.XXXXXX")
        if curl -fsSL --retry 3 --max-time 240 -o "$part" "$3" && echo "$4  $part" | sha256sum -c - >/dev/null; then chmod +x "$part"; mv "$part" "$dir/$1"; else rm -f "$part"; fi
    fi
    if [[ -x $dir/$1 ]]; then ln -sfn "$dir/$1" "$tools/$1"; else rm -f "$tools/$1"; fi
}
parts=${*:+" $* "}
fj=https://codeberg.org/forgejo/forgejo/releases/download/v17.0.4/forgejo-17.0.4-linux
# Runs the checks of the Gitea above, on this machine too.
rn=https://gitea.com/gitea/runner/releases/download/v6.2.1/gitea-runner-6.2.1-linux
gt=https://github.com/go-gitea/gitea/releases/download/v28.5.0/gitea-28.5.0-linux
# Their programs for the command line, which a person signs in with on a server.
# forge_tool NAME VERSION ADDRESS SHA256: from an archive
forge_tool() {
    local dir="${XDG_CACHE_HOME:-$HOME/.cache}/noe/$1-$2" part
    if [[ ! -x $dir/$1 ]]; then
        mkdir -p "$dir"
        part=$(mktemp "$dir/part.XXXXXX")
        # A server that ends the connection in the middle is asked again too.
        if curl -fsSL --retry 5 --retry-all-errors --max-time 240 -o "$part" "$3" && echo "$4  $part" | sha256sum -c - >/dev/null; then
            if [[ $3 == *.xz ]]; then xz -dc "$part" > "$part.out" && chmod +x "$part.out" && mv "$part.out" "$dir/$1"; else tar xzf "$part" -C "$dir" "$1"; fi
        fi
        rm -f "$part"
    fi
    if [[ -x $dir/$1 ]]; then ln -sfn "$dir/$1" "$tools/$1"; else rm -f "$tools/$1"; fi
}
if [[ $(uname -sm) == 'Linux x86_64' && ( -z $parts || $parts == *' forges '* ) ]]; then
    forge_tool fj 0.7.0 https://codeberg.org/forgejo-contrib/forgejo-cli/releases/download/v0.7.0/forgejo-cli-x86_64-linux.tar.gz 6803c12eed17bfadb40ba95da2a6ab58f9b4a7dc10eabfe3512fce7e2fe6216f &
    forge_tool gt 2.3.0 https://gitea.com/gitea/cli/releases/download/v2.3.0/gitea-cli-2.3.0-linux-amd64.xz 75ec6a309b9594c4aad0b36dfd64ebd0e8563ac0cdb51bc000371a247bcb2ef0 &
fi
case "$(uname -sm)" in
    'Linux x86_64')
        forge forgejo 17.0.4 $fj-amd64 729c637657b305cc8ad60feadeef1f9774cfee07399a6c3299558033d1e7249e &
        forge gitea 28.5.0 $gt-amd64 0f42727ad4b1ead8183b4dc73e6c5163a8c95ecb4317e766e6548cd81dc2c78b &
        forge gitea-runner 6.2.1 $rn-amd64 86e379c4b012f747c764a1e675e53dde6f6b9cccd728d570296f30287b71064e & ;;
    'Linux aarch64')
        forge forgejo 17.0.4 $fj-arm64 9062dfce31ef826341712e0200490cb4cf4a3b030f020c47dbc0aafe78470692 &
        forge gitea 28.5.0 $gt-arm64 1823472792c101c23fb2c3241a62a1b49d1f18774762e6a8f3da522fa8090afe &
        forge gitea-runner 6.2.1 $rn-arm64 d3da600a01553fb0cd26b9ff78768e7bf0d25e546d91a2c00a26964bf0b4a757 & ;;
esac
wait
# Antigravity renews its sign-in only when it runs, and the copy for the agents cannot renew it.
if [[ -z ${NOE_SKIP_MODELS:-} && -z ${NOE_JOURNEY_GATEWAY_ONLY:-} && " $* " != *" signins "* ]]; then timeout 60 agy models >/dev/null 2>&1 || true; fi
NOE_JOURNEY=$(IFS=,; echo "$*")
export NOE_JOURNEY
exec blood test journey --show-output
