/** On an owned worker only. Use the configured origin by name. No URLs, keys, prompts or Git diagnostics in the reply. */
import { gitRead } from "./git.ts"
import { requireProof, sha256, stamp, type Approval } from "./rental-archive-proof.ts"
import type { Project } from "./types.ts"

const verify = `set -eo pipefail
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
[ "$(git rev-parse --is-shallow-repository)" = false ]
[ ! -s "$(git rev-parse --git-path info/grafts)" ]
for mode in "" "--push"; do
  address=$(git remote get-url $mode --all origin)
  [ "$(printf %s "$address" | sha256sum | cut -d' ' -f1)" = "$EXPECTED" ]
done
refs=$(git -c http.followRedirects=false ls-remote --refs origin)
if [ "$RESTORE" = yes ]; then
  # Fetch into an empty object database. Never borrow objects from the owned clone.
  format=$(git rev-parse --show-object-format)
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
  git init --quiet --bare --template= --object-format="$format" "$scratch"
  cd "$scratch"
  git -c core.hooksPath=/dev/null -c http.followRedirects=false -c fetch.fsckObjects=true \
    fetch --quiet --no-tags --no-write-fetch-head -- "$address" 'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'
  [ "$(git rev-parse --is-shallow-repository)" = false ]
  git fsck --full --strict --no-dangling >/dev/null
  restored=$(git for-each-ref --format='%(objectname)%09%(refname)' refs/heads refs/tags)
  [ "$restored" = "$(awk '$2 ~ /^refs\\/(heads|tags)\\//' <<< "$refs")" ]
  refs=$restored
fi
tip() { awk -v ref="refs/heads/$1" '$2==ref { print $1 }' <<< "$refs"; }
main=$(tip "$MAIN")
[[ "$main" =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]]
while read -r branch; do
  [ -n "$branch" ] || continue
  [ -z "$(tip "$branch")" ] && [ -z "$(tip "$branch-parked")" ] || exit 1
done <<< "$LAUNCHES"
while read -r oid branch; do
  [ -n "$oid" ] || continue
  if git merge-base --is-ancestor "$oid" "$main" 2>/dev/null; then continue; fi
  [ -n "$branch" ]
  if [ "$branch" = '*' ]; then
    awk -v oid="$oid" '$1==oid {found=1} END {exit !found}' <<< "$refs"
    continue
  fi
  at=$(tip "$branch")
  [[ "$at" =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]]
  [ "$at" = "$oid" ] || git merge-base --is-ancestor "$oid" "$at"
done <<< "$COMMITS"
printf '@verified %s %s\\n' "$main" "$(printf %s "$refs" | sha256sum | cut -d' ' -f1)"`

export async function verifyArchiveOrigin(p: Project, proof: Approval) {
  const launches = proof.target.members.flatMap(m => m.launch ? [m.launch.branch] : [])
  const commits = new Set(proof.target.members.map(m => m.commit))
  const covered = new Set(proof.checkouts.filter(x => x.saved === "origin").map(x => x.tip))
  for (const oid of proof.originTargets) if (!covered.has(oid)) commits.add(oid + " *")
  for (const c of proof.checkouts) if (c.saved === "origin") commits.add(c.tip + " " + c.branch)
  const result = await gitRead(p, verify, { EXPECTED: sha256(p.url), RESTORE: proof.bundle ? "no" : "yes", COMMITS: [...commits].join("\n"),
    LAUNCHES: launches.join("\n") }, { noFetch: true }).catch(() => undefined)
  const main = result?.ok && result.ready && !result.lost && /^@verified ((?:[a-f0-9]{40}|[a-f0-9]{64}) [a-f0-9]{64})$/.exec(result.out.trim())?.[1]
  requireProof(main, "Could not confirm the intended Git remote, saved commits or separate launch refs.")
  return stamp([proof.target.repository, main, [...commits], launches])
}
