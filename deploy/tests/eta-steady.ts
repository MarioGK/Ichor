/**
 * Honest upper ends that stay still, on the real day (deploy/eta-history.json):
 * - "at most" never rises and never flips to or from "about" while nothing happens
 * - it may rise when something happens (the Angel sends the work back)
 * - eta() says the same within one 30 s clock step
 * - 8 of 10 of the real times are inside the range, by moments and by quests
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { asOf } from "../../src/eta.ts"
import { eta, usual } from "../../src/status.ts"
import type { Quest, Task } from "../../src/types.ts"
import { replayHistory } from "../eta.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const S = 1_000
const M = 60 * S
const STEP = 30 * S

const { quests, tasks } = JSON.parse(readFileSync(join(import.meta.dir, "..", "eta-history.json"), "utf8")) as {
  quests: Quest[]
  tasks: Task[]
}
let last = 0
for (const q of quests) for (const e of q.events ?? []) if (e.at > last) last = e.at
const u = usual(quests, tasks, "p1", { live: true })
need(u.forecast, "expected a forecast from the real day")

const inP1 = quests.filter(q => q.project === "p1")
const open = inP1.filter(q => q.state !== "delivered" && q.state !== "stopped")

// 1. Open quests, looked at every 30 s for an hour: nothing happens, so nothing rises or flips.
{
  let steps = 0
  let rises = 0
  let flips = 0
  const bad: string[] = []
  const seen = new Set<number>()
  for (const q of open) {
    let before = eta(q, tasks, u, { now: last })
    if (!before?.known) continue
    seen.add(q.n)
    const first = before.short
    for (let t = last + STEP; t <= last + 60 * M; t += STEP) {
      const est = eta(q, tasks, u, { now: t })
      need(est?.known, `quest ${q.n}: the estimate went away while nothing happened`)
      steps++
      if (est.high > before.high) {
        rises++
        bad.push(`quest ${q.n} rose after ${(t - last) / S} s: "${before.short}" -> "${est.short}"`)
      }
      if (!!est.atMostOnly !== !!before.atMostOnly) {
        flips++
        bad.push(`quest ${q.n} flipped after ${(t - last) / S} s: "${before.short}" -> "${est.short}"`)
      }
      before = est
    }
    if (q.n === 15 || q.n === 35 || q.n === 36) console.log(`Quest ${q.n}: "${first}" now, "${before.short}" an hour later.`)
  }
  console.log(`Open quests: ${seen.size} looked at, ${rises} rises and ${flips} flips in ${steps} steps.`)
  for (const n of [15, 35, 36]) need(seen.has(n), `quest ${n} must have an estimate`)
  need(rises === 0 && flips === 0, `"at most" moved by itself:\n${bad.slice(0, 8).join("\n")}`)
}

// 2. Delivered quests, rebuilt between two neighbouring events: the upper end does not rise there either.
{
  let steps = 0
  for (const q of inP1) {
    if (q.state !== "delivered") continue
    const qt = tasks.filter(t => t.quest === q.id)
    const times = [...new Set((q.events ?? []).map(e => e.at))].sort((a, b) => a - b)
    for (let i = 0; i + 1 < times.length; i++) {
      const a = times[i]!
      const b = times[i + 1]!
      if (b - a < 2 * M) continue
      const snap = asOf(q, qt, a)
      // About 3 looks in each gap, on clock steps.
      const every = Math.max(STEP, Math.floor((b - a) / 3 / STEP) * STEP)
      let before: ReturnType<typeof eta>
      for (let t = a; t < b; t += every) {
        const est = eta(snap.quest, snap.tasks, u, { now: t })
        if (before?.known && est?.known) {
          steps++
          need(est.high <= before.high, `quest ${q.n} rose with no event: "${before.short}" -> "${est.short}"`)
          need(!!est.atMostOnly === !!before.atMostOnly, `quest ${q.n} flipped with no event: "${before.short}" -> "${est.short}"`)
        }
        before = est
      }
    }
  }
  need(steps > 100, `expected over 100 steps between events, got ${steps}`)
  console.log(`Delivered quests: no rise and no flip in ${steps} steps between events.`)
}

// 3. When something happens, the upper end may rise.
{
  let shown: string | undefined
  for (const q of inP1) {
    if (shown || q.state !== "delivered") continue
    const qt = tasks.filter(t => t.quest === q.id)
    for (const e of q.events ?? []) {
      if (e.what !== "back") continue
      const was = asOf(q, qt, e.at - 1)
      const is = asOf(q, qt, e.at)
      const a = eta(was.quest, was.tasks, u, { now: e.at - 1 })
      const b = eta(is.quest, is.tasks, u, { now: e.at })
      if (a?.known && b?.known && b.high > a.high) {
        shown = `Quest ${q.n}, the Angel sent it back: "${a.short}" -> "${b.short}".`
        break
      }
    }
  }
  need(shown, "expected a case where the upper end rises because something happened")
  console.log(shown)
}

// 4. One clock step: the same words at the start of a step, 10 s and 29 s later.
{
  const start = Math.ceil(last / STEP) * STEP
  const say = (q: Quest, now: number) => {
    const est = eta(q, tasks, u, { now })
    return `${est?.text} | ${est?.stepText}`
  }
  for (let t = start; t < start + 10 * M; t += STEP) {
    for (const q of open) {
      const at0 = say(q, t)
      for (const later of [10 * S, 29 * S]) {
        const then = say(q, t + later)
        need(then === at0, `quest ${q.n} says something else ${later / S} s later: "${at0}" -> "${then}"`)
      }
    }
  }
  console.log("Same words within one 30 s step.")
}

// 5. 8 of 10 real times inside the range.
{
  const rep = replayHistory(quests, tasks, "deploy/eta-history.json")
  const pct = (inside: number, n: number) => (n ? (inside / n) * 100 : 0)
  const all = pct(rep.afterWhole.inside, rep.afterWhole.n)
  const build = pct(rep.byStage.build.inside, rep.byStage.build.n)
  const live = pct(rep.byStage.live.inside, rep.byStage.live.n)
  console.log(
    `Inside the range: ${all.toFixed(1)}% of moments, ${rep.afterWhole.questInsidePct.toFixed(1)}% counting each quest once, Build ${build.toFixed(1)}%, Live ${live.toFixed(1)}%.`,
  )
  // Two quests that stay weak: said openly, not checked.
  for (const q of rep.perQuest) {
    if (q.n !== 49 && q.n !== 62) continue
    console.log(`Quest ${q.n} stays weak: inside in ${pct(q.momentsInside, q.momentsTotal).toFixed(0)}% of its moments (aim 80%).`)
  }
  need(rep.aimReachedMoments, `aim not reached by moments: ${all.toFixed(1)}%`)
  need(rep.aimReachedQuests, `aim not reached by quests: ${rep.afterWhole.questInsidePct.toFixed(1)}%`)
  need(build >= 78, `Build must be at least 78% inside, got ${build.toFixed(1)}%`)
  need(live >= 78, `Live must be at least 78% inside, got ${live.toFixed(1)}%`)
}

console.log("All steady estimate checks passed.")
