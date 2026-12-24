#!/bin/bash
# Runs the bot server. The brain asks it to update when nothing runs here: the agent then writes the version into a file
# and ends, and this script starts that version. A version that ends within ten seconds is not kept.
# Without the folder /releases of a builder it installs the agent as on any other machine, which then updates itself.
set -u
say() { echo "$(date '+%F %T') $*"; }
home=/run/ichor
data=/data
mkdir -p "$home/update" "$data/home" "$data/ichor" /dev/shm/ichor
cp /secrets/bots-token /dev/shm/ichor/token
chown -R ichor:ichor /dev/shm/ichor "$home/update"
chmod 700 /dev/shm/ichor
chown ichor:ichor "$data" "$data/home" "$data/ichor"
export HOME=$data/home ICHOR_UPDATE_FILE=$home/update/version
# Keys of providers, for example of the gateway for Claude Code.
if [ -r /secrets/env ]; then set -a; . /secrets/env; set +a; fi

pid=''
trap 'kill -TERM "$pid" 2>/dev/null; wait "$pid"; exit 0' TERM INT
if [ ! -d /releases ]; then
    # The usual place, so that the page of the server can control it.
    place=$HOME/.local/share/ichor-agent
    export ICHOR_CADDY=/usr/local/bin/caddy
    unset ICHOR_UPDATE_FILE
    as=(setpriv --reuid=ichor --regid=ichor --init-groups)
    cd "$data/home"
    until [ -s "$place/current" ] && cmp -s /dev/shm/ichor/token "$place/token"; do
        say "installs the agent of $ICHOR_BRAIN"
        curl -fsS --max-time 60 "$ICHOR_BRAIN/web/agent.sh" -o /dev/shm/ichor/agent.sh && chown ichor:ichor /dev/shm/ichor/agent.sh \
            && ICHOR_SERVICE=none "${as[@]}" bash /dev/shm/ichor/agent.sh --brain "$ICHOR_BRAIN" --token-file /dev/shm/ichor/token || sleep 10
    done
    ICHOR_SERVICE=keep "${as[@]}" bash "$place/service" --keep &
    pid=$!
    wait "$pid"
    exit 0
fi
until runs=$(cat "$data/version" 2>/dev/null || cat /releases/current 2>/dev/null) && [ -n "$runs" ]; do sleep 1; done
[ -x "/releases/$runs/ichor-agent" ] || runs=$(cat /releases/current)
before=''
while :; do
    if [ ! -x "$home/$runs" ]; then
        cp "/releases/$runs/ichor-agent" "$home/$runs" && chmod 755 "$home/$runs" || { sleep 2; runs=$(cat /releases/current); continue; }
    fi
    rm -f -- "$ICHOR_UPDATE_FILE"
    began=$SECONDS
    say "runs $runs"
    cd "$data/home"
    ICHOR_VERSION=$runs setpriv --reuid=ichor --regid=ichor --init-groups "$home/$runs" run --brain "$ICHOR_BRAIN" --token-file /dev/shm/ichor/token --data "$data/ichor" &
    pid=$!
    wait "$pid"
    # The second line is the download mirror for remote agents. Here the release is mounted locally.
    next=$(head -n 1 "$ICHOR_UPDATE_FILE" 2>/dev/null)
    if [[ $next =~ ^[0-9a-f]{64}$ && -x /releases/$next/ichor-agent ]]; then
        before=$runs
        runs=$next
    elif [ $((SECONDS - began)) -lt 10 ] && [ -n "$before" ] && [ "$before" != "$runs" ]; then
        say "$runs ended at once. Going back to $before."
        runs=$before
    else
        echo "$runs" >"$data/version"
        sleep 1
    fi
done
