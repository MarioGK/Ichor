import { checkout } from "./repair-admission.ts"
import { run } from "./servers.ts"
import type { Server } from "./types.ts"

/** Shared by the read-only probe and cleanup under ready()'s project lock. */
export const threadGitSafety = `
export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_NO_REPLACE_OBJECTS=1
workspace() {
  [ -r "$d" ] && [ -x "$d" ] && [ -r "$d/.git" ] && [ -x "$d/.git" ] &&
  [ "$(realpath -e "$d")" = "$d" ] &&
  [ "$(git -C "$d" rev-parse --show-toplevel)" = "$d" ] &&
  [ "$(git -C "$d" rev-parse --absolute-git-dir)" = "$d/.git" ] &&
  [ "$(realpath -e "$d/.git")" = "$d/.git" ]
}

# Git can silently omit an unreadable registration. Require one complete
# stanza per administrative directory, plus the main checkout.
listing() {
  local count=1 entry list
  if [ -e "$d/.git/worktrees" ]; then
    [ -r "$d/.git/worktrees" ] && [ -x "$d/.git/worktrees" ] || return 1
    for entry in "$d/.git/worktrees"/*; do
      [ -e "$entry" ] || continue
      [ -d "$entry" ] && [ -r "$entry/HEAD" ] && [ -r "$entry/gitdir" ] || return 1
      count=$((count+1))
    done
  fi
  list=$(git -C "$d" worktree list --porcelain 2>&1 9>&-) || return 1
  awk -v n="$count" -v main="$d" '
    BEGIN { RS=""; FS="\\n" }
    NR==1 && $1!="worktree " main { exit 1 }
    index($1,"worktree /")!=1 || seen[$1]++ || $2 !~ /^HEAD [0-9a-f]+$/ ||
      (length($2)!=45 && length($2)!=69) { exit 1 }
    $3!="detached" && index($3,"branch refs/heads/")!=1 { exit 1 }
    { for(i=4;i<=NF;i++) if ($i !~ /^(locked|prunable)( |$)/) exit 1 }
    END { if(NR!=n) exit 1 }
  ' <<< "$list" || return 1
  printf '%s\\n' "$list"
}

registered() {
  awk -v p="$2" -v b="$3" -v h="$4" '
    /^worktree / { path=substr($0,10) }
    /^HEAD / { head=substr($0,6) }
    $0=="branch " b { count++; if(path==p && head==h) matched=1 }
    END { exit !(matched && count==1) }
  ' <<< "$1"
}

idle() {
  local f
  for f in "$1"/{locked,*.lock,MERGE_HEAD,CHERRY_PICK_HEAD,REVERT_HEAD,REBASE_HEAD,BISECT_START,rebase-apply,rebase-merge,sequencer} "$d/.git/$2.lock" "$d/.git/packed-refs.lock"; do
    if [ -e "$f" ] || [ -L "$f" ]; then return 1; fi
  done
}

identity() {
  local admin
  workspace && [ "$(realpath -e "$1")" = "$1" ] && [ -f "$1/.git" ] && [ ! -L "$1/.git" ] &&
  [ "$(git -C "$1" rev-parse --show-toplevel)" = "$1" ] &&
  [ "$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)" = "$d/.git" ] &&
  admin=$(git -C "$1" rev-parse --absolute-git-dir) || return 1
  [[ "$admin" == "$d/.git/worktrees/"* ]] && [ "$(realpath -e "$admin")" = "$admin" ] &&
  [ "$(cat "$admin/gitdir")" = "$1/.git" ] &&
  [ "$(git -C "$1" symbolic-ref -q HEAD)" = "$2" ] &&
  [ "$(git -C "$1" rev-parse --verify HEAD)" = "$3" ] && idle "$admin" "$2" &&
  stat -c '%d:%i' "$1" "$admin"
}

clean_tree() {
  local status env_files f
  status=$(git -C "$1" status --porcelain --untracked-files=all --ignore-submodules=none 2>&1) &&
  [ -z "$status" ] || return 1
  env_files=$(git -C "$1" -c core.quotePath=false ls-files -o -i --exclude-standard -- ':(glob)**/.env*' ':(exclude,glob)**/node_modules/**' 2>&1) || return 1
  if [ -n "$env_files" ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      if [ -s "$1/$f" ] || [ ! -r "$1/$f" ] || [ -L "$1/$f" ]; then return 1; fi
    done <<< "$env_files"
  fi
}

# A cached remote-tracking ref alone cannot prove the branch still exists.
on_origin() {
  local oid ref cached
  # Most task commits are themselves the tip of a branch.
  if grep -q "^$1[[:space:]]refs/heads/" <<< "$advertised"; then return 0; fi
  # A cached origin ref containing $1 proves reachability if it still matches live $advertised.
  if cached=$(git -C "$d" for-each-ref --contains "$1" --format='%(objectname) refs/heads/%(refname:lstrip=3)' 'refs/remotes/origin/' 2>/dev/null) && [ -n "$cached" ]; then
    if printf '%s\\n' "$cached" | awk '
      NR==FNR { if (NF==2 && $2 != "refs/heads/HEAD" && $1 ~ /^([0-9a-f]{40}|[0-9a-f]{64})$/) adv[$1 " " $2]=1; next }
      NF==2 && adv[$1 " " $2] { found=1; exit }
      END { exit !found }
    ' <(printf '%s\\n' "$advertised") -; then
      return 0
    fi
  fi
  # Fallback: check main/master first, then remaining advertised branches.
  while read -r oid ref; do
    case "$ref" in
      refs/heads/main|refs/heads/master)
        [[ "$oid" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || continue
        if git -C "$d" merge-base --is-ancestor "$1" "$oid" 2>/dev/null; then return 0; fi
        ;;
    esac
  done <<< "$advertised"
  while read -r oid ref; do
    case "$ref" in
      refs/heads/main|refs/heads/master) continue ;;
      refs/heads/*) ;;
      *) continue ;;
    esac
    [[ "$oid" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || continue
    if git -C "$d" merge-base --is-ancestor "$1" "$oid" 2>/dev/null; then return 0; fi
  done <<< "$advertised"
  return 1
}
`

const verify = `set -e
${threadGitSafety}
d="$HOME/ichor/projects/$ID"
root="\${T3CODE_HOME:-$HOME/.t3}/worktrees"
ref="refs/heads/$BRANCH"
git check-ref-format "$ref"
workspace
exec 9>>"$d.lock"
flock -n -E 42 9 || {
  if [ "$?" = 42 ]; then echo @checkout-busy; fi
  exit 1
}
snapshot() {
  local list path head refs
  workspace || return 1
  list=$(listing) || return 1
  path=$(awk -v b="$ref" '/^worktree / {p=substr($0,10)} $0=="branch " b {print p}' <<< "$list") || return 1
  refs=$(git -C "$d" for-each-ref --format='%(objectname) %(refname)' "$ref" 2>&1) || return 1
  head="\${refs%% *}"
  if [ -n "$refs" ]; then
    [ "$refs" = "$head $ref" ] && [ "$(git -C "$d" rev-parse --verify "$ref^{commit}")" = "$head" ] || return 1
  fi
  if [ -n "$path" ]; then
    [[ "$path" == "$root/"* ]] && [ -n "$head" ] && { [ -z "$WT" ] || [ "$WT" = "$path" ]; } || return 1
    registered "$list" "$path" "$ref" "$head" || return 1
    clean_tree "$path" && identity "$path" "$ref" "$head" || return 1
  else
    if [ -n "$WT" ]; then
      [[ "$WT" == "$root/"* ]] && [ "$(realpath -m "$WT")" = "$WT" ] &&
      [ ! -e "$WT" ] && [ ! -L "$WT" ] || return 1
      local parent="\${WT%/*}"
      while [ ! -e "$parent" ]; do [ ! -L "$parent" ] || return 1; parent="\${parent%/*}"; done
      [ -d "$parent" ] && [ -x "$parent" ] && [ -r "$parent" ] || return 1
    fi
    [ -n "$head$COMMIT" ] && idle "$d/.git" "$ref" || return 1
  fi
  printf '%s\\nhead=%s\\n' "$path" "$head"
}
before=$(snapshot)
head="\${before##*head=}"
advertised=$(git -C "$d" ls-remote --heads origin 9>&-)
if [ -n "$head" ]; then on_origin "$head"; fi
if [ -n "$COMMIT" ]; then
  [ "$(git -C "$d" rev-parse --verify "$COMMIT^{commit}")" = "$COMMIT" ]
  on_origin "$COMMIT"
fi
after=$(snapshot)
[ "$before" = "$after" ]
echo @saved
`

export async function checkSavedThread(
  s: Server, projectId: string, branch: string, worktreePath: string | null | undefined, commit?: string,
): Promise<{ ok: true } | { ok: false; why: string; deferred?: true }> {
  const fail = { ok: false as const, why: "Could not verify a clean work folder and saved commits on origin" }
  if (!/^[\w.-]+$/.test(projectId) || projectId === "." || projectId === ".." ||
      !/^ichor\/[\w.-]+$/.test(branch) || (commit !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) ||
      (worktreePath != null && (!worktreePath.startsWith("/") || /[\0\r\n\t]/.test(worktreePath)))) return fail
  const r = await checkout(s, projectId, () => run(s, verify, { ID: projectId, BRANCH: branch, WT: worktreePath ?? "", COMMIT: commit ?? "" }))
    .catch(() => undefined)
  if (!r || r.lost || r.notStarted || (!r.ok && !r.err && r.out.trim() === "@checkout-busy"))
    return { ...fail, deferred: true }
  return r?.ok && !r.lost && r.out.trim() === "@saved" && !r.err ? { ok: true } : fail
}
