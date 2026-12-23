#!/usr/bin/env bash
# A second Noe on the real machines, for a rehearsal with its own database: brain and bots in containers on beta, the
# worker on delta or gamma. The journey uses it: `NOE_STAGE=delta journey/run.sh bots`. See docs/deploy.md.
#   stage.sh brain DATABASE | stage.sh agents BOTS_TOKEN WORKERS_TOKEN | stage.sh restart | stage.sh down
set -euo pipefail
worker=${NOE_STAGE:?name the worker: delta or gamma}
case $worker in delta) port=18411 ;; gamma) port=18412 ;; *) echo 'The worker is delta or gamma.' >&2; exit 1 ;; esac
brain="http://10.10.10.106:$port"
beta() { ssh -T -o BatchMode=yes beta "worker=$worker port=$port brain=$brain bash -s" "$@"; }
answers() { for _ in $(seq 60); do curl -s -m 3 "$brain/_noe/version" | grep -q version && return 0; sleep 0.5; done; echo 'The brain on beta does not answer.' >&2; return 1; }

case ${1:?} in
    brain)
        beta "$2" <<'S'
set -eu; export PATH=/usr/local/bin:$PATH; umask 077
folder=~/noe/stage/$worker; name=noe-brain-$worker
container stop -t 2 $name >/dev/null 2>&1 || true; container rm $name >/dev/null 2>&1 || true
rm -rf "$folder"; mkdir -p "$folder/brain" "$folder/bots"
cp ~/noe/secrets/brain/terrascale ~/noe/secrets/brain/oauth "$folder/brain/"
container exec noe-brain age-keygen 2>/dev/null | grep AGE-SECRET > "$folder/brain/age"
: > "$folder/brain/servers"
container run -d --name $name --cpus 2 --memory 1G -p "10.10.10.106:$port:8080" -v ~/noe/releases:/releases:ro \
    -v "$folder/brain:/secrets:ro" -e "NOE_ORIGIN=$brain" -e NOE_OWNER= -e "NOE_DATABASE=$1" noe-brain >/dev/null 2>&1
S
        answers; echo "$brain" ;;
    agents)
        beta "$2" <<'S'
set -eu; export PATH=/usr/local/bin:$PATH; umask 077
folder=~/noe/stage/$worker; name=noe-bots-$worker
container stop -t 2 $name >/dev/null 2>&1 || true; container rm $name >/dev/null 2>&1 || true
echo "$1" > "$folder/bots/bots-token"; cp ~/noe/secrets/bots/env "$folder/bots/env"
container run -d --name $name --cpus 4 --memory 3G -v ~/noe/releases:/releases:ro -v "$folder/bots:/secrets:ro" \
    -e "NOE_BRAIN=$brain" noe-bots >/dev/null 2>&1
S
        ssh -T -o BatchMode=yes "$worker" 'umask 077; pkill -f "[n]oe-stage/noe-agent" || true; rm -rf ~/.cache/noe-stage; mkdir -p ~/.cache/noe-stage/data; cat > ~/.cache/noe-stage/noe-agent; chmod 700 ~/.cache/noe-stage/noe-agent' < out/journey/bin/noe-agent
        echo "$3" | ssh -T -o BatchMode=yes "$worker" "umask 077; cd ~/.cache/noe-stage; cat > token
            export PATH=\$HOME/.local/bin:/run/current-system/sw/bin:\$HOME/.local/share/mise/shims:\$PATH
            nohup ./noe-agent run --brain $brain --token-file token --data data > log 2>&1 < /dev/null &" ;;
    restart)
        beta <<'S'
export PATH=/usr/local/bin:$PATH; container stop -t 20 noe-brain-$worker >/dev/null; container start noe-brain-$worker >/dev/null
S
        answers ;;
    down)
        ssh -T -o BatchMode=yes "$worker" 'tail -3 ~/.cache/noe-stage/log 2>/dev/null; pkill -f "[n]oe-stage/noe-agent"; sleep 1; rm -rf ~/.cache/noe-stage' || true
        beta <<'S' || true
export PATH=/usr/local/bin:$PATH; for n in noe-bots-$worker noe-brain-$worker; do container stop -t 2 $n; container rm $n; done >/dev/null 2>&1; rm -rf ~/noe/stage/$worker
S
        ;;
esac
