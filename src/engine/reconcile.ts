/** A lost push reply can leave a whole release on main without a delivery record. */
import { git } from "../git.ts"
import { probe } from "../going.ts"
import { all, get, manualOnly } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import type { Project } from "../types.ts"
import { once } from "../quests.ts"
import { fresh, tasksOf, type Kept } from "./kept.ts"
import { landed } from "./land.ts"
import { move } from "./record.ts"
import { riding } from "./turn.ts"

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
function interrupted(q: Kept) {
  if (q.state !== "stuck" || !sha.test(q.commit ?? "") || q.undo || q.broke || q.backWanted || q.reviewOnly
    || q.questions?.some(x => x.state === "open") || tasksOf(q).some(t => t.state !== "done")) return false
  const cause = q.events?.findLast(e => e.what === "stuck")?.cause
  return q.pushed ? cause === "live" : cause === "send" && q.passed === q.commit
}

// Never infer inclusion from a quest number, a branch name or a matching tree.
const VERIFY_RELEASE = `while read -r n tip tested base; do
  git merge-base --is-ancestor "$tip" "origin/$MAIN" || continue
  release=$tip
  if [ "$tested" != - ] && git merge-base --is-ancestor "$tip" "$tested" && git merge-base --is-ancestor "$tested" "origin/$MAIN"; then
    release=$tested
  fi
  if [ "$base" != - ] && { [ "$release" != "$tested" ] || ! git merge-base --is-ancestor "$base" "$release"; }; then base=-; fi
  if [ -n "$RUNNING" ]; then
    running=$(git rev-parse -q --verify "$RUNNING^{commit}") || continue
    git merge-base --is-ancestor "$release" "$running" && git merge-base --is-ancestor "$running" "origin/$MAIN" || continue
  fi
  echo "@found $n $release $base"
done <<< "$CANDIDATES"`

export async function reconcile(p: Project, group: Kept[], running = "", read = git) {
  group = group.filter(q => sha.test(q.commit ?? ""))
  if (!group.length) return
  const candidates = group.map(q => {
    const tested = !q.pushed && q.tested?.with.includes(q.n) ? q.tested : undefined
    return [q.n, q.commit, tested && sha.test(tested.commit) ? tested.commit : "-", tested?.base && sha.test(tested.base) ? tested.base : "-"].join(" ")
  })
  const r = await read(p, VERIFY_RELEASE, { CANDIDATES: candidates.join("\n"), RUNNING: running })
  const project = get("project", p.id)
  if (!r.ready || !r.ok || !project || project.archived || project.url !== p.url || project.branch !== p.branch || project.live !== p.live) return
  const groups = new Map<string, { quests: Kept[]; base?: string }>()
  for (const q of group) {
    const now = fresh(q)
    if (!now || now.state !== q.state || now.commit !== q.commit || now.pushed !== q.pushed) continue
    const match = new RegExp(`^@found ${q.n} ([a-f0-9]+) ([-a-f0-9]+)$`, "m").exec(r.out)
    if (!match || !sha.test(match[1]!)) continue
    if (now.state === "stuck") {
      if (!interrupted(now) || (now.pushed && !running)) continue
      clearQuestHelp(now.id)
      move(now, { help: undefined, advice: undefined, godNote: undefined })
    } else if (now.state !== "pushing" || now.reviewOnly) continue
    const release = match[1]!
    const batch: { quests: Kept[]; base?: string } = groups.get(release) ?? { quests: [], base: sha.test(match[2]!) ? match[2] : undefined }
    batch.quests.push(now, ...riding(now))
    groups.set(release, batch)
  }
  for (const [commit, batch] of groups) landed(project, batch.quests, commit, batch.base, undefined, !!running)
}

const next = new Map<string, number>()
export function reconcileTick(p: Project) {
  if (manualOnly || p.archived || (next.get(p.id) ?? 0) > Date.now()) return
  const group = (all("quest") as Kept[]).filter(q => q.project === p.id && interrupted(q))
  if (!group.length) return
  next.set(p.id, Date.now() + 60_000)
  once(`reconcile ${p.id}`, async () => {
    const response = p.live && group.some(q => q.pushed) ? await probe.running(p.live) : undefined
    const running = response && "commit" in response ? response.commit.trim().toLowerCase() : ""
    const sent = group.filter(q => !q.pushed)
    if (sent.length) await reconcile(p, sent)
    if (/^[a-f0-9]{7,64}$/.test(running)) await reconcile(p, group.filter(q => q.pushed), running)
  }, () => {})
}
