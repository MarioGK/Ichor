import { gitRead } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { parkedRef } from "../park.ts"
import type { Project } from "../types.ts"
import { branchOf, type Kept, type KeptTask } from "./kept.ts"

// mergeAndFinish fast-forwards to the first repair. Each later join has
// the previous tip on the left and exactly one remaining repair on the right.
const inspect = `export GIT_NO_REPLACE_OBJECTS=1
[ "$(git remote get-url origin)" = "$URL" ]
[ "$(git remote get-url --push origin)" = "$URL" ]
[ "$(git rev-parse --is-shallow-repository)" = false ]
read -ra branches <<< "$BRANCHES"
inspect() {
  git ls-remote --refs origin "refs/heads/$B" "refs/heads/$OLD" "refs/heads/$B-$N-*" "$PARKED" "\${branches[@]}"
}`

const verify = `${inspect}
before=$(inspect)
if [ -n "$FIRST" ]; then git merge-base --is-ancestor "$FIRST" "$SOURCE"; fi
git merge-base --is-ancestor "$SOURCE" "$QUEST"
if [ -z "$COMMITS" ]; then
  [ "$TIP" = "$QUEST" ]
  printf '%s\\n' "$before"
  exit 0
fi
declare -A remaining
for commit in $COMMITS; do
  git merge-base --is-ancestor "$QUEST" "$commit"
  remaining[$commit]=yes
done
tip=$TIP
while [ "\${#remaining[@]}" -gt 1 ]; do
  parents=$(git show -s --format='%T %P' "$tip")
  read -r tree left right extra <<< "$parents"
  [ -n "$right" ] && [ -z "$extra" ] || exit 1
  [ "\${remaining[$right]}" = yes ]
  unset 'remaining[$right]'
  base=$(git merge-base --all "$left" "$right")
  [ "$base" = "$QUEST" ]
  merged=$(git merge-tree --write-tree "$left" "$right")
  [ "$merged" = "$tree" ]
  tip=$left
done
[ "\${remaining[$tip]}" = yes ]
printf '%s\\n' "$before"`

export async function exactSiblingMerge(p: Project, q: Kept, t: KeptTask, siblings: KeptTask[], tip: string, pickup?: string,
  recheck?: () => Promise<boolean>) {
  if (siblings.length < 2 || !t.sleepCopy) return false
  return verifyMerge(p, q, t, siblings, tip, t.sleepCopy.commit, "", pickup, recheck)
}

// The original branch is already inside the quest tip. Any save, old
// destination or pickup is unexpected for a never-submitted owned repair.
export async function ownedSiblingMerge(p: Project, q: Kept, t: KeptTask, siblings: KeptTask[],
  tip: string, source: string, first: string, recheck: () => Promise<boolean>) {
  if (!first || !sameGitObjectFormat(first, source)) return false
  return verifyMerge(p, q, t, siblings, tip, source, first, undefined, recheck)
}

async function verifyMerge(p: Project, q: Kept, t: KeptTask, siblings: KeptTask[], tip: string,
  source: string, first: string, pickup?: string, recheck?: () => Promise<boolean>) {
  const B = branchOf(q), r = t.run!
  const commits = siblings.map(x => x.commit!)
  if (!sameGitObjectFormat(tip, source, q.commit, ...commits)) return false
  const branches = siblings.map(x => "refs/heads/" + x.run!.branch)
  const parked = parkedRef(r)
  const expected = [tip + "\trefs/heads/" + B, source + "\trefs/heads/" + r.branch, ...(!first ? [source + "\t" + parked] : []),
    ...branches.map((ref, i) => commits[i] + "\t" + ref)]
  if (pickup) expected.push(source + "\trefs/heads/" + pickup)
  const env = { URL: p.url, FIRST: first, SOURCE: source, QUEST: q.commit!, TIP: tip, B,
    N: String(t.n), OLD: r.branch!, PARKED: parked, COMMITS: commits.join(" "), BRANCHES: branches.join(" ") }
  const matches = (result: Awaited<ReturnType<typeof gitRead>>) =>
    result.ready && result.ok && result.out.trim().split("\n").sort().join("\n") === expected.sort().join("\n")
  if (!matches(await gitRead(p, verify, env, { need: [first, source, q.commit!, tip, ...commits] }))) return false
  if (recheck && !await recheck()) return false
  // A fetch or a long merge can outlive a remote change.
  return matches(await gitRead(p, inspect + "\ninspect", env))
}
