#!/bin/bash
# Follows main and builds each new commit into /releases/<commit>, then names it in /releases/current. The containers of
# the brain and the bots look at that file. Both programs keep their own store beside the source, so a build takes seconds.
set -u
repo="${ICHOR_REPO:-https://github.com/MarioGK/Ichor}"
src=/work/ichor
say() { echo "$(date '+%F %T') $*"; }

build() {
    local commit=$1 began=$SECONDS out=/releases/$1.new
    cd "$src" && git fetch -q --depth 1 origin "$commit" && git reset -q --hard "$commit" || return 1
    [ -z "$(git status --porcelain package.lock)" ] || return 1
    blood pkg fetch >/work/fetch.log 2>&1 || { tail -20 /work/fetch.log; return 1; }
    mkdir -p out
    blood --db .blood/store-brain build brain.main -o out/ichor-brain >/work/brain.log 2>&1 & local brain=$!
    blood --db .blood/store-agent build agent.main -o out/ichor-agent >/work/agent.log 2>&1 & local agent=$!
    local bad=0
    wait $brain || { bad=1; tail -40 /work/brain.log; }
    wait $agent || { bad=1; tail -40 /work/agent.log; }
    # A store of another folder makes Blood build the source over there, without an error.
    if grep -h 'belongs to workspace' /work/brain.log /work/agent.log; then bad=1; fi
    [ $bad = 0 ] || return 1
    rm -rf -- "$out" "/releases/$commit"
    mkdir -p "$out" && git show -s --format='%ct%n%s' "$commit" > "$out/notes" || return 1
    printf '%s\n' ichor-docs-v1 > "$out/data-format" || return 1
    mkdir -p "$out" && cp out/ichor-brain out/ichor-agent "$out/" && cp -R web "$out/web" && cp THIRD_PARTY_NOTICES.md "$out/web/" && mv "$out" "/releases/$commit" || return 1
    echo "$commit" >/releases/current.new && mv /releases/current.new /releases/current
    say "built $commit in $((SECONDS - began)) s"
    # The containers copy what they run, so old releases are only for going back.
    local nightly old
    nightly=$(cat /releases/nightly 2>/dev/null)
    while read -r old; do
        [[ $old == "/releases/$nightly/" ]] || rm -rf -- "$old"
    done < <(ls -1dt /releases/*/ | tail -n +6 | grep -E '^/releases/[0-9a-f]{64}(\.new)?/$')
}

[ -d "$src/.git" ] || git clone -q --depth 1 --branch main "$repo" "$src" || exit 1
tried=$(cat /releases/current 2>/dev/null)
while :; do
    head=$(git -C "$src" ls-remote origin refs/heads/main 2>/dev/null | cut -f1)
    if [ -n "$head" ] && [ "$head" != "$tried" ]; then
        tried=$head
        say "building $head"
        build "$head" || say "FAILED $head. The running version stays."
    fi
    sleep 4
done
