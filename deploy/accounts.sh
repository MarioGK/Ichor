#!/usr/bin/env bash
# Runs the accounts of Ichor: one CLIProxyAPI for each workspace, each with its own folder, port and key, so that no
# workspace can use an account of another one. The brain says which workspaces there are. See docs/deploy.md.
# The journey runs this script too, with other folders.
set -u
say() { echo "$(date '+%F %T') $*"; }
data=${ICHOR_DATA:-/data}
run=${ICHOR_RUN:-/dev/shm/ichor}
umask 077
mkdir -p "$data" "$run"
secret=$(head -n1 "${ICHOR_ACCOUNTS_KEY_FILE:-/secrets/key}" | tr -d '[:space:]')
[[ $secret =~ ^[0-9a-f]{64}$ ]] || { say 'The key must be 64 hexadecimal digits.'; exit 1; }
# The brain makes the same keys from the same secret, so nobody has to send or store them.
derive() { printf '%s' "$secret:$1" | sha256sum | cut -d' ' -f1; }

declare -A pids ports
start() {
    local id=$1 port=$2 strategy=${3:-fill-first}
    mkdir -p "$data/$id"
    # Never without a key: with an empty list the program answers everybody.
    cat >"$run/$id.yaml" <<CONFIG
config-version: 8
# Commercial mode writes no requests into files: they hold the words of people.
server: { host: "127.0.0.1", port: $port, shutdown-timeout: 5, commercial-mode: true, discovery: { enabled: false } }
management: { allow-remote: false, disable-control-panel: true }
access: { api-keys: ["$(derive "$id")"] }
oauth: { auth-dir: "$data/$id" }
# One account until its quota is used up, then the next one. A conversation stays with its account while it can.
routing: { strategy: "$strategy", session-affinity: true }
requests: { streaming: { keepalive-seconds: 15 } }
observability: { logs: { request-log: false, error-logs-max-files: 1 } }
CONFIG
    (cd "$data/$id" && HOME="$data/$id" MANAGEMENT_PASSWORD=$(derive "$id:manage") exec cli-proxy-api -config "$run/$id.yaml") >"$run/$id.log" 2>&1 &
    pids[$id]=$!
    # Another port or strategy is a new start.
    ports[$id]="$port $strategy"
    say "accounts of $id"
}
end() {
    kill -TERM "${pids[$1]}" 2>/dev/null
    wait "${pids[$1]}" 2>/dev/null
    unset "pids[$1]" "ports[$1]"
}
trap 'for id in "${!pids[@]}"; do kill -TERM "${pids[$id]}" 2>/dev/null; done; kill "$door" 2>/dev/null; exit 0' TERM INT

ICHOR_MODELS_KEY=$(derive models) ICHOR_MANAGE_KEY=$secret caddy run --adapter caddyfile --config "${ICHOR_CADDYFILE:-/app/accounts.Caddyfile}" &
door=$!
printf 'header = "Authorization: Bearer %s"\n' "$secret" >"$run/brain.curl"
while :; do
    kill -0 "$door" 2>/dev/null || { say 'Caddy ended'; kill "${pids[@]}" 2>/dev/null; exit 1; }
    # Without an answer everything stays as it is: a brain that restarts must not end the accounts.
    if list=$(curl -s -f -m 5 -K "$run/brain.curl" "$ICHOR_BRAIN/agent/pools"); then
        declare -A want=()
        while read -r port id strategy; do
            [[ $port =~ ^[0-9]{4,5}$ && $id =~ ^[A-Za-z0-9_]{1,60}$ ]] && want[$id]="$port ${strategy:-fill-first}"
        done <<<"$list"
        for id in "${!pids[@]}"; do [[ ${want[$id]:-} == "${ports[$id]}" ]] || { say "ends $id"; end "$id"; }; done
        for id in "${!want[@]}"; do [[ -n ${pids[$id]:-} ]] || start "$id" ${want[$id]}; done
    fi
    for id in "${!pids[@]}"; do
        kill -0 "${pids[$id]}" 2>/dev/null && continue
        say "The accounts of $id ended. Restarting."
        end "$id"
    done
    sleep 2
done
