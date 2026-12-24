#!/usr/bin/env bash
# Issues for the journey, at a forge that `forge.sh` runs on this machine.
#   forge_issues.sh orchard FOLDER PORT   the repository bob/orchard with templates, labels, a long talk and a pull request
#   forge_issues.sh grove FOLDER PORT     the repository bob/grove with 230 issues
#   forge_issues.sh both FOLDER PORT      both, at the same time
set -euo pipefail
what=$1 folder=$2 port=$3
api="http://127.0.0.1:$port/api/v1"
for _ in $(seq 1 1200); do curl -sq -o /dev/null "$api/version" && break; sleep 0.2; done
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0

# call WHO METHOD PATH [BODY]: the token goes to the input of curl, so no list of programs shows it.
call() {
    local out
    out=$(printf 'header = "Authorization: token %s"\n' "$(cat "$folder/$1.token")" | curl -sS -q -K - --fail-with-body -X "$2" -H 'Content-Type: application/json' "$api$3" ${4:+--data-binary "$4"}) || { echo "$2 $3: $out" >&2; return 1; }
    printf '%s' "$out"
}
# many HOW_MANY COMMAND: a few at the same time, because each one takes a moment
export -f call
export folder api
many() { seq 1 "$1" | xargs -P 4 -I{} bash -c "$2 >/dev/null"; }
number() { sed -n 's/^{"id":\([0-9]*\).*/\1/p'; }

if [[ $what == both ]]; then
    "$0" grove "$folder" "$port" &
    "$0" orchard "$folder" "$port"
    wait $!
    exit
fi
if [[ $what == grove ]]; then
    call bob POST /user/repos '{"name":"grove"}' >/dev/null
    many 230 'call bob POST /repos/bob/grove/issues "{\"title\":\"Tree {}\"}"'
    exit
fi

work=$folder/orchard
export GIT_AUTHOR_NAME=bob GIT_AUTHOR_EMAIL=bob@example.com GIT_COMMITTER_NAME=bob GIT_COMMITTER_EMAIL=bob@example.com
start=.gitea
mkdir -p "$work/$start/issue_template"
cat > "$work/$start/issue_template/pest.md" <<'MD'
---
name: Pest
about: Something eats the trees
title: "Pest: "
labels:
  - pests
assignees:
  - ann
---

### What eats them

### Since when
MD
cat > "$work/$start/issue_template/harvest.yaml" <<'YAML'
name: Harvest
about: Ask for a harvest
title: "Harvest: "
labels: ["ripe"]
body:
  - type: input
    id: tree
    attributes:
      label: Which tree
      description: Its number is on the trunk.
      placeholder: "12"
    validations:
      required: true
  - type: dropdown
    id: tool
    attributes:
      label: Tool
      options: [Ladder, Basket]
  - type: checkboxes
    id: ready
    attributes:
      label: Ready
      options:
        - label: I looked at the fruit
YAML
printf 'blank_issues_enabled: false\n' > "$work/$start/issue_template/config.yaml"
printf '# Orchard\n' > "$work/README.md"
git -C "$work" init -q -b main
git -C "$work" add -A
git -C "$work" commit -qm 'Plant the orchard'
call bob POST /user/repos '{"name":"orchard","default_branch":"main"}' >/dev/null
to="http://bob:$(cat "$folder/bob.token")@127.0.0.1:$port/bob/orchard.git"
git -C "$work" push -q "$to" HEAD:refs/heads/main 2>/dev/null
# Ann and Cid with their tokens. A new token can only be made with the password.
for name in ann cid; do
    call bob POST /admin/users "{\"username\":\"$name\",\"email\":\"$name@example.com\",\"password\":\"journey-$name-1\",\"must_change_password\":false}" >/dev/null
    printf 'user = "%s:journey-%s-1"\n' $name $name | curl -sS -q -K - --fail-with-body -X POST -H 'Content-Type: application/json' --data-binary '{"name":"journey","scopes":["all"]}' "$api/users/$name/tokens" |
        grep -oE '"sha1":"[0-9a-f]{40}"' | cut -d'"' -f4 > "$folder/$name.token"
    call bob PUT "/repos/bob/orchard/collaborators/$name" '{"permission":"write"}'
done
r=/repos/bob/orchard
bug=$(call bob POST $r/labels '{"name":"bug","color":"#d73a4a","description":"Something is broken"}' | number)
call bob POST $r/labels '{"name":"pests","color":"#8250df"}' >/dev/null
call bob POST $r/labels '{"name":"ripe","color":"#0e8a16"}' >/dev/null

# 1: with everything
call cid POST $r/issues "{\"title\":\"Apples fall too early\",\"body\":\"They fall in **July**.\\n\\n- [ ] Look at the roots\",\"labels\":[$bug],\"assignees\":[\"bob\"]}" >/dev/null
call bob POST $r/issues/1/comments '{"body":"The *third* tree is the worst"}' >/dev/null
call bob POST $r/issues/1/reactions '{"content":"heart"}' >/dev/null
call bob PATCH $r/issues/1 '{"title":"Apples fall in July"}' >/dev/null
# 2: closed, 3: names Ann, 4: a long talk
call bob POST $r/issues '{"title":"Count the pears","body":"There are many"}' >/dev/null
call bob PATCH $r/issues/2 '{"state":"closed"}' >/dev/null
call cid POST $r/issues '{"title":"Ask about plums","body":"@ann knows them. See #1."}' >/dev/null
call cid POST $r/issues/3/comments "{\"body\":\"The pears are in http://127.0.0.1:$port/bob/orchard/issues/2 already\"}" >/dev/null
call cid POST $r/issues '{"title":"A long talk","body":"About quinces"}' >/dev/null
many 60 'call cid POST /repos/bob/orchard/issues/4/comments "{\"body\":\"quince number {}\"}"'
# 5: a pull request that closes the first one
git -C "$work" checkout -q -b net
echo 'A net' > "$work/net.txt"
git -C "$work" add -A
git -C "$work" commit -qm 'Hang a net'
git -C "$work" push -q "$to" HEAD:refs/heads/net 2>/dev/null
call bob POST $r/pulls '{"head":"net","base":"main","title":"Hang a net","body":"Fixes #1"}' >/dev/null
