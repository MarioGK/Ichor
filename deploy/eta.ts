/**
 * Replays delivered quests in strict chronological order (zero peeking into the future)
 * and measures how often the real remaining working time fell inside the ETA range from
 * src/web/game/glance.ts, alongside today's usual() step baseline from src/status.ts.
 *
 * Usage: bun deploy/eta.ts [dir=/tmp/quest-review]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { inferCause, past } from "../src/history.ts"
import { steps, usual } from "../src/status.ts"
import type { Quest, Task } from "../src/types.ts"
import { estimateEta, etaModel } from "../src/web/game/glance.ts"

export type RawQuestFile = Quest & { tasks?: Task[]; say?: unknown }

export function loadRawQuests(dir = "/tmp/quest-review"): { quests: Quest[]; tasks: Task[] } {
  if (!existsSync(dir)) return { quests: [], tasks: [] }
  const files = readdirSync(dir)
    .filter(f => /^r\d+\.raw$/.test(f))
    .sort((a, b) => Number(a.slice(1, -4)) - Number(b.slice(1, -4)))
  const quests: Quest[] = []
  const tasks: Task[] = []
  for (const f of files) {
    const raw = readFileSync(join(dir, f), "utf8")
    const idx = raw.indexOf("{")
    if (idx < 0) continue
    const parsed = JSON.parse(raw.slice(idx)) as RawQuestFile
    const { tasks: ts, say: _say, ...q } = parsed
    quests.push(q as Quest)
    for (const t of ts ?? []) tasks.push(t)
  }
  return { quests, tasks }
}

const workMinutesOf = (p: ReturnType<typeof past>) =>
  p.parts.planning + p.parts.preparing + p.parts.building + p.parts.repairing + p.parts.judging + p.parts.live

function beginsWithPosted(q: Quest): boolean {
  const ev = q.events
  if (!ev?.length) return false
  let first = ev[0]!
  for (let i = 1; i < ev.length; i++) if (ev[i]!.at < first.at) first = ev[i]!
  return first.what === "posted"
}

export type CheckpointResult = {
  questN: number
  stage: string
  actualMin: number
  low: number
  high: number
  hit: boolean
}

export type ReplayReport = {
  totalQuests: number
  deliveredQuests: number
  baselineHits: number
  baselineTotal: number
  baselineNonLiveHits: number
  baselineNonLiveTotal: number
  results: CheckpointResult[]
  hits: number
  total: number
  abstained: number
  avgWidthMin: number
  medianWidthMin: number
  byStage: Record<string, { hits: number; total: number }>
}

export function replayEta(quests: readonly Quest[], tasks: readonly Task[], slots = 2): ReplayReport {
  const delivered = quests
    .filter(q => q.state === "delivered")
    .sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at))

  // 1. Baseline: today's usual() from src/status.ts replayed chronologically.
  let baselineHits = 0
  let baselineTotal = 0
  let baselineNonLiveHits = 0
  let baselineNonLiveTotal = 0
  for (let i = 0; i < delivered.length; i++) {
    const prior = delivered.slice(0, i)
    const u = usual(prior, tasks as Task[])
    const q = delivered[i]!
    const qt = tasks.filter(t => t.quest === q.id)
    const st = steps(q, qt, q.ended ?? q.at)
    for (const s of st) {
      const r = u[s.step]
      if (!r || s.ms === undefined) continue
      const actual = s.ms / 60_000
      const rounded = Math.round(actual)
      const hitExact = actual >= r.low && actual <= r.high
      const hitRounded = rounded >= r.low && rounded <= r.high
      baselineTotal++
      if (hitExact) baselineHits++
      if (s.step !== "live") {
        baselineNonLiveTotal++
        if (hitRounded) baselineNonLiveHits++
      }
    }
  }

  // 2. New ETA model from src/web/game/glance.ts replayed checkpoint by checkpoint.
  const results: CheckpointResult[] = []
  let abstained = 0
  const byStage: Record<string, { hits: number; total: number }> = {}

  for (const q of delivered) {
    if (!beginsWithPosted(q)) continue
    const evs = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
    const qt = tasks.filter(t => t.quest === q.id)
    const end = q.ended ?? q.at
    const fullWork = workMinutesOf(past(q, qt, end))

    type Cp = {
      label: string
      at: number
      state: Quest["state"]
      round: number
      short?: boolean
      doneNs: Set<number>
      judgeStart?: number
      pushed?: number
    }
    const cps: Cp[] = []
    const doneNs = new Set<number>()
    let round = 1
    let isShort = false

    for (const e of evs) {
      if (e.what === "planned") {
        isShort = false
        cps.push({ label: "working:start", at: e.at, state: "working", round, doneNs: new Set(doneNs) })
      } else if (e.what === "done" && e.n !== undefined) {
        doneNs.add(e.n)
        if (qt.some(t => t.role !== "repair" && !doneNs.has(t.n))) {
          cps.push({ label: "working:mid", at: e.at, state: "working", round, doneNs: new Set(doneNs) })
        }
      } else if (e.what === "again" && e.who === "judge" && e.cause === "merge" && e.from === "clean") {
        isShort = true
      } else if (e.what === "judge") {
        cps.push({
          label: isShort ? "short" : `judging:r${round}`,
          at: e.at,
          state: "judging",
          round,
          short: isShort,
          doneNs: new Set(doneNs),
          judgeStart: e.at,
        })
      } else if (e.what === "back") {
        isShort = false
        if (inferCause(e) !== "merge") round++
        cps.push({ label: `repair:r${round}`, at: e.at, state: "working", round, doneNs: new Set(doneNs) })
      } else if (e.what === "pushing") {
        isShort = false
        cps.push({ label: "pushing", at: e.at, state: "pushing", round, doneNs: new Set(doneNs), pushed: e.at })
      }
    }

    for (const cp of cps) {
      const prior = delivered.filter(o => o.id !== q.id && (o.ended ?? o.at) <= cp.at)
      const model = etaModel(prior, tasks, q.project)

      const visibleTasks: Task[] = qt
        .filter(t => t.role !== "repair" || (t.run && t.run.started <= cp.at + 60_000))
        .map(t => ({
          ...t,
          state: cp.doneNs.has(t.n)
            ? "done"
            : t.run && t.run.started <= cp.at
              ? "running"
              : "waiting",
          run: t.run && t.run.started <= cp.at
            ? { ...t.run, ended: t.run.ended && t.run.ended <= cp.at ? t.run.ended : undefined }
            : undefined,
          check: t.check && t.check.started <= cp.at
            ? { ...t.check, ended: t.check.ended && t.check.ended <= cp.at ? t.check.ended : undefined }
            : undefined,
        }))
      if (cp.label.startsWith("repair:") && !visibleTasks.some(t => t.state !== "done")) {
        visibleTasks.push({
          id: `${q.id}-repair-snap`,
          quest: q.id,
          n: 999,
          title: "Repair what the judge found",
          brief: "",
          role: "repair",
          after: [],
          state: "waiting",
          tries: 0,
        })
      }

      const qSnap: Quest = {
        ...q,
        state: cp.state,
        round: cp.round,
        short: cp.short ? { judged: q.commit ?? "judged" } : undefined,
        ended: undefined,
        pushed: cp.pushed,
        judge: cp.judgeStart
          ? { server: "s", thread: "th", link: "", model: "m", started: cp.judgeStart }
          : undefined,
        events: evs.filter(e => e.at <= cp.at),
      }

      const est = estimateEta(qSnap, visibleTasks, model, cp.at, slots)
      if (!est) {
        abstained++
        continue
      }

      const beforeWork = workMinutesOf(past({ ...q, ended: undefined }, qt, cp.at))
      const actualMin = Math.max(0, fullWork - beforeWork)
      const hit = actualMin >= est.low && actualMin <= est.high
      results.push({ questN: q.n, stage: cp.label, actualMin, low: est.low, high: est.high, hit })

      const group = cp.label.split(":")[0]!
      const cur = byStage[group] ?? { hits: 0, total: 0 }
      cur.total++
      if (hit) cur.hits++
      byStage[group] = cur
    }
  }

  const hits = results.filter(r => r.hit).length
  const total = results.length
  const widths = results.map(r => r.high - r.low).sort((a, b) => a - b)
  const avgWidthMin = total ? widths.reduce((a, b) => a + b, 0) / total : 0
  const medianWidthMin = total
    ? (widths.length % 2 === 1
        ? widths[Math.floor(widths.length / 2)]!
        : (widths[widths.length / 2 - 1]! + widths[widths.length / 2]!) / 2)
    : 0

  return {
    totalQuests: quests.length,
    deliveredQuests: delivered.length,
    baselineHits,
    baselineTotal,
    baselineNonLiveHits,
    baselineNonLiveTotal,
    results,
    hits,
    total,
    abstained,
    avgWidthMin,
    medianWidthMin,
    byStage,
  }
}

if (import.meta.main) {
  const dir = process.argv[2] ?? "/tmp/quest-review"
  const { quests, tasks } = loadRawQuests(dir)
  if (!quests.length) {
    console.error(`No r*.raw quest files found in ${dir}`)
    process.exit(1)
  }
  const rep = replayEta(quests, tasks)
  console.log(`Loaded ${rep.totalQuests} quests (${rep.deliveredQuests} delivered) from ${dir}\n`)
  console.log("Checkpoint replay (working time remaining until live, prior delivered quests only):")
  for (const r of rep.results) {
    const tag = r.hit ? "IN " : "OUT"
    console.log(
      `  Q${String(r.questN).padEnd(2)} ${r.stage.padEnd(14)} real=${r.actualMin.toFixed(1).padStart(5)}m  eta=[${String(r.low).padStart(3)}, ${String(r.high).padStart(3)}]m  ${tag}`,
    )
  }
  console.log("")
  const pct = rep.total ? ((rep.hits / rep.total) * 100).toFixed(1) : "0.0"
  console.log(`New ETA (glance.ts): ${rep.hits}/${rep.total} (${pct}%) inside range (${rep.abstained} early checkpoints abstained)`)
  console.log(`  Range width: median ${rep.medianWidthMin.toFixed(1)}m, mean ${rep.avgWidthMin.toFixed(1)}m`)
  console.log("  By stage:")
  for (const [stage, s] of Object.entries(rep.byStage)) {
    console.log(`    ${stage.padEnd(10)} ${s.hits}/${s.total} (${((s.hits / s.total) * 100).toFixed(0)}%)`)
  }
  console.log("")
  const basePct = rep.baselineNonLiveTotal ? ((rep.baselineNonLiveHits / rep.baselineNonLiveTotal) * 100).toFixed(1) : "0.0"
  console.log(
    `Old usual() baseline (status.ts): ${rep.baselineNonLiveHits}/${rep.baselineNonLiveTotal} (${basePct}%) rounded non-live steps; ${rep.baselineHits}/${rep.baselineTotal} exact all-step checks`,
  )
}
