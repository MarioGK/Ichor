// --- Interval math & run reconciliation for single-pass quest analysis ---
import type { Happened, Quest, Run, WaitCause } from "../../../types.ts"

export type Interval = [number, number]
export type StepId = "plan" | "build" | "check" | "judge" | "live"
export type RunWho = "leader" | "task" | "check" | "judge"
export type FastRun = { who: RunWho; n?: number; server: string; model?: string; started: number; ended?: number; short?: boolean }
export type DocRun = { who: RunWho; n?: number; run: Run }

export type QuestAnalysis = {
  openWait: { open: boolean; cause?: WaitCause; at?: number }
  lastEvent?: Happened
  stateSince?: number
  judgeBacks: number
  mergeBacks: number
  taskFaults: number
  lostRuns: number
  againTotal: number
  doneAtByN?: Map<number, number>
  runs: FastRun[]
  stepMs: Record<StepId, number | undefined>
  workMinutes: number
  workMinutesAtFirstJudge?: number
  workMinutesAtPushing: number[]
  roundOutcomes: { round: number; hadAnother: boolean }[]
  partial: boolean
}

export function mergeIntervals(raw: Interval[]): Interval[] {
  const len = raw.length
  if (len === 0) return []
  if (len === 1) return raw[0]![1] > raw[0]![0] ? [raw[0]!] : []
  raw.sort((x, y) => x[0] - y[0] || x[1] - y[1])
  const out: Interval[] = []
  for (let i = 0; i < len; i++) {
    const iv = raw[i]!
    if (iv[1] <= iv[0]) continue
    if (!out.length) {
      out.push([iv[0], iv[1]])
    } else {
      const last = out[out.length - 1]!
      if (iv[0] <= last[1]) {
        if (iv[1] > last[1]) last[1] = iv[1]
      } else {
        out.push([iv[0], iv[1]])
      }
    }
  }
  return out
}

export function unionMs(merged: Interval[]): number {
  let sum = 0
  for (let i = 0; i < merged.length; i++) sum += merged[i]![1] - merged[i]![0]
  return sum
}

export function subtractIntervals(a: Interval[], b: Interval[]): Interval[] {
  if (!a.length || !b.length) return a
  const out: Interval[] = []
  let j = 0
  for (let i = 0; i < a.length; i++) {
    const [start, end] = a[i]!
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

export const isWaitCause = (x: unknown): x is WaitCause =>
  x === "room" || x === "quest" || x === "owner" || x === "limit" || x === "git"
export const asWho = (x: unknown): RunWho =>
  x === "leader" || x === "task" || x === "check" || x === "judge" ? x : "task"

export function isSortedEvents(ev: readonly Happened[]): boolean {
  for (let i = 1; i < ev.length; i++) if (ev[i]!.at < ev[i - 1]!.at) return false
  return true
}

const whoCode = (who: RunWho) => who === "leader" ? 1 : who === "task" ? 2 : who === "check" ? 3 : 4
export const runKeyOf = (who: RunWho, n?: number) => whoCode(who) * 100_000 + (n ?? 0)

export function reconcileDocRuns(runs: FastRun[], docRuns: DocRun[], end: number): void {
  if (!docRuns.length) return
  if (!runs.length) {
    for (let i = 0; i < docRuns.length; i++) {
      const d = docRuns[i]!
      runs.push({
        who: d.who,
        ...(d.n !== undefined && { n: d.n }),
        server: d.run.server,
        ...(d.run.model && { model: d.run.model }),
        started: d.run.started,
        ...(d.run.ended !== undefined && { ended: d.run.ended }),
      })
    }
    return
  }

  const byKey = runs.length > 12 ? new Map<number, FastRun[]>() : undefined
  if (byKey) {
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i]!
      const k = runKeyOf(r.who, r.n)
      const arr = byKey.get(k)
      if (arr) arr.push(r)
      else byKey.set(k, [r])
    }
  }
  for (let j = 0; j < docRuns.length; j++) {
    const d = docRuns[j]!
    let matched = false
    if (byKey) {
      const arr = byKey.get(runKeyOf(d.who, d.n))
      if (arr) {
        for (let i = 0; i < arr.length; i++) {
          const r = arr[i]!
          if (r.server === d.run.server && Math.abs(r.started - d.run.started) < 60_000) {
            if (!r.model && d.run.model) r.model = d.run.model
            if (r.ended === undefined && d.run.ended !== undefined) r.ended = d.run.ended
            matched = true
            break
          }
          if (r.started <= (d.run.ended ?? end) + 5_000 && (r.ended ?? end) >= d.run.started - 5_000) {
            matched = true
            break
          }
        }
      }
    } else {
      for (let i = 0; i < runs.length; i++) {
        const r = runs[i]!
        if (r.who !== d.who || r.n !== d.n) continue
        if (r.server === d.run.server && Math.abs(r.started - d.run.started) < 60_000) {
          if (!r.model && d.run.model) r.model = d.run.model
          if (r.ended === undefined && d.run.ended !== undefined) r.ended = d.run.ended
          matched = true
          break
        }
        if (r.started <= (d.run.ended ?? end) + 5_000 && (r.ended ?? end) >= d.run.started - 5_000) {
          matched = true
          break
        }
      }
    }
    if (!matched) {
      const entry: FastRun = {
        who: d.who,
        ...(d.n !== undefined && { n: d.n }),
        server: d.run.server,
        ...(d.run.model && { model: d.run.model }),
        started: d.run.started,
        ...(d.run.ended !== undefined && { ended: d.run.ended }),
      }
      runs.push(entry)
      if (byKey) {
        const k = runKeyOf(d.who, d.n)
        const arr = byKey.get(k)
        if (arr) arr.push(entry)
        else byKey.set(k, [entry])
      }
    }
  }
}

export function computeStepMs(
  q: Quest,
  runs: FastRun[],
  lastPushAt: number | undefined,
  pushReverted: boolean,
  end: number,
): Record<StepId, number | undefined> {
  let planMs: number | undefined
  let buildMs: number | undefined
  let checkMs: number | undefined
  let judgeMs: number | undefined
  if (runs.length) {
    let planIvs: Interval[] | undefined
    let taskIvs: Interval[] | undefined
    let checkIvs: Interval[] | undefined
    let judgeIvs: Interval[] | undefined
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i]!
      const iv: Interval = [r.started, Math.max(r.started, r.ended ?? end)]
      if (r.who === "leader") (planIvs ??= []).push(iv)
      else if (r.who === "task") (taskIvs ??= []).push(iv)
      else if (r.who === "check") (checkIvs ??= []).push(iv)
      else (judgeIvs ??= []).push(iv)
    }
    if (planIvs) planMs = planIvs.length === 1 ? planIvs[0]![1] - planIvs[0]![0] : unionMs(mergeIntervals(planIvs))
    let mTasks: Interval[] | undefined
    if (taskIvs) {
      if (taskIvs.length === 1) {
        mTasks = taskIvs[0]![1] > taskIvs[0]![0] ? taskIvs : undefined
        if (mTasks) buildMs = mTasks[0]![1] - mTasks[0]![0]
      } else {
        mTasks = mergeIntervals(taskIvs)
        if (mTasks.length) buildMs = unionMs(mTasks)
      }
    }
    if (checkIvs) {
      const mChecks = mergeIntervals(checkIvs)
      const solo = mTasks?.length ? subtractIntervals(mChecks, mTasks) : mChecks
      if (solo.length) checkMs = unionMs(solo)
    }
    if (judgeIvs) judgeMs = judgeIvs.length === 1 ? judgeIvs[0]![1] - judgeIvs[0]![0] : unionMs(mergeIntervals(judgeIvs))
  }

  let liveMs: number | undefined
  if (lastPushAt !== undefined && !pushReverted) {
    if (q.state === "delivered") liveMs = Math.max(0, (q.ended ?? end) - lastPushAt)
    else if (q.state === "pushing" || q.state === "going" || q.state === "stuck") liveMs = Math.max(0, end - lastPushAt)
  } else if (q.pushed !== undefined && (q.state === "delivered" || q.state === "going")) {
    liveMs = Math.max(0, (q.state === "delivered" ? (q.ended ?? end) : end) - q.pushed)
  }

  return {
    plan: planMs,
    build: buildMs,
    check: checkMs,
    judge: judgeMs,
    live: liveMs,
  }
}
