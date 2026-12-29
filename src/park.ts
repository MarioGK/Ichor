/** Unfinished work of a run, parked in the repository and picked up again. */
import { seraphRuns } from "./seraphim.ts"
import { run, type Ran } from "./servers.ts"
import { all, get } from "./store.ts"
import { recoveryPass } from "./parked-rental.ts"
import { backupCandidates, type Backup } from "./worker-backup.ts"
import { fileVersions, terminal } from "./worker-terminal-probe.ts"
import type { Run, Server } from "./types.ts"

const short = (r: Ran) => (r.err || r.out).trim().slice(0, 300) || "no word from it"

/** What looks like a key. A parked commit goes to the repository, where a key must never land. */
const KEYS = "-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40}|(^|[^A-Za-z0-9_-])sk[-_](ant-|proj-|live_|svcacct-)?[A-Za-z0-9_-]{32}|xox[abpr]-[A-Za-z0-9-]{20}|AIza[0-9A-Za-z_-]{35}|tskey-[a-z]+-[A-Za-z0-9-]{16}|_authToken=[A-Za-z0-9+/=_-]{20}"

const PARKED_PREFIX = "refs/ichor/parked/"

const IGNORED_ENV = `  lost=$(git ls-files -o -i --exclude-standard -- ':(glob)**/.env*' ':(exclude,glob)**/node_modules/**' | while IFS= read -r f; do
    case "$f" in *.example|*.sample|*.template) continue ;; esac
    if [ -s "$f" ] && ! cmp -s "$f" "$d/$f"; then printf '%s ' "$f"; fi
  done)
  [ -z "$lost" ] || { no "Git ignores \${lost}and it exists nowhere else"; return; }
`
const SCAN_COMMITS = `  # Everything that the repository does not have yet, also from commits in between.
  bad=$(set -o pipefail
  git -c core.quotePath=false rev-list --objects "$c" --not --remotes | while read -r oid path; do
    [ -n "$path" ] || continue
    kind=$(git cat-file -t "$oid") || exit 2
    [ "$kind" = blob ] || continue
    case "\${path##*/}" in
      *.example|*.sample|*.template) ;;
      .env|.env.*|*.pem|*.key|*.p12|*.pfx|id_rsa|id_ed25519|.netrc|credentials.json) printf '%s\\n' "$path"; continue ;;
    esac
    # Only the exact three reviewed redaction examples in Ichor's smoke test.
    # Hash all matching lines together, including their surrounding text. Any new match blocks the push.
    if [ "$path" = deploy/smoke.ts ]; then
      digest=$(git cat-file blob "$oid" | { LC_ALL=C grep -aE -e "$KEYS" || [ "$?" = 1 ]; } | sha256sum) || exit 2
      case "$digest" in
        da6471285b6b810c607fbd38d528cde8b301c1d6f90dcc5c5bcc5236b7d21b0e" "*) continue ;;
      esac
    fi
    git cat-file blob "$oid" | LC_ALL=C grep -aE -e "$KEYS" >/dev/null
    codes=("\${PIPESTATUS[@]}")
    [ "\${codes[0]}" = 0 ] && [ "\${codes[1]}" -le 1 ] || exit 2
    if [ "\${codes[1]}" = 0 ]; then printf '%s\\n' "$path"; fi
  done | awk '!seen[$0]++ { printf "%s ", $0 }') || { no "Git could not check all files for keys"; return; }
  [ -z "$bad" ] || { no "\${bad}looks like it holds a key"; return; }
`

// Match the raw project URL before allowing exactly the rewrite installed by
// elastic.ts. The worker's Git configuration cannot select its own relay.
export function relayUrl(s: Server, id: string, url: string) {
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)$/.exec(url)?.[1]
  if (!repo || s.rented?.project !== id || !process.env.ICHOR_ORIGIN) return ""
  return new URL(process.env.ICHOR_ORIGIN).origin + "/relay/git/" + repo
}

export const ORIGIN = `origin_ok() {
  [ -n "$URL" ] && [ "$(git config --get-all remote.origin.url)" = "$URL" ] || return 1
  local push fetch raw
  if raw=$(git config --get-all remote.origin.pushurl); then [ "$raw" = "$URL" ] || return 1
  else [ "$?" = 1 ] || return 1; fi
  fetch=$(git remote get-url --all origin) || return 1
  push=$(git remote get-url --push --all origin) || return 1
  [ "$fetch" = "$push" ] && { [ "$fetch" = "$URL" ] || { [ -n "$RELAY" ] && [ "$fetch" = "$RELAY" ]; }; }
}`

// A park pass cannot fetch. Git advertises existing refs before a push,
// including the current tip needed for a compare-and-swap update.
export const parkCommands = `# With a pass of Ichor's relay, that one is the password, and the stored one of the machine is left alone.
helper='!f() { [ "$1" != get ] || printf "username=ichor\\npassword=%s\\n" "$PARK_TOKEN"; }; f'
upload() {
  [ -n "$PARK_TOKEN" ] || { git push "$@"; return; }
  git -c "credential.$ICHOR_ORIGIN.helper=" -c "credential.$ICHOR_ORIGIN.helper=$helper" push "$@"
}
park_refs() (
  set -o pipefail
  [ -n "$PARK_TOKEN" ] || { git ls-remote --refs origin "$@"; return; }
  [ -n "$RELAY" ] && [ "$(git remote get-url --push --all origin)" = "$RELAY" ] || return 1
  printf 'list for-push\\n\\n' | git -c "credential.$ICHOR_ORIGIN.helper=" -c "credential.$ICHOR_ORIGIN.helper=$helper" remote-http origin "$RELAY" |
    while read -r tip name rest; do
      [ -n "$name" ] || continue
      for pattern in "$@"; do
        if [[ "$name" == $pattern ]]; then
          [[ "$tip" =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]] || exit 1
          printf '%s\\t%s\\n' "$tip" "$name"
          break
        fi
      done
    done
)`

const PARK = `export GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME=Ichor GIT_AUTHOR_EMAIL=ichor@localhost GIT_COMMITTER_NAME=Ichor GIT_COMMITTER_EMAIL=ichor@localhost
no() { echo "@no \${w##*/}: $1"; }
${parkCommands}
${ORIGIN}
finished() {
  VERIFY_WORK="$w"
  ${terminal}
}
park() {
  [ -z "$REVISION" ] || [ "$d" = "$HOME/ichor/projects/$ID" ] || return 0
  cd "$w" 2>/dev/null || return 0
  b=$(git symbolic-ref -q --short HEAD || git rev-parse --short HEAD)
  [ -z "$ONLY" ] || [ "$b" = "$ONLY" ] || return 0
${IGNORED_ENV}
  status=$(git status --porcelain) || { no "Git cannot read it"; return; }
  revision=""
  if [ -n "$VERIFY" ] && [ "$d" = "$HOME/ichor/projects/$ID" ]; then
    BRANCH="$b"
    THREAD=$(printf '%s\\n' "$VERIFY" | awk -v b="$b" '$1 == b { print $2; exit }')
    if [ -n "$THREAD" ]; then revision=$(finished) || revision=""; fi
  fi
  held=
  if [ -n "$HELD" ] && grep -Fxq -- "$b" <<< "$HELD"; then
    # Hand delivery cannot supersede an outstanding turn, pending start or local edits.
    [ -n "$revision" ] && [ -z "$status" ] && origin_ok || return 0
    flags=$(git ls-files -v) || return 0
    if grep -Eq '^[Sa-z] ' <<< "$flags"; then return 0; fi
    held=yes
  fi
  if [ -n "$REVISION" ]; then
    [ "$revision" = "@terminal $REVISION" ] && origin_ok || { no "The worker or checkout changed"; return; }
  fi
  [ -n "$revision" ] || [ -n "$status" ] || [ -n "$(git rev-list -n 1 HEAD --not --remotes)" ] || return 0
  # An own index, so that neither the folder nor what is staged changes.
  t=$(mktemp -d)
  cp "$(git rev-parse --git-path index)" "$t/index" 2>/dev/null
  tree=$(GIT_INDEX_FILE="$t/index" git add -A && GIT_INDEX_FILE="$t/index" git write-tree)
  rm -f "$t/index" "$t/index.lock"; rmdir "$t" 2>/dev/null || true
  [ -n "$tree" ] || { no "Git could not put its files together"; return; }
  c=$(git rev-parse HEAD)
  # A retry can park the same dirty checkout again after publishing NEW.
  export GIT_AUTHOR_DATE="2001-01-01T00:00:00Z" GIT_COMMITTER_DATE="2001-01-01T00:00:00Z"
  [ "$tree" = "$(git rev-parse 'HEAD^{tree}')" ] || c=$(git commit-tree "$tree" -p HEAD -m "Parked by Ichor") || { no "Git could not commit"; return; }
${SCAN_COMMITS}
  ref=$(printf '%s\\n' "$BRANCHES" | awk -v b="$b" '$1 == b { print $2; exit }')
  [ -n "$ref" ] || ref="${PARKED_PREFIX}$(printf %s "$b" | tr -c 'A-Za-z0-9_-' -)"
  force=-f
  if [ -n "$REVISION$held" ]; then
    [ "$(finished)" = "$revision" ] && origin_ok || { no "Edits changed during backup"; return; }
    previous=$(park_refs "$ref") || { no "Cannot check the earlier backup"; return; }
    [ -z "$held" ] || [ -z "$previous" ] || [ "$previous" = "$(printf '%s\\t%s' "$c" "$ref")" ] || return 0
    force="--force-with-lease=$ref:\${previous%%[[:space:]]*}"
  fi
  out=$(upload -q "$force" origin "$c:$ref" 2>&1) || { no "it could not be pushed: $(printf %s "$out" | tail -n 2 | tr '\\n' ' ')"; return; }
  if [ -n "$revision" ] && [ "$(finished)" = "$revision" ]; then
    echo "@verified $ref $c"
    if [ -n "$held" ] && origin_ok &&
       [ -z "$(git status --porcelain --untracked-files=all || echo unknown)" ]; then echo "@clean $ref $c"; fi
  fi
}
for d in "$HOME"/ichor/projects/*/; do
  d=\${d%/}
  [ -d "$d/.git" ] || continue
  exec 9>"$d.lock"; flock -w 60 9 || { echo "@no \${d##*/}: it is busy"; continue; }
  while IFS= read -r w; do
    [ "$w" = "$d" ] || (park) 9>&-
  done < <(git -C "$d" worktree list --porcelain | sed -n 's/^worktree //p')
  flock -u 9
done
echo @done`

/** A thread's id as a part of a ref name, where no colon may stand. */
const refName = (thread: string) => thread.replace(/[^A-Za-z0-9_-]/g, "-")
/** The Git ref where unfinished work of a run is parked. */
export const parkedRef = (r: Pick<Run, "thread">) => `${PARKED_PREFIX}${refName(r.thread)}`

type Pass = { origin: string; token: string }
/** Saves the uncommitted and unpushed work of every ichor worktree of a server, or only `only`'s, to refs/ichor/parked/<thread>. */
export async function park(s: Server, onlyOrPass?: Run | Pass, maybePass?: Pass, verify?: { project: string; revision: string }): Promise<{ ok: boolean; why?: string; copies?: Backup[]; commit?: string }> {
  const only = onlyOrPass && "thread" in onlyOrPass ? onlyOrPass : undefined
  const pass = onlyOrPass && "token" in onlyOrPass ? onlyOrPass : maybePass ?? (verify && recoveryPass(s, verify.project))
  const candidates = only ? [] : backupCandidates(s)
  const held = candidates.filter(x => x.held)
  const project = verify ? get("project", verify.project) : held.length && s.rented?.project ? get("project", s.rented.project) : undefined
  if (verify && (!only?.branch || !project || !/^[a-f0-9]{16}$/.test(verify.revision))) return { ok: false }
  if (only && !only.branch) return { ok: true }
  const runs = only
    ? [only]
    : [
        ...all("task").flatMap(t => [t.run, t.check]),
        ...all("quest").flatMap(q => [q.leader, q.judge, ...seraphRuns(q)]),
        ...all("project").flatMap(p => [p.god, p.memberGod]),
        ...all("routine").map(r => r.run),
      ]
  const branches = runs.filter((r): r is Run => !!r?.branch && (!!only || r.server === s.id)).sort((a, b) => b.started - a.started)
    .map(r => `${r.branch} ${parkedRef(r)}`).join("\n")
  const VERIFY = verify && only ? `${only.branch} ${only.thread}` : candidates.map(x => `${x.branch} ${x.thread}`).join("\n")
  const r = await run(s, PARK, {
    HELD: held.flatMap(x => x.launch ? [x.branch, x.launch] : [x.branch]).join("\n"),
    ID: project?.id ?? s.rented?.project ?? "", VERIFY, REVISION: verify?.revision ?? "",
    URL: project?.url ?? "", RELAY: project ? relayUrl(s, project.id, project.url) : "",
    BRANCHES: branches.slice(0, 60_000), KEYS, ONLY: only?.branch ?? "",
    ICHOR_ORIGIN: pass?.origin ?? "", PARK_TOKEN: pass?.token ?? "",
  }, "", 300_000).catch((e): Ran => ({ ok: false, out: "", err: String(e) }))
  const refused = r.out.split("\n").filter(l => l.startsWith("@no ")).map(l => l.slice(4))
  if (!r.ok || r.lost || !/^@done$/m.test(r.out)) refused.push(`The server ${s.id} did not finish: ${short(r)}`)
  if (refused.length) return { ok: false, why: refused.join("; ").slice(0, 600) }
  const verified = new Map([...r.out.matchAll(/^@verified (\S+) ([a-f0-9]{40}|[a-f0-9]{64})$/gm)].map(m => [m[1]!, m[2]!]))
  if (verify && only) {
    const commit = verified.get(parkedRef(only))
    return commit ? { ok: true, commit } : { ok: false, why: "The worker changed during backup." }
  }
  const copies = candidates.flatMap(x => {
    const commit = verified.get(parkedRef(x))
    const clean = x.held && r.out.split("\n").includes(`@clean ${parkedRef(x)} ${commit}`)
    return commit ? [{ ...x, commit, ...(clean && { clean: true }) }] : []
  })
  return { ok: true, ...(copies.length && { copies }) }
}

/** Runs under the per-clone lock in git.ts. Leave its checkout and index alone. */
export const PICKUP = `set -e
export GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
fail() { echo "Pickup $1" >&2; exit 1; }
dest="refs/heads/$NEW"
[ -n "$NEW" ] && [ -n "$B" ] || fail "lookup failed (missing branch)."
for ref in "$dest" "refs/heads/$B" \${OLD:+"refs/heads/$OLD"} \${PARKED:+"$PARKED"}; do
  git check-ref-format "$ref" 2>/dev/null || fail "lookup failed (invalid ref)."
done
case "$PARKED" in ""|refs/ichor/parked/*) ;; *) fail "lookup failed (invalid save ref)." ;; esac
# A single advertisement includes the retry even if fetch ran before another
# worker published it. Never infer remote absence from a tracking ref.
inspect() {
  refs=$(git ls-remote --refs origin 'refs/heads/*' "$PARKED" 2>/dev/null) ||
    refs=$(git ls-remote --refs origin 2>/dev/null) || fail "lookup failed (git ls-remote exited $?)."
  saved= published= previous= base= clean=
  while read -r oid ref; do
    [ -n "$ref" ] || continue
    if [ "$ref" = "$PARKED" ]; then saved=$oid; fi
    if [ "$ref" = "$dest" ]; then published=$oid; fi
    if [ "$ref" = "refs/heads/$OLD" ]; then previous=$oid; fi
    if [ "$ref" = "refs/heads/$B" ]; then base=$oid; fi
    if [[ "$ref" = refs/heads/* && "$oid" = "$SNAPSHOT" ]]; then clean=$ref; fi
  done <<< "$refs"
}
load_tip() {
  [[ "$1" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || fail "lookup failed (invalid revision)."
  if ! git cat-file -e "$1^{commit}" 2>/dev/null; then
    git fetch -q --no-tags origin "$2" 2>/dev/null || fail "fetch failed (cannot read $3)."
  fi
  [ "$(git cat-file -t "$1" 2>/dev/null)" = commit ] || fail "fetch failed ($3 missing or changed)."
}
ancestor() {
  git merge-base --is-ancestor "$1" "$2" 2>/dev/null && return 0
  [ "$?" = 1 ] || fail "merge-base failed (cannot verify ancestry)."
  return 1
}
# Across file splits shapes.ts answers merge-tree with a status only.
# Materialize that successful join in a disposable worktree, never in HEAD.
split_tree() (
  tmp=$(mktemp -d) || exit 2
  trap 'git worktree remove --force "$tmp/join" >/dev/null 2>&1 || true; rmdir "$tmp" 2>/dev/null || true' EXIT
  git worktree add -q --detach "$tmp/join" "$parked" || exit 2
  (cd "$tmp/join" && git merge -q --no-edit -m "Combine parked work with $OLD" "$old" >/dev/null &&
    git rev-parse 'HEAD^{tree}') || exit 2
)
inspect
old=$previous
quest=$base
copy=$saved
commit=$published
parked=$copy
if [ -z "$old" ] && [ -n "$OLD" ] && git show-ref --verify --quiet "refs/remotes/origin/$OLD" 2>/dev/null; then
  fail "lookup failed (previous branch disappeared)."
fi
if [ -n "$SNAPSHOT" ] && [ -z "$copy" ]; then
  [ -n "$clean" ] || fail "snapshot missing (no advertised copy)."
  parked=$SNAPSHOT
  load_tip "$parked" "$clean" snapshot
elif [ -n "$copy" ]; then
  load_tip "$copy" "$PARKED" save
fi
[ -z "$SNAPSHOT" ] || [ "$parked" = "$SNAPSHOT" ] || fail "snapshot revision mismatch."
[ -z "$EXPECTED_COPY" ] || [ "$parked" = "$EXPECTED_COPY" ] || fail "required save missing or changed."
[ -z "$old" ] || load_tip "$old" "refs/heads/$OLD" branch
[ -z "$commit" ] || load_tip "$commit" "$dest" destination
[ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = false ] || fail "merge-base failed (incomplete history)."
conflict=
if [ -n "$commit" ]; then
  [ -z "$parked" ] || ancestor "$parked" "$commit" || fail "destination lacks saved revision."
  if [ -n "$old" ] && ! ancestor "$old" "$commit"; then
    # A previous conflict leaves the two tips separate. A stale destination
    # that could merge cleanly is not evidence that this work was picked up.
    (git merge-tree --write-tree "$commit" "$old") >/dev/null 2>&1 8>/dev/null && fail "destination lacks previous branch."
    [ "$?" = 1 ] || fail "merge-tree failed (cannot verify conflict)."
    conflict=yes
  fi
elif [ -n "$parked" ]; then
  commit=$parked
  if [ -n "$old" ] && ! ancestor "$old" "$parked"; then
    if ancestor "$parked" "$old"; then
      commit=$old
    elif tree=$(git merge-tree --write-tree "$parked" "$old" 2>/dev/null 8>/dev/null); then
      export GIT_AUTHOR_NAME=Ichor GIT_AUTHOR_EMAIL=ichor@localhost GIT_COMMITTER_NAME=Ichor GIT_COMMITTER_EMAIL=ichor@localhost
      export GIT_AUTHOR_DATE="2001-01-01T00:00:00Z" GIT_COMMITTER_DATE="2001-01-01T00:00:00Z"
      if [ -z "$tree" ]; then
        tree=$(split_tree 2>/dev/null 8>/dev/null) || fail "merge failed (cannot join split files)."
      fi
      commit=$(git commit-tree "$tree" -p "$parked" -p "$old" -m "Combine parked work with $OLD" 2>/dev/null) || fail "commit-tree failed (cannot combine saves)."
    else
      [ "$?" = 1 ] || fail "merge-tree failed (cannot combine saves)."
      conflict=yes
    fi
  fi
elif [ -n "$old" ]; then
  [ -n "$base" ] || fail "merge-base failed (quest branch missing)."
  load_tip "$base" "refs/heads/$B" base
  if ! ancestor "$old" "$base"; then commit=$old; fi
fi
if [ -z "$commit" ]; then
  if git show-ref --verify --quiet "refs/remotes/origin/$NEW" 2>/dev/null; then
    fail "lookup failed (published work disappeared)."
  fi
  inspect
  [ "$base" = "$quest" ] && [ -z "$saved$published" ] && [ "$previous" = "$old" ] || fail "lookup failed (work changed)."
  echo @none
  exit 0
fi
if [ -z "$published" ]; then
  # Create only. A lost reply or a simultaneous identical publication is
  # successful only if the next advertisement proves the exact result.
  git push -q --force-with-lease="$dest:" origin "$commit:$dest" >/dev/null 2>&1 || true
fi
verify() {
  inspect
  [ "$published" = "$commit" ] || fail "push failed (destination missing or changed)."
  [ "$previous" = "$old" ] || fail "verification failed (previous branch changed)."
}
verify
if [ -n "$EXPECTED_COPY$SNAPSHOT" ] || [[ "$PARKED" = refs/ichor/parked/writer-* && -n "$copy" ]]; then
  [ "$saved" = "$copy" ] || fail "verification failed (required save changed)."
  [ -n "$copy$clean" ] || fail "verification failed (snapshot missing)."
elif [ -n "$saved" ]; then
  [ "$saved" = "$copy" ] || fail "verification failed (newer save)."
  # Reject retirement too if the push advertisement has a different destination.
  git push -q --atomic --force-with-lease="$dest:$commit" --force-with-lease="$PARKED:$copy" origin "$commit:$dest" ":$PARKED" >/dev/null 2>&1 || true
  verify
  [ -z "$saved" ] || fail "retirement failed (save retained or changed)."
fi
if [ -n "$conflict" ]; then echo "@conflict $OLD"; fi
echo "@from $commit"`

const PARKED_RE = PARKED_PREFIX.replaceAll("/", "\\/")
/** Script part for the end of a quest: deletes parked refs named in PARKED (whitespace-separated), ignoring missing ones. */
export const DROP_PARKED = `parked_want=$(printf '%s\\n' "\${PARKED:-}" | awk '{ for (i = 1; i <= NF; i++) if ($i ~ /^${PARKED_RE}[A-Za-z0-9_-]+$/ && !seen[$i]++) print $i }')
if [ -n "$parked_want" ]; then
  parked_have=$(git ls-remote origin -- $parked_want | awk -v want="$parked_want" 'BEGIN { n = split(want, a, /\\n/); for (i = 1; i <= n; i++) if (a[i] != "") ok[a[i]] = 1 } ok[$2] && !seen[$2]++ { print $2 }')
  [ -z "$parked_have" ] || git push -q origin --delete $parked_have
fi`

/** The immutable tip keeps three individually recoverable parents (tracked
 * working tree, index, original HEAD). Normal pickup never consumes these refs. */
const WRITER = `set -eo pipefail
export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0
d="$HOME/ichor/projects/$ID"
cd "$WORK"
no() { exit 1; }
${ORIGIN}
${parkCommands}
identity() {
  [ "$(pwd -P)" = "$WORK" ] || return 1
  [ "$(git rev-parse --show-toplevel)" = "$WORK" ] || return 1
  [ "$(git rev-parse --path-format=absolute --git-common-dir)" = "$d/.git" ] || return 1
  [ "$(git symbolic-ref HEAD)" = "refs/heads/$BRANCH" ] || return 1
  origin_ok
}
fingerprint() {
  identity || exit 1
${fileVersions}
}
identity
# Unmerged, skipped or ignored local work cannot be certified clean.
[ -z "$(git ls-files -u)" ]
flags=$(git ls-files -v)
if grep -Eq '^[Sa-z] ' <<< "$flags"; then exit 1; fi
${IGNORED_ENV}
before=$(fingerprint | sha256sum)
head=$(git rev-parse HEAD)
status=$(git status --porcelain --untracked-files=all)
localOnly=$(git rev-list -n 1 HEAD --not --remotes)
dirty=clean
[ -z "$status$localOnly" ] || dirty=changed
if [ -z "$SAVE" ]; then
  saved=none
  if [ "$VERIFY" = yes ]; then
    # An old remote-tracking ref alone cannot establish recoverability.
    refs=$(park_refs 'refs/heads/*' '${PARKED_PREFIX}writer-*')
    if [ "$UNPUBLISHED" = yes ]; then
      while read -r oid ref; do
        [ "$ref" != "refs/heads/$BRANCH" ] && [ "$ref" != "refs/heads/$BRANCH-parked" ] || exit 1
      done <<< "$refs"
    fi
    while read -r oid ref; do
      # Two worktrees at the same clean tip can also have a writer snapshot.
      # An exact handoff must verify the recorded copy, regardless of ref order.
      [ -z "$WANT_SAVED" ] || [ "$oid" = "$WANT_SAVED" ] || continue
      if [ "$oid" = "$head" ] && [ -z "$status" ]; then saved=$head; continue; fi
      [ "$ref" = "${PARKED_PREFIX}writer-$oid" ] || continue
      git cat-file -e "$oid^{commit}" 2>/dev/null || continue
      [ "$(git log -1 --format=%s "$oid")" = "Ichor writer untracked \${before%% *}" ] || continue
      [ "$(git rev-parse "$oid~3")" = "$head" ] || continue
      saved=$oid
      break
    done <<< "$refs"
  fi
  [ "$(fingerprint | sha256sum)" = "$before" ]
  echo "@writer \${before%% *} $dirty $saved"
  exit 0
fi
[ "$SAVE" = "\${before%% *}" ]
tmp=$(mktemp -d)
trap 'rm -f "$tmp/index" "$tmp/index.lock"; rmdir "$tmp"' EXIT
cp "$(git rev-parse --git-path index)" "$tmp/index"
export GIT_INDEX_FILE="$tmp/index"
export GIT_AUTHOR_NAME=Ichor GIT_AUTHOR_EMAIL=ichor@localhost GIT_COMMITTER_NAME=Ichor GIT_COMMITTER_EMAIL=ichor@localhost
export GIT_AUTHOR_DATE="2001-01-01T00:00:00Z" GIT_COMMITTER_DATE="2001-01-01T00:00:00Z"
c=$head
for layer in staged tracked untracked; do
  case "$layer" in tracked) git add -u ;; untracked) git add -A ;; esac
  entries=$(git ls-files -s)
  if grep -q '^160000 ' <<< "$entries"; then exit 1; fi
  tree=$(git write-tree)
  c=$(git commit-tree "$tree" -p "$c" -m "Ichor writer $layer $SAVE")
done
git diff --quiet
unset GIT_INDEX_FILE
${SCAN_COMMITS}
[ "$(fingerprint | sha256sum)" = "$before" ]
ref="${PARKED_PREFIX}writer-$c"
upload -q origin "$c:$ref"
[ "$(park_refs "$ref")" = "$(printf '%s\\t%s' "$c" "$ref")" ]
[ "$(fingerprint | sha256sum)" = "$before" ]
echo "@saved $c"`

export async function writerSnapshot(s: Server, id: string, url: string, branch: string, work: string, save = "", verify: boolean | string = false, unpublished = false) {
  const pass = save || verify ? recoveryPass(s, id, !!save) : undefined
  const r = await run(s, WRITER, { ID: id, URL: url, ICHOR_ORIGIN: pass?.origin ?? "", PARK_TOKEN: pass?.token ?? "",
    RELAY: relayUrl(s, id, url), BRANCH: branch, WORK: work, SAVE: save, VERIFY: verify ? "yes" : "no",
    WANT_SAVED: typeof verify === "string" ? verify : "", UNPUBLISHED: unpublished ? "yes" : "", KEYS }, "", 90_000)
  if (!r.ok || r.lost) return
  const line = r.out.trim()
  const found = /^@writer ([a-f0-9]{64}) (changed|clean) (none|[a-f0-9]{40,64})$/.exec(line)
  if (!save && found) return { fingerprint: found[1]!, changed: found[2] === "changed", saved: found[3] === "none" ? undefined : found[3] }
  const saved = /^@saved ([a-f0-9]{40,64})$/.exec(line)
  if (save && saved) return { fingerprint: save, changed: undefined, saved: saved[1]! }
}
