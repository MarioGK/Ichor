#!/usr/bin/env bash
# A real forge for the journey, on this machine only. Nothing here reaches another forge.
#   forge.sh serve PROGRAM FOLDER PORT   prepares the folder and runs Forgejo or Gitea until it is ended
#   forge.sh seed FOLDER PORT            fills it with people, repositories and pull requests
#   forge.sh push FOLDER PORT            pushes one more commit to the first pull request
# The tokens of the people are in FOLDER/<name>.token.
set -euo pipefail
umask 077
what=$1; shift
[[ $what == serve ]] && { program=$1; shift; }
folder=$1 port=$2
api="http://127.0.0.1:$port/api/v1"

if [[ $what == serve ]]; then
    mkdir -p "$folder/conf" "$folder/home"
    # A runner of tests must not take the place of these names.
    export HOME=$folder/home USER=forge
    run=("$program" --config "$folder/conf/app.ini" --work-path "$folder")
    cat > "$folder/conf/app.ini" <<INI
APP_NAME = Journey
RUN_MODE = prod
RUN_USER = $(id -un)
WORK_PATH = $folder
[server]
HTTP_ADDR = 127.0.0.1
HTTP_PORT = $port
ROOT_URL = http://127.0.0.1:$port/
DISABLE_SSH = true
OFFLINE_MODE = true
[database]
DB_TYPE = sqlite3
PATH = $folder/forge.db
[repository]
ROOT = $folder/repos
[security]
INSTALL_LOCK = true
[service]
DISABLE_REGISTRATION = true
[log]
LEVEL = Error
[actions]
ENABLED = $([[ $program == */gitea ]] && echo true || echo false)
[indexer]
ISSUE_INDEXER_TYPE = db
INI
    "${run[@]}" migrate >/dev/null
    # Each start of the program takes a while, so only Bob comes this way. He makes the others in `seed`.
    "${run[@]}" admin user create --username bob --password journey-bob-1 --email bob@example.com --must-change-password=false --admin --access-token 2>/dev/null |
        grep -oE '[0-9a-f]{40}' | head -1 > "$folder/bob.token"
    [[ -s $folder/bob.token ]]
    # In memory nothing waits for the disk of a busy machine. Such a folder belongs to this program, which takes it away.
    "${run[@]}" web &
    child=$!
    trap 'kill $child 2>/dev/null; wait $child; [[ $folder == /dev/shm/noe-journey-* ]] && rm -rf "$folder"; exit 0' TERM INT
    wait $child
    [[ $folder == /dev/shm/noe-journey-* ]] && rm -rf "$folder"
    exit 1
fi

# The Git settings of the person who runs this do not count. The forge above needs a file of its own.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0

# call WHO METHOD PATH [BODY]: the token goes to the input of curl, so no list of programs shows it.
call() {
    local out
    out=$(printf 'header = "Authorization: token %s"\n' "$(cat "$folder/$1.token")" | curl -sS -q -K - --fail-with-body -X "$2" -H 'Content-Type: application/json' "$api$3" ${4:+--data-binary "$4"}) || { echo "$2 $3: $out" >&2; return 1; }
    printf '%s' "$out"
}
number() { sed -n 's/^{"id":\([0-9]*\).*/\1/p'; }
as() { export GIT_AUTHOR_NAME=$1 GIT_AUTHOR_EMAIL=$1@example.com GIT_COMMITTER_NAME=$1 GIT_COMMITTER_EMAIL=$1@example.com; }
work=$folder/work
remote() { echo "http://$1:$(cat "$folder/$1.token")@127.0.0.1:$port/bob/garden.git"; }
commit() { git -C "$work" add -A; git -C "$work" commit -qm "$1"; }
push() { git -C "$work" push -q "$(remote "$1")" "HEAD:refs/heads/$2" 2>/dev/null; }

if [[ $what == push ]]; then
    as bob
    git -C "$work" checkout -q roses
    echo "$RANDOM" > "$work/tests/roses_test.txt"
    echo 'Water them in the evening' >> "$work/README.md"
    sed -i 's/line five of/line 5, again, of/' "$work/src/garden.txt"
    commit 'Say when to water'
    push bob roses
    exit
fi

# Ann and Cid with their tokens. A new token can only be made with the password.
for name in ann cid; do
    call bob POST /admin/users "{\"username\":\"$name\",\"email\":\"$name@example.com\",\"password\":\"journey-$name-1\",\"must_change_password\":false}" >/dev/null
    printf 'user = "%s:journey-%s-1"\n' $name $name | curl -sS -q -K - --fail-with-body -X POST -H 'Content-Type: application/json' --data-binary '{"name":"journey","scopes":["all"]}' "$api/users/$name/tokens" |
        grep -oE '"sha1":"[0-9a-f]{40}"' | cut -d'"' -f4 > "$folder/$name.token"
    [[ -s $folder/$name.token ]]
done
# A bot has no token here. Bob speaks for it.
call bob POST /admin/users '{"username":"leaf-bot","email":"leaf-bot@example.com","password":"journey-leaf-bot-1","must_change_password":false}' >/dev/null
mkdir -p "$work/src" "$work/docs"
git -C "$work" init -q -b main
as bob
for i in $(seq 1 60); do echo "line $i of the garden"; done > "$work/src/garden.txt"
printf '# Garden\n' > "$work/README.md"
printf 'old words\n' > "$work/docs/old.md"
printf 'fn water() {\n    1\n}\n' > "$work/src/water.rs"
commit 'Start the garden'
branch() { git -C "$work" checkout -q -b "$1" main; }

# Every branch first, because each push starts programs of the forge.
branch roses
sed -i 's/line 5 of/line five of/; s/line 40 of/row 40 of/' "$work/src/garden.txt"
echo 'Plant roses' >> "$work/README.md"
mkdir -p "$work/tests" "$work/dist" "$work/src/__mocks__"
echo 'a pretended sun' > "$work/src/__mocks__/sun.txt"
echo 'roses grow' > "$work/tests/roses_test.txt"
echo 'built' > "$work/dist/garden.min.js"
git -C "$work" mv docs/old.md docs/new.md
sed -i 's/^    1$/        1/' "$work/src/water.rs"
commit 'Plant roses'
echo 'They need sun' >> "$work/README.md"
commit 'Say what roses need'
branch lawn
mkdir -p "$work/lawn"
for i in $(seq 1 45); do echo "blade $i" > "$work/lawn/blade_$i.txt"; done
for i in $(seq 1 5000); do echo "seed $i of the lawn, which is a rather long line"; done > "$work/lawn/seeds.csv"
commit 'Sow the lawn'
branch fence
echo 'A fence' > "$work/fence.txt"
commit 'Paint the fence'
for name in shed pond; do
    branch $name
    echo "A $name" > "$work/$name.txt"
    commit "Dig the $name"
done
branch path
echo 'Another pond' > "$work/pond.txt"
commit 'Lay the path'

call bob POST /user/repos '{"name":"garden","default_branch":"main"}' >/dev/null
call bob POST /user/repos '{"name":"cellar","private":true,"default_branch":"main"}' >/dev/null
git -C "$work" push -q "http://bob:$(cat "$folder/bob.token")@127.0.0.1:$port/bob/cellar.git" main roses:wine 2>/dev/null &
git -C "$work" push -q "$(remote bob)" main roses lawn fence shed pond path 2>/dev/null
wait $!
for name in ann cid; do call bob PUT "/repos/bob/garden/collaborators/$name" '{"permission":"write"}'; done
bug=$(call bob POST /repos/bob/garden/labels '{"name":"bug","color":"#d73a4a","description":"Something is broken"}' | number)
flowers=$(call bob POST /repos/bob/garden/labels '{"name":"flowers","color":"#0e8a16"}' | number)

# until PATH: the forge needs a moment to see a new branch
until_there() { for _ in $(seq 1 300); do call bob GET "$1" >/dev/null 2>&1 && return; sleep 0.1; done; echo "$1 never came" >&2; exit 1; }
# open WHO BRANCH TITLE TEXT: a pull request from a branch
open() {
    until_there "/repos/bob/garden/branches/$2"
    call "$1" POST /repos/bob/garden/pulls "{\"head\":\"$2\",\"base\":\"main\",\"title\":\"$3\",\"body\":\"$4\"}" >/dev/null
}

# 1: with everything: a label, checks, a comment, a review with a conversation, and a request to Ann
open bob roses 'Plant roses' 'Adds **roses** to the garden. See #2.'
call bob POST /repos/bob/garden/issues/1/labels "{\"labels\":[$flowers]}" >/dev/null
head=$(git -C "$work" rev-parse roses)
call bob POST "/repos/bob/garden/statuses/$head" '{"state":"success","context":"build","description":"It builds","target_url":"http://127.0.0.1/build"}' >/dev/null
call bob POST '/repos/bob/garden/issues/1/comments?sudo=leaf-bot' '{"body":"I counted three leaves"}' >/dev/null
call cid POST /repos/bob/garden/issues/1/comments '{"body":"What a nice garden"}' >/dev/null
call cid POST /repos/bob/garden/pulls/1/reviews "{\"event\":\"COMMENT\",\"body\":\"\",\"commit_id\":\"$head\",\"comments\":[{\"path\":\"src/garden.txt\",\"new_position\":5,\"body\":\"Why five in letters?\"}]}" >/dev/null
call bob POST /repos/bob/garden/pulls/1/requested_reviewers '{"reviewers":["ann"]}' >/dev/null

# 2: of Ann, with many files and a check that fails
open ann lawn 'Sow the lawn' 'Forty-five blades.'
call bob POST /repos/bob/garden/issues/2/labels "{\"labels\":[$bug]}" >/dev/null
call bob POST "/repos/bob/garden/statuses/$(git -C "$work" rev-parse lawn)" '{"state":"failure","context":"build","description":"It does not build"}' >/dev/null

# 3: a draft, 4: closed, 5: merged, 6: in conflict with what was merged
open bob fence 'WIP: Paint the fence' ''
open bob shed 'Dig the shed' ''
open bob pond 'Dig the pond' ''
call bob PATCH /repos/bob/garden/pulls/4 '{"state":"closed"}' >/dev/null
open bob path 'Lay the path' ''
for _ in $(seq 1 300); do call bob POST /repos/bob/garden/pulls/5/merge '{"Do":"merge"}' >/dev/null 2>&1 && break; sleep 0.1; done

# A private repository with a picture that only a signed-in person may open
call bob PUT /repos/bob/cellar/collaborators/ann '{"permission":"read"}'
until_there /repos/bob/cellar/branches/wine
call bob POST /repos/bob/cellar/pulls '{"head":"wine","base":"main","title":"Store the wine","body":"x"}' >/dev/null
printf 'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP4z8CAB+GTG8HSALfKY52fTcuYAAAAAElFTkSuQmCC' | base64 -d > "$folder/wine.png"
picture=$(printf 'header = "Authorization: token %s"\n' "$(cat "$folder/bob.token")" | curl -sS -q -K - -F "attachment=@$folder/wine.png;type=image/png" "$api/repos/bob/cellar/issues/1/assets" | sed -n 's/.*"browser_download_url":"\([^"]*\)".*/\1/p')
call bob PATCH /repos/bob/cellar/pulls/1 "{\"body\":\"The shelf: ![shelf]($picture)<!-- nobody sees this --><details><summary>More</summary>Cool and dark</details>\"}" >/dev/null
