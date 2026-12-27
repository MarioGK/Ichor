import { git } from "../git.ts"
import { all } from "../store.ts"
import type { Project } from "../types.ts"
import type { Kept } from "./kept.ts"

const oid = (s?: string): s is string => !!s && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s)
const reviewed = (q: Kept) => q.tip ?? q.passed ?? q.commit

/** The target may have advanced since the push. A tested tree can also have been
 * rebuilt as a different merge, so only commits reachable from the target count. */
export async function recoverRelease(p: Project, q: Kept): Promise<{ commit: string; base?: string; tip: string } | undefined> {
  const tip = reviewed(q)
  if (q.project !== p.id || !oid(tip)) return
  const peers = (all("quest") as Kept[]).filter(o => o.project === p.id && o.n !== q.n)
  // One quest may have been saved before its companions. Only use a peer's
  // group as a hint. Both its release and this quest's tip must still verify.
  const tracked = peers.find(o => o.tip && o.base && o.tested?.with.includes(q.n) && o.commit === o.tested.commit)
  const tested = q.tested?.with.includes(q.n) ? q.tested : tracked?.tested
  const group = peers.filter(o => tested?.with.includes(o.n))
  const recorded = q.tip || q.base || (q.pushed && q.commit !== tip) ? q.commit : undefined
  const mate = group.find(o => o.commit === tested?.commit && o.base && o.tip)
  const candidates = [recorded, tested?.commit === tip && !tested.base ? undefined : tested?.commit].filter(oid)
  const bases = [q.base, mate?.base, tested?.base].filter(oid)
  const tips = [tip, ...group.map(reviewed).filter(oid)]
  const r = await git(p, `target=$(git rev-parse --verify "refs/remotes/origin/$MAIN")
git merge-base --is-ancestor "$TIP" "$target" || exit 1
release=""
for c in $CANDIDATES; do
  if git merge-base --is-ancestor "$TIP" "$c" && git merge-base --is-ancestor "$c" "$target"; then
    release=$c
    break
  fi
done
# Without a reachable saved merge, find where the exact tip entered target history.
first() {
  local c=$1 t=$2 parent
  while parent=$(git rev-parse -q --verify "$c^1"); do
    git merge-base --is-ancestor "$t" "$parent" || break
    c=$parent
  done
  echo "$c"
}
if [ -z "$release" ]; then release=$(first "$target" "$TIP"); fi
for b in $BASES; do
  if git merge-base --is-ancestor "$b" "$release" && ! git merge-base --is-ancestor "$TIP" "$b"; then
    echo "@release $release $b"
    exit 0
  fi
done
# Older groups kept only the tested head. Walk back to the earliest member
# actually present in that head, including members already marked delivered.
start=$release
for t in $TIPS; do
  if git merge-base --is-ancestor "$t" "$start"; then start=$(first "$start" "$t"); fi
done
base=$(git rev-parse -q --verify "$start^1" || true)
echo "@release $release $base"`, {
    TIP: tip, CANDIDATES: candidates.join(" "), BASES: bases.join(" "), TIPS: tips.join(" "),
  })
  const match = r.ready && r.ok && /^@release ([a-f0-9]{40,64})(?: ([a-f0-9]{40,64}))?$/m.exec(r.out)
  if (match) return { commit: match[1]!, ...(match[2] && { base: match[2] }), tip }
}
