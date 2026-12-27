import { automationPaused, get, manualOnly } from "../store.ts"
import { inferStuckCause } from "../status.ts"
import { clearQuestHelp } from "../stuck.ts"
import { trying } from "../tryout.ts"
import type { Project } from "../types.ts"
import { fresh, hasLiveAgent, tasksOf, type Kept } from "./kept.ts"
import { deliver } from "./land.ts"
import { afterLive, goingState } from "./live.ts"
import { closeWait, writeQuest } from "./record.ts"
import { timedOut } from "./reconcile-live.ts"
import { recoverRelease } from "./release-inclusion.ts"
import { currentTarget, releaseVersion } from "./release-version.ts"
import { TOGETHER_MOST } from "./together.ts"

/** A passed review alone can still be waiting for permission to push. */
function attempted(q: Kept) {
  if (q.state !== "stuck" || !q.commit || q.reviewOnly || q.report || q.resuming || q.undo || q.broke || q.backWanted ||
      q.help?.case || q.help?.pending || q.questions?.some(x => x.state === "open")) return false
  const cause = inferStuckCause(q)
  if (cause !== "send" && cause !== "live") return false
  const why = q.why ?? q.events?.findLast(e => e.what === "stuck")?.why ?? ""
  if (cause === "live" && !/still runs|does not answer/i.test(why)) return false
  const last = q.events?.findLast(e => e.what === "pushing" || e.step === "send" ||
    ["back", "stopped", "added", "begun", "again", "judge", "passed", "delivered", "large"].includes(e.what))
  if (last) return last.what === "pushing" || last.step === "send"
  if (q.pushed !== undefined) return true
  // Older shared pushes can retain the send failure and tested range without the pushing event.
  return q.events?.findLast(e => e.what === "stuck")?.cause === "send" && q.passed === q.commit &&
    !!q.tested?.with.includes(q.n) && tasksOf(q).every(t => t.state === "done")
}

const retries = new Map<string, { episode: string; count: number; at: number }>()
const episode = (q: Kept) => q.outcomeId ?? q.commit!
const pending = new Set<string>()
export const checkingDelivery = (id: string) => pending.has(id)

/** A bounded batch per workspace. Leave ordinary stuck help available between
 * checks, including when Git or the live address is unavailable. */
export function recoveryBatch(quests: Kept[]) {
  const batches = new Map<string, Kept[]>()
  if (manualOnly || automationPaused) return batches
  const now = Date.now()
  for (const q of quests) {
    if (!attempted(q)) { retries.delete(q.id); continue }
    if (timedOut(q) && get("project", q.project)?.live) continue
    const retry = retries.get(q.id)
    if (pending.has(q.id) || (retry?.episode === episode(q) && (retry.count >= 3 || retry.at > now))) continue
    const group = batches.get(q.project) ?? []
    if (group.length < TOGETHER_MOST) group.push(q)
    batches.set(q.project, group)
  }
  return batches
}

type Release = NonNullable<Awaited<ReturnType<typeof recoverRelease>>>
export async function recoverDeliveries(p: Project, batch: Kept[]) {
  if (manualOnly || automationPaused || !currentTarget(p)) return
  const candidates = batch.filter(q => q.project === p.id && fresh(q) === q && attempted(q) && !pending.has(q.id))
  for (const q of candidates) pending.add(q.id)
  try {
    const groups = new Map<string, { q: Kept; release: Release }[]>()
    for (const q of candidates) {
      if (!currentTarget(p) || fresh(q) !== q || hasLiveAgent(q, tasksOf(q))) continue
      const release = await recoverRelease(p, q)
      if (!release || !currentTarget(p) || fresh(q) !== q || trying.failed(p, release.commit)) continue
      // A stale pass or tip can belong to work before the current attempt.
      if (q.commit !== release.commit && q.commit !== release.tip) continue
      const group = groups.get(release.commit) ?? []
      group.push({ q, release })
      groups.set(release.commit, group)
    }
    for (const [commit, group] of groups) {
      if (!currentTarget(p)) return
      if (p.live && !(await releaseVersion(p, commit)).included) continue
      const now = currentTarget(p)
      if (!now || trying.failed(now, commit)) return
      const on: Kept[] = []
      for (const { q, release } of group) {
        if (fresh(q) !== q || hasLiveAgent(q, tasksOf(q)) || now.backCheck?.quests.includes(q.n)) continue
        clearQuestHelp(q.id)
        goingState.delete(q.id)
        on.push(writeQuest(q, {
          commit, recoveredRelease: commit, base: release.base, tip: release.tip, state: "going", pushed: q.pushed ?? q.events?.findLast(e => e.what === "stuck")?.at ?? Date.now(),
          help: undefined, advice: undefined, godNote: undefined, stepFails: undefined, why: undefined,
        }, ...closeWait(q)))
      }
      if (!now.live) for (const q of on) deliver(now, q, "repository")
      else if (on[0]) await afterLive(now, on[0], true)
    }
  } finally {
    for (const q of candidates) {
      pending.delete(q.id)
      const prior = retries.get(q.id)
      const count = prior?.episode === episode(q) ? prior.count + 1 : 1
      retries.set(q.id, { episode: episode(q), count, at: Date.now() + count * 60_000 })
    }
  }
}
