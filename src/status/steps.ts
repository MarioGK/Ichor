/**
 * Quest steps and measured durations, plus usual-time forecast builder.
 */
import { buildForecast } from "../eta.ts"
import { past } from "../history.ts"
import type { Quest, QuestState, Task } from "../types.ts"
import { inferStuckCause, lookOnly, type QuestStep, type StepId, type StepState, type Usual } from "./shared.ts"

const STEP_IDS: readonly StepId[] = ["plan", "build", "check", "judge", "live"]
export const STEP_LABELS: Record<StepId, string> = {
  plan: "Plan",
  build: "Build",
  check: "Check",
  judge: "Angel",
  live: "Live",
}

type Interval = [number, number]

function mergeIntervals(raw: Interval[]): Interval[] {
  const valid = raw.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0] || x[1] - y[1])
  if (!valid.length) return []
  const out: Interval[] = [[valid[0]![0], valid[0]![1]]]
  for (let i = 1; i < valid.length; i++) {
    const [a, b] = valid[i]!
    const last = out[out.length - 1]!
    if (a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

function unionMs(intervals: Interval[]): number {
  let sum = 0
  for (const [a, b] of mergeIntervals(intervals)) sum += b - a
  return sum
}

/** Returns sub-intervals of `a` not covered by `b` (both assumed merged and sorted). */
function subtractIntervals(a: Interval[], b: Interval[]): Interval[] {
  if (!a.length || !b.length) return a
  const out: Interval[] = []
  let j = 0
  for (const [start, end] of a) {
    let cur = start
    while (j < b.length && b[j]![1] <= cur) j++
    let k = j
    while (k < b.length && b[k]![0] < end) {
      const [bs, be] = b[k]!
      if (bs > cur) out.push([cur, bs])
      cur = Math.max(cur, be)
      if (cur >= end) break
      k++
    }
    if (cur < end) out.push([cur, end])
  }
  return out
}

function stepStatesFor(q: Quest, qTasks: Task[]): Record<StepId, StepState> {
  const eff: QuestState = q.state === "paused" ? (q.before ?? "working") : q.state
  const make = (current: number, kind: "now" | "stuck"): Record<StepId, StepState> => ({
    plan: 0 < current ? "done" : 0 === current ? kind : "later",
    build: 1 < current ? "done" : 1 === current ? kind : "later",
    check: 2 < current ? "done" : 2 === current ? kind : "later",
    judge: 3 < current ? "done" : 3 === current ? kind : "later",
    live: 4 < current ? "done" : 4 === current ? kind : "later",
  })

  switch (eff) {
    case "posted":
    case "planning":
    case "asking":
      return make(q.small ? 1 : 0, "now")
    case "working": {
      if (q.small) return make(1, "now")
      const running = qTasks.filter(t => t.state === "running")
      const onlyChecks = running.length > 0 && running.every(t => t.check && !t.check.ended)
      return make(onlyChecks ? 2 : 1, "now")
    }
    case "judging": {
      const last = q.events?.at(-1)
      return make(!q.judge && last?.what === "step" && (last.step === "test" || (last.step === "join" && last.n === undefined)) ? 2 : 3, "now")
    }
    case "push?":
    case "pushing":
    case "going":
      return make(4, "now")
    case "delivered":
      return { plan: "done", build: "done", check: "done", judge: "done", live: "done" }
    case "stuck": {
      const cause = inferStuckCause(q)
      const events = q.events ?? []
      if (cause === "live" || cause === "send" || q.pushed !== undefined) return make(4, "stuck")
      const hasJudgeLater = (() => {
        for (let i = events.length - 1; i >= 0; i--) {
          const w = events[i]!.what
          if (w === "judge" || w === "back" || w === "passed") return true
          if (w === "begun" || w === "check" || w === "large") return false
        }
        return false
      })()
      if (cause === "rounds" || hasJudgeLater || q.judge || q.evidence?.length || q.found?.length) return make(3, "stuck")
      if (q.small) return make(1, "stuck")
      if (cause === "plans" || (!qTasks.length && !q.plan)) return make(0, "stuck")
      const stuckInCheck = qTasks.some(t => t.check && !t.check.ended)
      if (stuckInCheck) return make(2, "stuck")
      return make(1, "stuck")
    }
    case "stopped": {
      const events = q.events ?? []
      if (q.pushed !== undefined || events.some(e => e.what === "pushing" || e.what === "passed") || q.evidence?.length) {
        return { plan: "done", build: "done", check: "done", judge: "done", live: "later" }
      }
      if (q.judge || events.some(e => e.what === "judge")) {
        return { plan: "done", build: "done", check: "done", judge: "later", live: "later" }
      }
      if (qTasks.length && qTasks.every(t => t.state === "done")) {
        return { plan: "done", build: "done", check: "later", judge: "later", live: "later" }
      }
      if (q.plan || events.some(e => e.what === "planned") || qTasks.length > 0) {
        return { plan: "done", build: "later", check: "later", judge: "later", live: "later" }
      }
      return { plan: "later", build: "later", check: "later", judge: "later", live: "later" }
    }
    case "paused":
      return make(1, "now")
  }
}

function liveStepMs(q: Quest, end: number): number | undefined {
  const events = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
  let lastPushIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.what === "pushing") {
      lastPushIdx = i
      break
    }
  }
  if (lastPushIdx >= 0) {
    const pushAt = events[lastPushIdx]!.at
    const after = events.slice(lastPushIdx + 1)
    const reverted = after.some(e =>
      e.what === "judge" || e.what === "back" || e.what === "begun" || e.what === "leader"
      || (e.what === "again" && e.who === "judge"),
    )
    if (!reverted) {
      if (q.state === "delivered") {
        const deliv = after.find(e => e.what === "delivered")
        const to = deliv ? deliv.at : (q.ended ?? end)
        return Math.max(0, to - pushAt)
      }
      if (q.state === "pushing" || q.state === "going") {
        return Math.max(0, end - pushAt)
      }
      if (q.state === "stuck") {
        const st = after.find(e => e.what === "stuck")
        return Math.max(0, (st ? st.at : end) - pushAt)
      }
    }
  }
  if (q.pushed !== undefined) {
    if (q.state === "delivered") return Math.max(0, (q.ended ?? end) - q.pushed)
    if (q.state === "going") return Math.max(0, end - q.pushed)
  }
  return undefined
}

/** The 5 steps of a quest (Plan, Build, Check, Judge, Live), with real measured time per step. */
export function steps(q: Quest, tasks: Task[] = [], now = Date.now()): QuestStep[] {
  const qTasks = tasks.length && tasks.every(t => t.quest === q.id) ? tasks : tasks.filter(t => t.quest === q.id)
  const p = past(q, qTasks, now)
  const end = Math.max(q.at, q.ended ?? now)
  const states = stepStatesFor(q, qTasks)

  const leaderRuns: Interval[] = []
  const taskRuns: Interval[] = []
  const checkRuns: Interval[] = []
  const judgeRuns: Interval[] = []

  for (const r of p.runs) {
    const iv: Interval = [r.started, Math.max(r.started, r.ended ?? end)]
    if (r.who === "leader") leaderRuns.push(iv)
    else if (r.who === "task") taskRuns.push(iv)
    else if (r.who === "check") checkRuns.push(iv)
    else if (r.who === "judge") judgeRuns.push(iv)
  }

  const mergedTasks = mergeIntervals(taskRuns)
  const mergedChecks = mergeIntervals(checkRuns)
  const soloChecks = subtractIntervals(mergedChecks, mergedTasks)

  const msByStep: Record<StepId, number | undefined> = {
    plan: leaderRuns.length ? unionMs(leaderRuns) : undefined,
    build: taskRuns.length ? unionMs(mergedTasks) : undefined,
    check: soloChecks.length ? unionMs(soloChecks) : (checkRuns.length && states.check === "now" ? 0 : undefined),
    judge: judgeRuns.length ? unionMs(judgeRuns) : undefined,
    live: liveStepMs(q, end),
  }

  const looks = lookOnly(qTasks)
  const ids: readonly StepId[] = q.small
    ? ["build", "judge", "live"]
    : STEP_IDS.filter(step => !looks || step === "plan" || step === "build")
  return ids.map(step => {
    const state = step === "build" && !q.small && looks && q.state === "delivered" ? "done" : states[step]
    const ms = state === "later" ? undefined : msByStep[step]
    return {
      step,
      label: !q.small && looks && step === "build" ? "Look" : STEP_LABELS[step],
      state,
      ...(ms !== undefined && { ms }),
    }
  })
}

/** Builds the workspace history forecast used by eta(), from at least 5 delivered quests starting with "posted". */
export function usual(quests: Quest[], tasks: Task[] = [], project?: string, opts?: { live?: boolean; slots?: number; freeSlots?: number }): Usual {
  const forecast = buildForecast(quests, tasks, project)
  const out: Usual = {}
  if (forecast) out.forecast = opts?.slots !== undefined || opts?.freeSlots !== undefined
    ? { ...forecast, slots: opts.slots, freeSlots: opts.freeSlots } : forecast
  if (opts?.live !== undefined) out.live = opts.live
  return out
}
