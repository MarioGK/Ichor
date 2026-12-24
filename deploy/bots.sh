#!/bin/bash
# Runs the bot server. The brain asks it to update when nothing runs here: the agent then writes the version into a file
# and ends, and this script starts that version. A version that ends within ten seconds is not kept.
set -u
say() { echo "$(date '+%F %T') $*"; }
home=/run/noe
data=/data
mkdir -p "$home/update" "$data/home" "$data/noe" /dev/shm/noe
cp /secrets/bots-token /dev/shm/noe/token
chown -R noe:noe /dev/shm/noe "$home/update"
chmod 700 /dev/shm/noe
chown noe:noe "$data" "$data/home" "$data/noe"
export HOME=$data/home NOE_UPDATE_FILE=$home/update/version
# Keys of providers, for example of the gateway for Claude Code.
if [ -r /secrets/env ]; then set -a; . /secrets/env; set +a; fi

pid=''
trap 'kill -TERM "$pid" 2>/dev/null; wait "$pid"; exit 0' TERM INT
until runs=$(cat "$data/version" 2>/dev/null || cat /releases/current 2>/dev/null) && [ -n "$runs" ]; do sleep 1; done
[ -x "/releases/$runs/noe-agent" ] || runs=$(cat /releases/current)
before=''
while :; do
    if [ ! -x "$home/$runs" ]; then
        cp "/releases/$runs/noe-agent" "$home/$runs" && chmod 755 "$home/$runs" || { sleep 2; runs=$(cat /releases/current); continue; }
    fi
    rm -f -- "$NOE_UPDATE_FILE"
    began=$SECONDS
    say "runs $runs"
    cd "$data/home"
    NOE_VERSION=$runs setpriv --reuid=noe --regid=noe --init-groups "$home/$runs" run --brain "$NOE_BRAIN" --token-file /dev/shm/noe/token --data "$data/noe" &
    pid=$!
    wait "$pid"
    # The second line is the download mirror for remote agents. Here the release is mounted locally.
    next=$(head -n 1 "$NOE_UPDATE_FILE" 2>/dev/null)
    if [[ $next =~ ^[0-9a-f]{64}$ && -x /releases/$next/noe-agent ]]; then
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
