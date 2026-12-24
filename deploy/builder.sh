#!/bin/bash
# Follows main and brings each finished release to /releases/<commit>, then names it in /releases/current. The containers of
# the brain and the bots look at that file. GitHub builds the release (job `brain` in .github/workflows/ci.yml): the brain
# needs 8 GB of memory for that, which the machine that runs Ichor does not have.
set -u
repo=${ICHOR_REPO:-https://github.com/MarioGK/Ichor}
branch=${ICHOR_BRANCH:-main}
file=ichor-linux-arm64.tar.gz
say() { echo "$(date '+%F %T') $*"; }
get() { curl -fsSL --retry 2 --connect-timeout 10 --speed-limit 10000 --speed-time 20 "$@"; }

take() {
    local commit=$1 began=$SECONDS out=/releases/$1.new
    rm -rf -- "$out"
    mkdir -p "$out" && get "$repo/releases/download/brain-$commit/$file" -o "$out/$file" || return 1
    (cd "$out" && get "$repo/releases/download/brain-$commit/$file.sha256" | sha256sum -c --quiet - && tar xzf "$file" && rm "$file") || return 1
    [[ -x $out/ichor-brain && -x $out/ichor-agent && -d $out/web && -s $out/data-format ]] || return 1
    rm -rf -- "/releases/$commit"
    mv "$out" "/releases/$commit" || return 1
    echo "$commit" >/releases/current.new && mv /releases/current.new /releases/current
    say "took $commit in $((SECONDS - began)) s"
    # The containers copy what they run, so old releases are only for going back.
    local nightly old
    nightly=$(cat /releases/nightly 2>/dev/null)
    while read -r old; do
        [[ $old == "/releases/$nightly/" ]] || rm -rf -- "$old"
    done < <(ls -1dt /releases/*/ | tail -n +6 | grep -E '^/releases/[0-9a-f]{64}(\.new)?/$')
}

# The newest first. A commit whose release is not there yet stays in the list, so that many pushes in a row cannot keep an
# older finished one away, and one that does not compile changes nothing.
waiting=()
seen=$(cat /releases/current 2>/dev/null)
while :; do
    head=$(git ls-remote "$repo" "refs/heads/$branch" 2>/dev/null | cut -f1)
    if [[ $head =~ ^[0-9a-f]{64}$ && $head != "$seen" ]]; then
        seen=$head
        waiting=("$head" "${waiting[@]:0:19}")
        say "waits for the release of $head"
    fi
    for i in "${!waiting[@]}"; do
        curl -fsSLI -m 15 -o /dev/null "$repo/releases/download/brain-${waiting[i]}/$file.sha256" 2>/dev/null || continue
        if take "${waiting[i]}"; then waiting=("${waiting[@]:0:i}"); else say "FAILED to take ${waiting[i]}. The running version stays."; sleep 20; fi
        break
    done
    sleep 5
done
