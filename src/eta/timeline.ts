/** Working-time timeline and cached single-pass fact extraction for delivered quests. */
import { inferCause } from "../history.ts"
import type { Happened, Quest, Run, Task, WaitCause } from "../types.ts"
import {
  beginsWithPosted,
  isWaitCause,
  MINUTE,
  type FastRun,
  type QuestFacts,
  type TimelineSeg,
} from "./types.ts"

// --- Working-time timeline (excludes owner, model limit, and quest waits; includes server waits and getting ready) ---

function isSortedEvents(ev: readonly Happened[]): boolean {
  for (let i = 1; i < ev.length; i++) if (ev[i]!.at < ev[i - 1]!.at) return false
  return true
}

function buildWorkTimeline(
  q: Pick<Quest, "at" | "ended" | "state" | "before" | "pushed" | "events">,
  tasks: readonly Task[],
  end: number,
): TimelineSeg[] {
  const start = q.at
  if (end <= start) return []
  const srcEvents = q.events ?? []
  const rawEvents = isSortedEvents(srcEvents) ? srcEvents : [...srcEvents].sort((a, b) => a.at - b.at)
  if (!rawEvents.length) {
    return [{ a: start, b: end, work: true, ownerOrLimitOrQuest: false }]
  }

  const segs: TimelineSeg[] = []
  let paused = false
  let asking = false
  let pushWait = false
  let stuck = false
  let waitCause: WaitCause | "other" | null = null
  let runningTasks = 0
  let leaderRunning = false
  let judgeRunning = false

  const isNonWorking = (): boolean => {
    if (paused || asking || pushWait || stuck) return true
    if (runningTasks > 0 || judgeRunning || leaderRunning) return false
    return waitCause === "owner" || waitCause === "limit" || waitCause === "quest"
  }

  const pushSeg = (a: number, b: number) => {
    if (b <= a) return
    const nonWork = isNonWorking()
    const prev = segs[segs.length - 1]
    if (prev && prev.b === a && prev.work === !nonWork) {
      prev.b = b
    } else {
      segs.push({ a, b, work: !nonWork, ownerOrLimitOrQuest: nonWork })
    }
  }

  const openTaskNs = new Set<number>()
  let cursor = start

  for (let i = 0; i < rawEvents.length; i++) {
    const e = rawEvents[i]!
    const t = Math.max(cursor, Math.min(end, e.at))
    pushSeg(cursor, t)
    cursor = t

    switch (e.what) {
      case "posted":
      case "taken":
        break
      case "step":
        asking = false
        pushWait = false
        stuck = false
        break
      case "leader":
        leaderRunning = true
        asking = false
        stuck = false
        break
      case "planned": {
        leaderRunning = false
        openTaskNs.clear()
        runningTasks = 0
        const afterIdx = rawEvents.findIndex(
          (x, idx) => idx > i && x.what !== "paused" && x.what !== "resumed" && x.what !== "waits" && x.what !== "on" && x.what !== "step",
        )
        const after = afterIdx >= 0 ? rawEvents[afterIdx] : undefined
        if (after?.what === "go") {
          asking = true
        } else if (after?.what === "added") {
          const nextAfter = rawEvents
            .slice(afterIdx + 1)
            .find(x => x.what !== "paused" && x.what !== "resumed" && x.what !== "added" && x.what !== "step")
          if (nextAfter?.what === "leader" || nextAfter?.what === "planned" || (!nextAfter && q.state === "planning")) {
            asking = true
          }
        } else if (!after && (q.state === "asking" || (q.state === "paused" && q.before === "asking"))) {
          asking = true
        } else if (after?.what === "stopped" && !tasks.some(x => x.run)) {
          asking = true
        }
        break
      }
      case "go":
        asking = false
        break
      case "added":
        asking = false
        pushWait = false
        stuck = false
        break
      case "begun":
        if (e.n !== undefined) {
          openTaskNs.add(e.n)
          runningTasks = openTaskNs.size
        }
        asking = false
        stuck = false
        break
      case "check":
        if (e.n !== undefined) {
          openTaskNs.add(e.n)
          runningTasks = openTaskNs.size
        }
        break
      case "done":
        if (e.n !== undefined) {
          openTaskNs.delete(e.n)
          runningTasks = openTaskNs.size
        }
        break
      case "again":
        if (e.who === "judge") {
          judgeRunning = false
          pushWait = false
        } else if (e.who === "leader") {
          leaderRunning = false
        } else if (e.n !== undefined) {
          openTaskNs.delete(e.n)
          runningTasks = openTaskNs.size
        }
        break
      case "lost":
        if (e.who === "leader") leaderRunning = false
        else if (e.who === "judge") judgeRunning = false
        else if (e.n !== undefined) {
          openTaskNs.delete(e.n)
          runningTasks = openTaskNs.size
        }
        break
      case "judge":
        judgeRunning = true
        pushWait = false
        stuck = false
        break
      case "back":
        judgeRunning = false
        pushWait = false
        break
      case "passed": {
        judgeRunning = false
        const next = rawEvents[i + 1]
        if (next && (next.what === "pushing" || next.what === "delivered" || next.what === "step") && next.at - e.at <= 1_000) {
          pushWait = false
        } else {
          pushWait = true
        }
        break
      }
      case "pushing":
        pushWait = false
        break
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
        if (paused) {
          paused = false
        } else {
          stuck = false
          asking = false
          pushWait = false
          leaderRunning = false
          judgeRunning = false
          openTaskNs.clear()
          runningTasks = 0
          waitCause = null
        }
        break
      case "stuck":
        stuck = true
        leaderRunning = false
        judgeRunning = false
        openTaskNs.clear()
        runningTasks = 0
        waitCause = null
        break
      case "delivered":
      case "stopped":
        paused = false
        asking = false
        pushWait = false
        stuck = false
        leaderRunning = false
        judgeRunning = false
        openTaskNs.clear()
        runningTasks = 0
        waitCause = null
        break
    }
  }

  pushSeg(cursor, end)
  return segs
}

function workMsInRange(segs: readonly TimelineSeg[], from: number, to: number): number {
  if (to <= from) return 0
  let sum = 0
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!
    if (!s.work) continue
    if (s.b <= from) continue
    if (s.a >= to) break
    const a = s.a > from ? s.a : from
    const b = s.b < to ? s.b : to
    if (b > a) sum += b - a
  }
  return sum
}

function nonWorkMsInRange(segs: readonly TimelineSeg[], from: number, to: number): number {
  if (to <= from) return 0
  let sum = 0
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!
    if (!s.ownerOrLimitOrQuest) continue
    if (s.b <= from) continue
    if (s.a >= to) break
    const a = s.a > from ? s.a : from
    const b = s.b < to ? s.b : to
    if (b > a) sum += b - a
  }
  return sum
}

/** Working time (ms) of a quest between `from` and `to`, excluding owner, limit, and quest waits. */
export function workingMs(
  q: Pick<Quest, "at" | "ended" | "state" | "before" | "pushed" | "events">,
  tasks: readonly Task[],
  from = q.at,
  to = q.ended ?? Date.now(),
): number {
  const segs = buildWorkTimeline(q, tasks, Math.max(q.at, to))
  return workMsInRange(segs, from, to)
}

/** Non-working wait time (ms) of a quest between `from` and `to` (owner, model limit, quest waits). */
export function nonWorkingMs(
  q: Pick<Quest, "at" | "ended" | "state" | "before" | "pushed" | "events">,
  tasks: readonly Task[],
  from = q.at,
  to = q.ended ?? Date.now(),
): number {
  const segs = buildWorkTimeline(q, tasks, Math.max(q.at, to))
  return nonWorkMsInRange(segs, from, to)
}

// --- Cached single-pass extraction of delivered quest facts ---

const factsCache = new WeakMap<Quest, { tasksLen: number; evLen: number; facts: QuestFacts }>()

export function extractFacts(q: Quest, qt: readonly Task[]): QuestFacts {
  const evLen = q.events?.length ?? 0
  const hit = factsCache.get(q)
  if (hit && hit.tasksLen === qt.length && hit.evLen === evLen) return hit.facts

  const end = Math.max(q.at, q.ended ?? q.at)
  const timeline = buildWorkTimeline(q, qt, end)
  const fullWorkMs = workMsInRange(timeline, q.at, end)
  const workMinutes = fullWorkMs / MINUTE
  const rawEvs = q.events ?? []
  const evs = isSortedEvents(rawEvs) ? rawEvs : [...rawEvs].sort((a, b) => a.at - b.at)
  const full = beginsWithPosted(q)

  const runs: FastRun[] = []
  const open = new Map<string, FastRun>()
  const keyOf = (who: FastRun["who"], n?: number) => n === undefined ? who : `${who}:${n}`
  const closeRun = (k: string, at: number) => {
    const cur = open.get(k)
    if (cur && cur.ended === undefined) { cur.ended = at; open.delete(k) }
  }
  const closeAll = (at: number) => {
    for (const cur of open.values()) if (cur.ended === undefined) cur.ended = at
    open.clear()
  }
  const startRun = (who: FastRun["who"], server: string | undefined, model: string | undefined, started: number, n?: number, short?: boolean) => {
    const k = keyOf(who, n)
    closeRun(k, started)
    const entry: FastRun = { who, ...(n !== undefined && { n }), server: server ?? "", ...(model && { model }), started, ...(short && { short }) }
    runs.push(entry)
    open.set(k, entry)
  }

  let plannedAt: number | undefined
  let workMinutesAtFirstJudge: number | undefined
  const fromJudgeAnyRem: number[] = []
  const fromRepairFaultRem: number[] = []
  const fromRepairJoinRem: number[] = []
  const workMinutesAtPushing: number[] = []
  const roundOutcomes: { round: number; hadAnother: boolean }[] = []
  let roundNum = 1
  let nextJudgeIsShort = false
  let lastPushAt: number | undefined
  let pushReverted = false

  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!
    switch (e.what) {
      case "leader":
        startRun("leader", e.server, e.model, e.at)
        break
      case "planned":
        closeRun("leader", e.at)
        if (plannedAt === undefined) plannedAt = e.at
        break
      case "begun":
        if (e.n !== undefined) startRun("task", e.server, e.model, e.at, e.n)
        break
      case "check":
        if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          startRun("check", e.server, e.model, e.at, e.n)
        }
        break
      case "done":
        if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          closeRun(keyOf("check", e.n), e.at)
        }
        break
      case "again":
        if (e.who === "judge") {
          closeRun("judge", e.at)
          if (lastPushAt !== undefined) pushReverted = true
          nextJudgeIsShort = inferCause(e) === "merge" && e.from === "clean"
        } else if (e.who === "leader") {
          closeRun("leader", e.at)
        } else if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          closeRun(keyOf("check", e.n), e.at)
        }
        break
      case "lost":
        if (e.who === "leader") closeRun("leader", e.at)
        else if (e.who === "judge") closeRun("judge", e.at)
        else if (e.n !== undefined) {
          closeRun(keyOf(e.who === "check" ? "check" : "task", e.n), e.at)
        }
        break
      case "judge": {
        const isShort = nextJudgeIsShort
        nextJudgeIsShort = false
        if (lastPushAt !== undefined) pushReverted = true
        startRun("judge", e.server, e.model, e.at, undefined, isShort)
        if (!isShort) {
          const workBefore = workMsInRange(timeline, q.at, e.at) / MINUTE
          const rem = Math.max(0.5, workMinutes - workBefore)
          if (workMinutesAtFirstJudge === undefined) workMinutesAtFirstJudge = workBefore
          fromJudgeAnyRem.push(rem)
        }
        break
      }
      case "back": {
        closeRun("judge", e.at)
        if (lastPushAt !== undefined) pushReverted = true
        nextJudgeIsShort = false
        const cause = inferCause(e)
        const rem = Math.max(0.5, workMsInRange(timeline, e.at, end) / MINUTE)
        if (cause === "merge") {
          fromRepairJoinRem.push(rem)
        } else {
          fromRepairFaultRem.push(rem)
          roundOutcomes.push({ round: roundNum, hadAnother: true })
          roundNum++
        }
        break
      }
      case "passed":
        closeRun("judge", e.at)
        roundOutcomes.push({ round: roundNum, hadAnother: false })
        nextJudgeIsShort = false
        break
      case "pushing":
        lastPushAt = e.at
        pushReverted = false
        workMinutesAtPushing.push(workMsInRange(timeline, q.at, e.at) / MINUTE)
        break
      case "delivered":
      case "stopped":
      case "stuck":
        closeAll(e.at)
        break
    }
  }
  closeAll(end)

  // Supplement runs from stored doc runs when events were absent or partial.
  const addDocRun = (who: FastRun["who"], r: Run | undefined, n?: number) => {
    if (!r) return
    const matched = runs.some(x =>
      x.who === who && x.n === n
      && x.started <= (r.ended ?? end) + 5_000
      && (x.ended ?? end) >= r.started - 5_000,
    )
    if (!matched) {
      runs.push({ who, ...(n !== undefined && { n }), server: r.server, ...(r.model && { model: r.model }), started: r.started, ended: r.ended ?? end })
    }
  }
  addDocRun("leader", q.leader)
  for (let i = 0; i < qt.length; i++) {
    const t = qt[i]!
    addDocRun("task", t.run, t.n)
    addDocRun("check", t.check, t.n)
  }
  if (q.short?.by && q.short.by.thread !== q.judge?.thread) addDocRun("judge", q.short.by)
  addDocRun("judge", q.judge)

  let liveMinutes: number | undefined
  if (lastPushAt !== undefined && !pushReverted) {
    liveMinutes = Math.max(0.1, (end - lastPushAt) / MINUTE)
  } else if (q.pushed !== undefined && q.state === "delivered") {
    liveMinutes = Math.max(0.1, (end - q.pushed) / MINUTE)
  }

  let origTasks = 0
  const fileSet = new Set<string>(q.files ?? [])
  for (let i = 0; i < qt.length; i++) {
    const t = qt[i]!
    if (t.role !== "repair") origTasks++
    if (t.files) for (let j = 0; j < t.files.length; j++) fileSet.add(t.files[j]!)
  }

  const facts: QuestFacts = {
    workMinutes,
    ...(plannedAt !== undefined && {
      planMinutes: Math.max(0.2, workMsInRange(timeline, q.at, plannedAt) / MINUTE),
      postPlanMinutes: Math.max(0.5, workMsInRange(timeline, plannedAt, end) / MINUTE),
    }),
    ...(workMinutesAtFirstJudge !== undefined && { workMinutesAtFirstJudge }),
    fromJudgeAnyRem,
    fromRepairFaultRem,
    fromRepairJoinRem,
    workMinutesAtPushing,
    ...(liveMinutes !== undefined && { liveMinutes }),
    runs,
    roundOutcomes,
    full,
    hard: q.plan?.hard ?? 3,
    origTasks: Math.max(1, origTasks),
    fileCount: fileSet.size,
  }
  if (q.state === "delivered" || q.state === "stopped") {
    factsCache.set(q, { tasksLen: qt.length, evLen, facts })
  }
  return facts
}
