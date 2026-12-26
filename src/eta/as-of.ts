/** Zero-leakage quest state reconstruction (`asOf`) and stage classification. */
import { inferCause, type Cause } from "../history.ts"
import type { Quest, QuestState, Run, Task } from "../types.ts"
import {
  isWaitCause,
  type AsOfResult,
  type EtaStage,
  type EtaStepId,
  type OpenRun,
  type OpenWait,
} from "./types.ts"

// --- Zero-leakage state reconstruction: asOf(q, tasks, t) ---

function parseBehindFromWhy(why?: string): number[] | undefined {
  if (!why) return undefined
  const nums: number[] = []
  const re = /\bquests?\s+(\d+)/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(why)) !== null) {
    const n = Number(m[1])
    if (Number.isFinite(n) && !nums.includes(n)) nums.push(n)
  }
  return nums.length ? nums : undefined
}

export function hasPendingBack(q: Pick<Quest, "events">): boolean {
  const evs = q.events
  if (!evs?.length) return false
  let latestBack = -1
  let latestClear = -1
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!
    if (e.what === "back") {
      if (e.at >= latestBack) latestBack = e.at
    } else if (e.what === "done" || e.what === "judge" || e.what === "passed" || e.what === "planned" || e.what === "posted") {
      if (e.at >= latestClear) latestClear = e.at
    }
  }
  return latestBack >= 0 && latestBack >= latestClear
}

export function stageOfState(
  q: Pick<Quest, "state" | "round" | "short" | "events">,
  qTasks: readonly Task[],
  lastBackCause?: Cause,
): EtaStage {
  if (q.state === "posted" || q.state === "planning") return "plan"
  if (q.state === "push?" || q.state === "pushing" || q.state === "going") return "live"
  if (q.state === "judging") return q.short ? "short" : "judge"
  if (q.state === "asking") return "build"
  const open = qTasks.filter(t => t.state !== "done")
  if (!open.length) {
    if (hasPendingBack(q) || (!q.events?.length && (lastBackCause !== undefined || q.round > 1))) return "repair"
    return qTasks.length > 0 ? "judge" : "build"
  }
  if (q.round > 1 || open.every(t => t.role === "repair")) return "repair"
  return "build"
}

export function stepOfState(q: Pick<Quest, "state" | "before">, qTasks: readonly Task[]): EtaStepId {
  const eff = q.state === "paused" ? (q.before ?? "working") : q.state
  if (eff === "posted" || eff === "planning" || eff === "asking") return "plan"
  if (eff === "judging") return "judge"
  if (eff === "push?" || eff === "pushing" || eff === "going") return "live"
  const running = qTasks.filter(t => t.state === "running")
  if (running.length > 0 && running.every(t => t.check && !t.check.ended)) return "check"
  return "build"
}

/**
 * Rebuilds a quest and its tasks strictly as they were known at time `t`,
 * using only events with `at <= t`. Nothing after `t` may leak.
 */
export function asOf(q: Quest, tasks: readonly Task[], t: number): AsOfResult {
  const events = (q.events ?? [])
    .filter(e => e.at <= t)
    .sort((a, b) => a.at - b.at)

  let state: QuestState = "posted"
  let before: QuestState | undefined
  let round = 1
  let merges = 0
  let leader: Run | undefined
  let judge: Run | undefined
  let short: Quest["short"] | undefined
  let pushed: number | undefined
  let ended: number | undefined
  let openWait: OpenWait = { open: false }
  let plannedCount = 0
  let plannedAt: number | undefined
  let hasPlanNow = false
  let lastBackCause: Cause | undefined

  const taskState = new Map<number, { state: Task["state"]; run?: Run; check?: Run; tries: number; seenInEvents: boolean }>()
  const ensureTask = (n: number) => {
    let cur = taskState.get(n)
    if (!cur) {
      cur = { state: "waiting", tries: 0, seenInEvents: true }
      taskState.set(n, cur)
    } else {
      cur.seenInEvents = true
    }
    return cur
  }

  const closeAllRuns = (at: number) => {
    if (leader && leader.ended === undefined) leader = { ...leader, ended: at }
    if (judge && judge.ended === undefined) judge = { ...judge, ended: at }
    for (const cur of taskState.values()) {
      if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: at }
      if (cur.check && cur.check.ended === undefined) cur.check = { ...cur.check, ended: at }
    }
  }

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    switch (e.what) {
      case "posted":
      case "taken":
        break
      case "step":
        break
      case "leader":
        state = "planning"
        leader = { server: e.server ?? "", thread: "", link: "", model: e.model ?? "", started: e.at }
        openWait = { open: false }
        break
      case "planned":
        if (leader && leader.ended === undefined) leader = { ...leader, ended: e.at }
        plannedCount++
        if (plannedAt === undefined) plannedAt = e.at
        hasPlanNow = true
        state = "working"
        round = 1
        lastBackCause = undefined
        short = undefined
        openWait = { open: false }
        for (const [tn, ts] of taskState) {
          if (ts.state !== "done") taskState.delete(tn)
        }
        break
      case "go":
        state = "working"
        openWait = { open: false }
        break
      case "begun":
        state = "working"
        openWait = { open: false }
        if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          cur.state = "running"
          cur.tries++
          cur.run = { server: e.server ?? "", thread: "", link: "", model: e.model ?? "", started: e.at }
          cur.check = undefined
        }
        break
      case "check":
        state = "working"
        openWait = { open: false }
        if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          cur.state = "running"
          if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: e.at }
          cur.check = { server: e.server ?? "", thread: "", link: "", model: e.model ?? "", started: e.at }
        }
        break
      case "done":
        if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          cur.state = "done"
          if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: e.at }
          if (cur.check && cur.check.ended === undefined) cur.check = { ...cur.check, ended: e.at }
        }
        break
      case "again": {
        const cause = inferCause(e)
        if (cause === "merge") merges++
        if (e.who === "judge") {
          if (judge && judge.ended === undefined) judge = { ...judge, ended: e.at }
          judge = undefined
          state = "judging"
          short = cause === "merge" && e.from === "clean" ? { judged: "judged" } : undefined
        } else if (e.who === "leader") {
          if (leader && leader.ended === undefined) leader = { ...leader, ended: e.at }
          leader = undefined
          state = "planning"
        } else if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          cur.state = "waiting"
          if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: e.at }
          if (cur.check && cur.check.ended === undefined) cur.check = { ...cur.check, ended: e.at }
        }
        break
      }
      case "lost":
        if (e.who === "leader") {
          if (leader && leader.ended === undefined) leader = { ...leader, ended: e.at }
          leader = undefined
        } else if (e.who === "judge") {
          if (judge && judge.ended === undefined) judge = { ...judge, ended: e.at }
          judge = undefined
        } else if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          if (e.who === "check") {
            if (cur.check && cur.check.ended === undefined) cur.check = { ...cur.check, ended: e.at }
          } else {
            if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: e.at }
            cur.state = "waiting"
          }
        }
        break
      case "judge":
        state = "judging"
        openWait = { open: false }
        judge = { server: e.server ?? "", thread: "", link: "", model: e.model ?? "", started: e.at }
        break
      case "back": {
        if (judge && judge.ended === undefined) judge = { ...judge, ended: e.at }
        judge = undefined
        short = undefined
        state = "working"
        const cause = inferCause(e)
        lastBackCause = cause
        if (cause === "merge") merges++
        else round++
        break
      }
      case "passed":
        if (judge && judge.ended === undefined) judge = { ...judge, ended: e.at }
        short = undefined
        state = "push?"
        break
      case "pushing":
        state = "pushing"
        pushed = e.at
        openWait = { open: false }
        break
      case "delivered":
        closeAllRuns(e.at)
        state = "delivered"
        ended = e.at
        openWait = { open: false }
        break
      case "stopped":
        closeAllRuns(e.at)
        state = "stopped"
        ended = e.at
        openWait = { open: false }
        break
      case "stuck":
        closeAllRuns(e.at)
        state = "stuck"
        openWait = { open: false }
        break
      case "paused":
        before = state
        state = "paused"
        break
      case "resumed":
        state = before ?? "working"
        before = undefined
        openWait = { open: false }
        break
      case "waits":
        openWait = {
          open: true,
          ...(isWaitCause(e.cause) && { cause: e.cause }),
          at: e.at,
          ...(e.why && { why: e.why }),
        }
        break
      case "on":
        openWait = { open: false }
        break
      case "added":
        break
    }
  }

  const qTasks = tasks.filter(x => x.quest === q.id).sort((a, b) => a.n - b.n)
  const visibleTasks: Task[] = []
  const seenNs = new Set<number>()

  if (hasPlanNow) {
    for (let i = 0; i < qTasks.length; i++) {
      const orig = qTasks[i]!
      const evState = taskState.get(orig.n)
      if (orig.role === "repair" && !evState?.seenInEvents) continue
      seenNs.add(orig.n)
      visibleTasks.push({
        id: orig.id,
        quest: orig.quest,
        n: orig.n,
        title: orig.title,
        brief: orig.brief,
        ...(orig.role && { role: orig.role }),
        ...(orig.model && { model: orig.model }),
        ...(orig.files && { files: [...orig.files] }),
        after: [...orig.after],
        ...(orig.held && { held: orig.held.map(h => ({ ...h })) }),
        state: evState?.state ?? "waiting",
        tries: evState?.tries ?? 0,
        ...(evState?.run && { run: evState.run }),
        ...(evState?.check && { check: evState.check }),
      })
    }
    for (const [n, evState] of taskState) {
      if (seenNs.has(n)) continue
      visibleTasks.push({
        id: `${q.id}-t-${n}`,
        quest: q.id,
        n,
        title: `Task ${n}`,
        brief: "",
        role: lastBackCause !== undefined || round > 1 ? "repair" : "builder",
        after: [],
        state: evState.state,
        tries: evState.tries,
        ...(evState.run && { run: evState.run }),
        ...(evState.check && { check: evState.check }),
      })
    }
    visibleTasks.sort((a, b) => a.n - b.n)
  }

  const openRuns: OpenRun[] = []
  if (leader && leader.ended === undefined) {
    openRuns.push({ who: "leader", started: leader.started, model: leader.model, server: leader.server })
  }
  for (let i = 0; i < visibleTasks.length; i++) {
    const tk = visibleTasks[i]!
    if (tk.run && tk.run.ended === undefined) {
      openRuns.push({ who: "task", n: tk.n, started: tk.run.started, model: tk.run.model, server: tk.run.server })
    }
    if (tk.check && tk.check.ended === undefined) {
      openRuns.push({ who: "check", n: tk.n, started: tk.check.started, model: tk.check.model, server: tk.check.server })
    }
  }
  if (judge && judge.ended === undefined) {
    openRuns.push({ who: "judge", started: judge.started, model: judge.model, server: judge.server })
  }

  const behind = openWait.open && openWait.cause === "quest" ? parseBehindFromWhy(openWait.why) : undefined

  const rebuiltQuest: Quest = {
    id: q.id,
    n: q.n,
    project: q.project,
    title: q.title,
    goal: q.goal,
    state,
    ...(before && { before }),
    round,
    ...(merges > 0 && { merges }),
    ...(hasPlanNow && q.plan && { plan: q.plan }),
    ...(hasPlanNow && q.files && { files: [...q.files] }),
    ...(leader && { leader }),
    ...(judge && { judge }),
    ...(short && { short }),
    ...(pushed !== undefined && { pushed }),
    ...(ended !== undefined && { ended }),
    ...(behind && { behind }),
    ...(q.after && { after: [...q.after] }),
    ...(q.anyway && { anyway: q.anyway }),
    at: q.at,
    events,
  }

  const stage = stageOfState(rebuiltQuest, visibleTasks, lastBackCause)

  return {
    quest: rebuiltQuest,
    tasks: visibleTasks,
    openRuns,
    openWait,
    lastBackCause,
    stage,
    plannedAt,
    replanned: plannedCount > 1,
  }
}

export function inferLastBackInfo(q: Pick<Quest, "events">, now: number, overrideCause?: Cause): { cause?: Cause; at?: number } {
  const evs = q.events ?? []
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!
    if (e.at > now) continue
    if (e.what === "back") return { cause: overrideCause ?? inferCause(e), at: e.at }
    if (e.what === "planned" || e.what === "posted" || e.what === "passed") break
  }
  return overrideCause !== undefined ? { cause: overrideCause } : {}
}
