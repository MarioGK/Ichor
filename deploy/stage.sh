#!/usr/bin/env bash
# A second Ichor on the real machines, for a rehearsal with its own database: brain and bots in containers on beta, the
# worker on delta or gamma. The journey uses it: `ICHOR_STAGE=delta journey/run.sh bots`. See docs/deploy.md.
#   stage.sh brain DATABASE | stage.sh agents BOTS_TOKEN WORKERS_TOKEN | stage.sh restart | stage.sh down
set -euo pipefail
worker=${ICHOR_STAGE:?name the worker: delta or gamma}
case $worker in delta) port=18411 ;; gamma) port=18412 ;; *) echo 'The worker is delta or gamma.' >&2; exit 1 ;; esac
brain="http://10.10.10.106:$port"
beta() { ssh -T -o BatchMode=yes beta "worker=$worker port=$port brain=$brain bash -s" "$@"; }
answers() { for _ in $(seq 60); do curl -s -m 3 "$brain/_ichor/version" | grep -q version && return 0; sleep 0.5; done; echo 'The brain on beta does not answer.' >&2; return 1; }

case ${1:?} in
    brain)
        beta "$2" <<'S'
set -eu; export PATH=/usr/local/bin:$PATH; umask 077
folder=~/ichor/stage/$worker; name=ichor-brain-$worker
container stop -t 2 $name >/dev/null 2>&1 || true; container rm $name >/dev/null 2>&1 || true
rm -rf "$folder"; mkdir -p "$folder/brain" "$folder/bots"
cp ~/ichor/secrets/brain/terrascale ~/ichor/secrets/brain/oauth "$folder/brain/"
container exec ichor-brain age-keygen 2>/dev/null | grep AGE-SECRET > "$folder/brain/age"
: > "$folder/brain/servers"
container run -d --name $name --cpus 2 --memory 1G -p "10.10.10.106:$port:8080" -v ~/ichor/releases:/releases:ro \
    -v "$folder/brain:/secrets:ro" -e "ICHOR_ORIGIN=$brain" -e ICHOR_OWNER=journey@example.com -e "ICHOR_DATABASE=$1" -e "ICHOR_STAGE_NAME=stage $worker" ichor-brain >/dev/null 2>&1
S
        answers; echo "$brain" ;;
    agents)
        beta "$2" <<'S'
set -eu; export PATH=/usr/local/bin:$PATH; umask 077
folder=~/ichor/stage/$worker; name=ichor-bots-$worker
container stop -t 2 $name >/dev/null 2>&1 || true; container rm $name >/dev/null 2>&1 || true
echo "$1" > "$folder/bots/bots-token"; cp ~/ichor/secrets/bots/env "$folder/bots/env"
container run -d --name $name --cpus 4 --memory 3G -v ~/ichor/releases:/releases:ro -v "$folder/bots:/secrets:ro" \
    -e "ICHOR_BRAIN=$brain" ichor-bots >/dev/null 2>&1
S
        scp -q -o BatchMode=yes out/journey/bin/ichor-agent "$worker:/tmp/ichor-stage-agent"
        { echo "token=$3 brain=$brain"; cat <<'S'
set -eu; umask 077; folder=~/.cache/ichor-stage
[ ! -f $folder/pid ] || kill "$(cat $folder/pid)" 2>/dev/null || true
rm -rf $folder; mkdir -p $folder/data; mv /tmp/ichor-stage-agent $folder/ichor-agent; chmod 700 $folder/ichor-agent
cd $folder; echo "$token" > token
export PATH=$HOME/.local/bin:/run/current-system/sw/bin:$HOME/.local/share/mise/shims:$PATH
nohup ./ichor-agent run --brain "$brain" --token-file token --data data > log 2>&1 < /dev/null &
echo $! > pid
S
        } | ssh -T -o BatchMode=yes "$worker" bash -s ;;
    restart)
        beta <<'S'
export PATH=/usr/local/bin:$PATH; container stop -t 20 ichor-brain-$worker >/dev/null; container start ichor-brain-$worker >/dev/null
S
        answers ;;
    down)
        ssh -T -o BatchMode=yes "$worker" bash -s <<'S' || true
folder=~/.cache/ichor-stage; tail -3 $folder/log 2>/dev/null
[ ! -f $folder/pid ] || kill "$(cat $folder/pid)" 2>/dev/null; sleep 1; rm -rf $folder
S
        beta <<'S' || true
export PATH=/usr/local/bin:$PATH; for n in ichor-bots-$worker ichor-brain-$worker; do container stop -t 2 $n; container rm $n; done >/dev/null 2>&1; rm -rf ~/ichor/stage/$worker
S
        ;;
esac
