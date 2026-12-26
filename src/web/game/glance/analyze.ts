// --- Fast single-pass O(E + T) quest analysis ---
import { inferCause } from "../../../history.ts"
import type { Quest, Task, WaitCause } from "../../../types.ts"
import {
  asWho,
  computeStepMs,
  type DocRun,
  type FastRun,
  type Interval,
  isSortedEvents,
  isWaitCause,
  mergeIntervals,
  type QuestAnalysis,
  reconcileDocRuns,
  runKeyOf,
  type RunWho,
  unionMs,
} from "./analyze-runs.ts"
import { EMPTY_NUMS, sameArray, TIME_BUCKET_MS } from "./shared.ts"

/**
 * Single-pass O(E + T) quest timeline analyzer matching src/history.ts and src/status.ts semantics
 * without quadratic array slicing.
 */
function analyzeQuest(q: Quest, qTasks: readonly Task[], now: number): QuestAnalysis {
  const rawEv = q.events ?? []
  const events = isSortedEvents(rawEv) ? rawEv : [...rawEv].sort((a, b) => a.at - b.at)
  const end = Math.max(q.at, q.ended ?? now)
  const partial = !events.length || events[0]!.what !== "posted"

  let openWait: { open: boolean; cause?: WaitCause; at?: number } = { open: false }
  let stateSince: number | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (!openWait.open) {
      if (e.what === "waits") {
        openWait = { open: true, at: e.at, ...(isWaitCause(e.cause) && { cause: e.cause }) }
      } else if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck" || e.what === "large") {
        break
      }
    }
    if (stateSince === undefined) {
      if (q.state === "paused" && e.what === "paused") stateSince = e.at
      else if (q.state === "asking" && e.what === "planned") stateSince = e.at
      else if (q.state === "push?" && e.what === "passed") stateSince = e.at
      else if (q.state === "stuck" && e.what === "stuck") stateSince = e.at
    }
    if (openWait.open && stateSince !== undefined) break
  }
  const lastEvent = events.length ? events[events.length - 1] : undefined

  const runs: FastRun[] = []
  const openRuns = events.length ? new Map<number, FastRun>() : undefined
  let doneAtByN: Map<number, number> | undefined
  const closeRun = (k: number, at: number) => {
    const r = openRuns?.get(k)
    if (r && r.ended === undefined) { r.ended = at; openRuns!.delete(k) }
  }
  const closeAllRuns = (at: number) => {
    if (!openRuns || !openRuns.size) return
    for (const r of openRuns.values()) if (r.ended === undefined) r.ended = at
    openRuns.clear()
  }
  const startRun = (who: RunWho, server: string | undefined, model: string | undefined, started: number, n?: number, short?: boolean) => {
    if (!server || !openRuns) return
    const k = runKeyOf(who, n)
    closeRun(k, started)
    const entry: FastRun = { who, ...(n !== undefined && { n }), server, ...(model && { model }), started, ...(short && { short }) }
    runs.push(entry)
    openRuns.set(k, entry)
  }

  let judgeBacks = 0
  let mergeBacks = 0
  let taskFaults = 0
  let lostRuns = 0
  let againTotal = 0
  let pushingOpen = false
  let lastPushAt: number | undefined
  let pushReverted = false
  let nextJudgeIsShort = false
  let roundNum = 1
  const roundOutcomes: { round: number; hadAnother: boolean }[] = []

  let workMs = 0
  let workMsAtFirstJudge: number | undefined
  let workMsAtPushing: number[] | undefined
  let paused = false
  let asking = false
  let pushWait = false
  let stuck = false
  let leaderOn = false
  let judgeOn = false
  let liveOn = false
  let prepOn = false
  let waitCause: WaitCause | "other" | null = null
  const activeTasks = events.length ? new Set<number>() : undefined

  const isWorking = () =>
    !(paused || asking || pushWait || stuck)
    && ((activeTasks ? activeTasks.size > 0 : false) || judgeOn || leaderOn || (!waitCause && (liveOn || prepOn)))

  const nextMeaningful = events.length ? new Int32Array(events.length) : undefined
  if (nextMeaningful) {
    let nextM = -1
    for (let i = events.length - 1; i >= 0; i--) {
      nextMeaningful[i] = nextM
      const w = events[i]!.what
      if (w !== "paused" && w !== "resumed" && w !== "waits" && w !== "on" && w !== "step") nextM = i
    }
  }

  const evStart = partial && events.length ? Math.max(q.at, Math.min(end, events[0]!.at)) : q.at
  let cursor = evStart

  const docRuns: DocRun[] = []
  if (q.leader) docRuns.push({ who: "leader", run: q.leader })
  for (let i = 0; i < qTasks.length; i++) {
    const t = qTasks[i]!
    if (t.run) docRuns.push({ who: "task", n: t.n, run: t.run })
    if (t.check) docRuns.push({ who: "check", n: t.n, run: t.check })
  }
  if (q.short?.by && q.short.by.thread !== q.judge?.thread) docRuns.push({ who: "judge", run: q.short.by })
  if (q.judge) docRuns.push({ who: "judge", run: q.judge })

  if (partial && evStart > q.at) {
    const preIvs: Interval[] = []
    for (const d of docRuns) {
      const a = Math.max(q.at, Math.min(evStart, d.run.started))
      const b = Math.max(q.at, Math.min(evStart, d.run.ended ?? end))
      if (b > a) preIvs.push([a, b])
    }
    workMs += unionMs(mergeIntervals(preIvs))
    for (const d of docRuns) {
      if (d.run.started < evStart && (d.run.ended === undefined || d.run.ended > evStart)) {
        if (d.who === "leader") leaderOn = true
        else if (d.who === "judge") judgeOn = true
        else if (d.n !== undefined) activeTasks?.add(d.n)
      }
    }
    if (q.pushed !== undefined && q.pushed <= evStart && (q.state === "going" || q.state === "delivered")) liveOn = true
  }

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    const t = Math.max(cursor, Math.min(end, e.at))
    if (t > cursor) {
      if (isWorking()) workMs += t - cursor
      cursor = t
    }

    switch (e.what) {
      case "step":
        prepOn = true; asking = false; pushWait = false; stuck = false
        break
      case "leader":
        startRun("leader", e.server, e.model, e.at)
        leaderOn = true; prepOn = false; asking = false; stuck = false; liveOn = false
        pushingOpen = false; nextJudgeIsShort = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      case "planned": {
        closeRun(runKeyOf("leader"), e.at)
        if (openRuns && openRuns.size) {
          for (const [k, r] of openRuns) {
            if (r.who === "task" || r.who === "check") {
              if (r.ended === undefined) r.ended = e.at
              openRuns.delete(k)
            }
          }
        }
        leaderOn = false; prepOn = false; activeTasks!.clear()
        const ni = nextMeaningful![i]!
        const after = ni >= 0 ? events[ni] : undefined
        if (after?.what === "go") asking = true
        else if (!after && (q.state === "asking" || (q.state === "paused" && q.before === "asking"))) asking = true
        pushingOpen = false; nextJudgeIsShort = false
        break
      }
      case "go":
        asking = false; prepOn = false; pushingOpen = false
        break
      case "added":
        asking = false; pushWait = false; stuck = false; pushingOpen = false
        break
      case "begun":
        startRun("task", e.server, e.model, e.at, e.n)
        if (e.n !== undefined) activeTasks!.add(e.n)
        prepOn = false; asking = false; stuck = false; liveOn = false; pushingOpen = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      case "check":
        if (e.n !== undefined) {
          closeRun(runKeyOf("task", e.n), e.at)
          activeTasks!.add(e.n)
        }
        startRun("check", e.server, e.model, e.at, e.n)
        prepOn = false; pushingOpen = false
        break
      case "done":
        if (e.n !== undefined) {
          closeRun(runKeyOf("task", e.n), e.at)
          closeRun(runKeyOf("check", e.n), e.at)
          activeTasks!.delete(e.n)
          if (!doneAtByN) doneAtByN = new Map()
          doneAtByN.set(e.n, e.at)
        }
        pushingOpen = false
        break
      case "again": {
        const c = inferCause(e)
        againTotal++
        if (c === "merge" && e.who === "judge") {
          mergeBacks++
          if (e.from === "clean" || /short check/i.test(e.why ?? "")) nextJudgeIsShort = true
        } else if (c !== "merge") {
          taskFaults++
        }
        prepOn = false; pushingOpen = false
        if (e.who === "judge") {
          judgeOn = false; liveOn = false; pushWait = false
          if (lastPushAt !== undefined) pushReverted = true
        } else if (e.n !== undefined) {
          closeRun(runKeyOf("task", e.n), e.at)
          closeRun(runKeyOf("check", e.n), e.at)
          activeTasks!.delete(e.n)
        }
        break
      }
      case "lost": {
        const w = asWho(e.who)
        againTotal++
        lostRuns++
        prepOn = false
        closeRun(runKeyOf(w, w === "task" || w === "check" ? e.n : undefined), e.at)
        if (w === "leader") leaderOn = false
        else if (w === "judge") judgeOn = false
        else if (e.n !== undefined) activeTasks!.delete(e.n)
        break
      }
      case "judge":
        if (workMsAtFirstJudge === undefined) workMsAtFirstJudge = workMs
        if (pushingOpen) { againTotal++; mergeBacks++; pushingOpen = false }
        if (lastPushAt !== undefined) pushReverted = true
        startRun("judge", e.server, e.model, e.at, undefined, nextJudgeIsShort)
        nextJudgeIsShort = false
        judgeOn = true; prepOn = false; liveOn = false; pushWait = false; stuck = false
        break
      case "back": {
        const c = inferCause(e)
        againTotal++
        if (c === "merge") {
          mergeBacks++
        } else {
          judgeBacks++
          roundOutcomes.push({ round: roundNum, hadAnother: true })
          roundNum++
        }
        closeRun(runKeyOf("judge"), e.at)
        judgeOn = false; prepOn = false; liveOn = false; pushWait = false; pushingOpen = false; nextJudgeIsShort = false
        if (lastPushAt !== undefined) pushReverted = true
        break
      }
      case "passed": {
        closeRun(runKeyOf("judge"), e.at)
        roundOutcomes.push({ round: roundNum, hadAnother: false })
        judgeOn = false; prepOn = false; pushingOpen = false; nextJudgeIsShort = false
        const nxt = events[i + 1]
        pushWait = !(nxt && (nxt.what === "pushing" || nxt.what === "delivered" || nxt.what === "step") && nxt.at - e.at <= 1_000)
        break
      }
      case "pushing": {
        if (workMsAtPushing) workMsAtPushing.push(workMs)
        else workMsAtPushing = [workMs]
        pushingOpen = true
        lastPushAt = e.at
        pushReverted = false
        pushWait = false; prepOn = false
        const ni = nextMeaningful![i]!
        const after = ni >= 0 ? events[ni] : undefined
        const rejudged = after
          ? (after.what === "judge" || after.what === "back" || (after.what === "again" && after.who === "judge"))
          : q.state === "judging"
        liveOn = !rejudged
        break
      }
      case "waits":
        waitCause = isWaitCause(e.cause) ? e.cause : "other"
        break
      case "on":
        waitCause = null
        break
      case "paused":
        paused = true
        break
      case "resumed":
        if (paused) paused = false
        else {
          stuck = false; asking = false; pushWait = false
          leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = false; waitCause = null
        }
        break
      case "stuck":
        closeAllRuns(e.at)
        stuck = true; leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = false; waitCause = null
        pushingOpen = false
        break
      case "large":
        closeAllRuns(e.at)
        asking = false; pushWait = false; stuck = false
        leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = true; waitCause = null
        pushingOpen = false; nextJudgeIsShort = false
        break
      case "delivered":
      case "stopped":
        closeAllRuns(e.at)
        paused = false; asking = false; pushWait = false; stuck = false
        leaderOn = false; judgeOn = false; activeTasks!.clear(); liveOn = false; prepOn = false; waitCause = null
        pushingOpen = false
        break
    }
  }

  if (!events.length) {
    const ivs: Interval[] = []
    for (const d of docRuns) {
      const a = Math.max(q.at, Math.min(end, d.run.started))
      const b = Math.max(q.at, Math.min(end, d.run.ended ?? end))
      if (b > a) ivs.push([a, b])
    }
    if (q.pushed !== undefined && (q.state === "going" || q.state === "delivered") && end > q.pushed) {
      ivs.push([Math.max(q.at, q.pushed), end])
    }
    workMs = unionMs(mergeIntervals(ivs))
  } else if (end > cursor && isWorking()) {
    workMs += end - cursor
  }

  if (q.ended !== undefined) closeAllRuns(end)

  reconcileDocRuns(runs, docRuns, end)
  const stepMs = computeStepMs(q, runs, lastPushAt, pushReverted, end)

  const effJudgeBacks = Math.max(judgeBacks, q.found?.length ? Math.max(0, q.round - 1) : 0)
  const effMergeBacks = Math.max(mergeBacks, q.merges ?? 0)

  return {
    openWait,
    lastEvent,
    stateSince,
    judgeBacks: effJudgeBacks,
    mergeBacks: effMergeBacks,
    taskFaults,
    lostRuns,
    againTotal,
    doneAtByN,
    runs,
    stepMs,
    workMinutes: workMs / 60_000,
    ...(workMsAtFirstJudge !== undefined && { workMinutesAtFirstJudge: workMsAtFirstJudge / 60_000 }),
    workMinutesAtPushing: workMsAtPushing ? workMsAtPushing.map(v => v / 60_000) : EMPTY_NUMS,
    roundOutcomes,
    partial,
  }
}

type AnalysisCacheEntry = { tasks: readonly Task[]; bucket: number; value: QuestAnalysis }
const analysisCache = new WeakMap<Quest, AnalysisCacheEntry>()

export function getAnalysis(q: Quest, qTasks: readonly Task[], now: number): QuestAnalysis {
  const closed = q.state === "delivered" || q.state === "stopped"
  const bucket = closed ? 0 : Math.floor(now / TIME_BUCKET_MS)
  const hit = analysisCache.get(q)
  if (hit && hit.bucket === bucket && sameArray(hit.tasks, qTasks)) return hit.value
  const value = analyzeQuest(q, qTasks, closed ? (q.ended ?? now) : now)
  analysisCache.set(q, { tasks: qTasks, bucket, value })
  return value
}

/** The Angel passed it in the first round and nothing came back. The one meaning of "first try" on every page. */
export const passedFirstTry = (q: Pick<Quest, "round" | "events">) =>
  (q.round || 1) <= 1 && !(q.events ?? []).some(e => e.what === "back")
