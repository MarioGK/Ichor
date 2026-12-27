/** Unfinished work of a run, parked in the repository and picked up again. */
import { run, type Ran } from "./servers.ts"
import { all, get } from "./store.ts"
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
function relayUrl(s: Server, id: string, url: string) {
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)$/.exec(url)?.[1]
  if (!repo || s.rented?.project !== id || !process.env.ICHOR_ORIGIN) return ""
  return new URL(process.env.ICHOR_ORIGIN).origin + "/relay/git/" + repo
}

const ORIGIN = `origin_ok() {
  [ -n "$URL" ] && [ "$(git config --get-all remote.origin.url)" = "$URL" ] || return 1
  local push fetch raw
  if raw=$(git config --get-all remote.origin.pushurl); then [ "$raw" = "$URL" ] || return 1
  else [ "$?" = 1 ] || return 1; fi
  fetch=$(git remote get-url --all origin) || return 1
  push=$(git remote get-url --push --all origin) || return 1
  [ "$fetch" = "$push" ] && { [ "$fetch" = "$URL" ] || { [ -n "$RELAY" ] && [ "$fetch" = "$RELAY" ]; }; }
}`

const PARK = `export GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME=Ichor GIT_AUTHOR_EMAIL=ichor@localhost GIT_COMMITTER_NAME=Ichor GIT_COMMITTER_EMAIL=ichor@localhost
no() { echo "@no \${w##*/}: $1"; }
# With a pass of Ichor's relay, that one is the password, and the stored one of the machine is left alone.
helper='!f() { [ "$1" != get ] || printf "username=ichor\\npassword=%s\\n" "$PARK_TOKEN"; }; f'
upload() {
  [ -n "$PARK_TOKEN" ] || { git push "$@"; return; }
  git -c "credential.$ICHOR_ORIGIN.helper=" -c "credential.$ICHOR_ORIGIN.helper=$helper" push "$@"
}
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
  # Repeating a verified pickup must produce the same commit for the same tree.
  if [ -n "$REVISION" ]; then
    export GIT_AUTHOR_DATE="2001-01-01T00:00:00Z" GIT_COMMITTER_DATE="2001-01-01T00:00:00Z"
  fi
  [ "$tree" = "$(git rev-parse 'HEAD^{tree}')" ] || c=$(git commit-tree "$tree" -p HEAD -m "Parked by Ichor") || { no "Git could not commit"; return; }
${SCAN_COMMITS}
  ref=$(printf '%s\\n' "$BRANCHES" | awk -v b="$b" '$1 == b { print $2; exit }')
  [ -n "$ref" ] || ref="${PARKED_PREFIX}$(printf %s "$b" | tr -c 'A-Za-z0-9_-' -)"
  force=-f
  if [ -n "$REVISION" ]; then
    [ "$(finished)" = "$revision" ] && origin_ok || { no "Edits changed during backup"; return; }
    previous=$(git ls-remote --refs origin "$ref") || { no "Cannot check the earlier backup"; return; }
    force="--force-with-lease=$ref:\${previous%%[[:space:]]*}"
  fi
  out=$(upload -q "$force" origin "$c:$ref" 2>&1) || { no "it could not be pushed: $(printf %s "$out" | tail -n 2 | tr '\\n' ' ')"; return; }
  if [ -n "$revision" ] && [ "$(finished)" = "$revision" ]; then echo "@verified $ref $c"; fi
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
  const pass = onlyOrPass && "token" in onlyOrPass ? onlyOrPass : maybePass
  const project = verify && get("project", verify.project)
  if (verify && (!only?.branch || !project || !/^[a-f0-9]{16}$/.test(verify.revision))) return { ok: false }
  if (only && !only.branch) return { ok: true }
  const runs = only
    ? [only]
    : [
        ...all("task").flatMap(t => [t.run, t.check]),
        ...all("quest").flatMap(q => [q.leader, q.judge]),
        ...all("project").flatMap(p => [p.god, p.memberGod]),
        ...all("routine").map(r => r.run),
      ]
  const branches = runs.filter((r): r is Run => !!r?.branch && (!!only || r.server === s.id)).sort((a, b) => b.started - a.started)
    .map(r => `${r.branch} ${parkedRef(r)}`).join("\n")
  const candidates = only ? [] : backupCandidates(s)
  const VERIFY = verify && only ? `${only.branch} ${only.thread}` : candidates.map(x => `${x.branch} ${x.thread}`).join("\n")
  const r = await run(s, PARK, {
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
    return commit ? [{ ...x, commit }] : []
  })
  return { ok: true, ...(copies.length && { copies }) }
}

/**
 * Runs behind GIT in git() of quests.ts: finds unfinished work of an earlier try (PARKED ref and/or origin/OLD)
 * and pushes it to refs/heads/NEW. Prints `@from <commit>` or `@none`; on a merge conflict parked wins and OLD is named.
 */
export const PICKUP = `: "\${B:?}" "\${NEW:?}"
list_parked() {
  # A failed filtered lookup is not proof of absence. Confirm against the
  # full advertisement before falling back to OLD or the quest branch.
  parked_ls=$(git ls-remote --refs origin "$PARKED") && return 0
  parked_ls=$(git ls-remote --refs origin) || {
    status=$?
    echo "Could not look up $PARKED (git ls-remote exited $status)." >&2
    exit "$status"
  }
}
has_parked() {
  [ -n "\${PARKED:-}" ] || return 1
  printf '%s\\n' "$parked_ls" | awk -v r="$PARKED" '$2 == r { found=1 } END { exit !found }'
}
del_parked() {
  [ -z "$EXPECTED_COPY" ] && [ -z "\${SNAPSHOT:-}" ] || return 0
  has_parked || return 0
  if ! git push -q --force-with-lease="$PARKED:$parked" origin ":$PARKED" 2>/dev/null; then
    list_parked
    if has_parked; then
      echo "Could not remove $PARKED." >&2
      exit 1
    fi
  fi
}
parked_ls=
if [ -n "\${PARKED:-}" ]; then
  list_parked
  if [ -n "\${SNAPSHOT:-}" ] && ! has_parked; then
    # Clean checkouts can be backed by an advertised branch tip.
    git for-each-ref --format='%(objectname)' refs/remotes/origin | grep -Fx "$SNAPSHOT" >/dev/null || exit 1
  fi
fi
old=
if [ -n "\${OLD:-}" ]; then
  old=$(git rev-parse -q --verify "refs/remotes/origin/$OLD" 2>/dev/null) || old=
fi
parked="\${SNAPSHOT:-}"
if has_parked; then
  git fetch -q origin "$PARKED"
  parked=$(git rev-parse FETCH_HEAD)
  [ -z "\${SNAPSHOT:-}" ] || [ "$parked" = "$SNAPSHOT" ] || exit 1
  [ -z "$EXPECTED_COPY" ] || [ "$parked" = "$EXPECTED_COPY" ] || exit 1
fi
if commit=$(git rev-parse -q --verify "refs/remotes/origin/$NEW" 2>/dev/null); then
  [ -z "$EXPECTED_COPY" ] || git merge-base --is-ancestor "$EXPECTED_COPY" "$commit" || exit 1
  # Never retire a different parked tip just because the retry already exists.
  [ -z "$parked" ] || git merge-base --is-ancestor "$parked" "$commit" || exit 1
  del_parked
  if [ -n "$old" ] && ! git merge-base --is-ancestor "$old" "$commit"; then
    echo "@conflict $OLD"
  fi
  echo "@from $commit"
  exit 0
fi
[ -z "$EXPECTED_COPY" ] || [ "$parked" = "$EXPECTED_COPY" ] || exit 1
if [ -n "$parked" ]; then
  if [ -n "$old" ] && ! git merge-base --is-ancestor "$old" "$parked"; then
    git checkout -q --detach "$parked"
    if git merge -q --no-edit -m "Combine parked work with $OLD" "$old" >/dev/null 2>&1; then
      commit=$(git rev-parse HEAD)
    else
      git merge --abort 2>/dev/null || true
      commit="$parked"
      echo "@conflict $OLD"
    fi
  else
    commit="$parked"
  fi
elif [ -n "$old" ] && ! git merge-base --is-ancestor "$old" "refs/remotes/origin/$B"; then
  commit="$old"
else
  echo "@none"
  exit 0
fi
git push -q origin "$commit:refs/heads/$NEW"
del_parked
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
    refs=$(git ls-remote --refs origin 'refs/heads/*' '${PARKED_PREFIX}writer-*')
    while read -r oid ref; do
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
git push -q origin "$c:$ref"
[ "$(git ls-remote --refs origin "$ref")" = "$(printf '%s\\t%s' "$c" "$ref")" ]
[ "$(fingerprint | sha256sum)" = "$before" ]
echo "@saved $c"`

export async function writerSnapshot(s: Server, id: string, url: string, branch: string, work: string, save = "", verify = false) {
  const r = await run(s, WRITER, { ID: id, URL: url, RELAY: relayUrl(s, id, url), BRANCH: branch, WORK: work, SAVE: save, VERIFY: verify ? "yes" : "no", KEYS }, "", 90_000)
  if (!r.ok || r.lost) return
  const line = r.out.trim()
  const found = /^@writer ([a-f0-9]{64}) (changed|clean) (none|[a-f0-9]{40,64})$/.exec(line)
  if (!save && found) return { fingerprint: found[1]!, changed: found[2] === "changed", saved: found[3] === "none" ? undefined : found[3] }
  const saved = /^@saved ([a-f0-9]{40,64})$/.exec(line)
  if (save && saved) return { fingerprint: save, changed: undefined, saved: saved[1]! }
}
