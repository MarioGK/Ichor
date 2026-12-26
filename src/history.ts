/**
 * Pure quest history: turns quests, tasks and their events into times, retry causes, runs,
 * comparisons and plain-text summaries. Imports only types, overAt() and hide(), so it runs on the server and in the browser.
 */
import { overAt } from "./clock.ts"
import { hide } from "./secret.ts"
import type { FailCause, Happened, MergeFrom, Quest, QuestState, Run, Task, WaitCause } from "./types.ts"

export type Part = "planning" | "preparing" | "building" | "repairing" | "judging" | "room" | "quest" | "owner" | "live" | "other" | "unknown"
export const PARTS: readonly Part[] = ["planning", "preparing", "building", "repairing", "judging", "room", "quest", "owner", "live", "other", "unknown"]

export type Cause = FailCause
export const CAUSES: readonly Cause[] = ["fault", "merge", "limit", "server", "answer"]

export const partialNote = "The early steps of this quest were not written down."

/** Word for a quest state in plain text; keeps stored "judging" out of sight. */
export const stateWord = (state: QuestState): string => state === "judging" ? "angel" : state

export const partWords: Record<Part, string> = {
  planning: "Planning",
  preparing: "Getting ready",
  building: "Building",
  repairing: "Repairing",
  judging: "With the Angel",
  room: "Waiting for a server",
  quest: "Waiting for another quest",
  owner: "Waiting for you",
  live: "Going live",
  other: "Other waits",
  unknown: "Not known",
}

export const causeWords: Record<Cause, string> = {
  fault: "Real fault",
  merge: "Merge conflict",
  limit: "Model limit",
  server: "Server lost",
  answer: "Unreadable answer",
}

export const partMarks: Record<Part, string> = {
  planning: "P",
  preparing: "G",
  building: "B",
  repairing: "R",
  judging: "A",
  room: "S",
  quest: "Q",
  owner: "O",
  live: "L",
  other: "W",
  unknown: "?",
}

export type Who = "leader" | "task" | "check" | "judge"

export type Again = {
  at: number
  who: Who
  n?: number
  cause: Cause
  from?: MergeFrom
  why?: string
  server?: string
  model?: string
}

export type PastRun = {
  who: Who
  n?: number
  server: string
  model?: string
  started: number
  ended?: number
}

export type Past = {
  id: string
  n: number
  title: string
  state: QuestState
  /** It was live and the owner took it back. */
  takenBack?: true
  /** True when the quest ran in the fast lane for small changes. */
  small?: boolean
  /** Minutes from the owner's wish (`wished`, else `at`) to delivery (`ended`), only for delivered small quests. */
  wishToLive?: number
  at: number
  /** The day it was over (taken back: when it was taken back). For the date only, never for a length. */
  ended?: number
  minutes: number
  parts: Record<Part, number>
  again: Again[]
  runs: PastRun[]
  rounds: number
  merges: number
  /** True when the quest's events do not begin with "posted" (early steps were not written down). */
  partial?: boolean
}

export type Reason = {
  cause: Cause
  count: number
  quests: number[]
  example: string
}

export type Summary = {
  count: number
  delivered: number
  stopped: number
  medianMinutes: number
  parts: Record<Part, number>
  again: number
  rounds: number
  merges: number
  byCause: Record<Cause, number>
}

export type History = {
  quests: Past[]
  reasons: Reason[]
  last: Summary | null
  before: Summary | null
  changes: string[]
}

function emptyParts(): Record<Part, number> {
  return { planning: 0, preparing: 0, building: 0, repairing: 0, judging: 0, room: 0, quest: 0, owner: 0, live: 0, other: 0, unknown: 0 }
}

function emptyCauses(): Record<Cause, number> {
  return { fault: 0, merge: 0, limit: 0, server: 0, answer: 0 }
}

const isCause = (x: unknown): x is Cause => x === "fault" || x === "merge" || x === "limit" || x === "server" || x === "answer"
const isWaitCause = (x: unknown): x is WaitCause => x === "room" || x === "quest" || x === "owner" || x === "limit" || x === "git"
const asWho = (x: unknown): Who => x === "leader" || x === "task" || x === "check" || x === "judge" ? x : "task"

/** Gives old `again` and `back` events without a cause one from their fixed sentences in quests.ts. */
export function inferCause(e: Happened): Cause {
  if (isCause(e.cause)) return e.cause
  const w = (e.why ?? "").toLowerCase()
  if (w.includes("no longer merges") || w.includes("does not merge") || w.includes("moved on")) return "merge"
  if (w.includes("did not answer for three minutes")) return "server"
  if (w.includes("reached its limit")) return "limit"
  if (w.includes("without a result") || w.includes("without a word") || w.includes("no usable answer") || w.includes("reported nothing")) return "answer"
  return "fault"
}

type DocRun = { who: Who; n?: number; repairing: boolean; run: Run }

function collectDocRuns(q: Quest, tasks: Task[]): DocRun[] {
  const out: DocRun[] = []
  if (q.leader) out.push({ who: "leader", repairing: false, run: q.leader })
  for (const t of tasks) {
    const repairing = t.role === "repair" || t.tries > 1
    if (t.run) out.push({ who: "task", n: t.n, repairing, run: t.run })
    if (t.check) out.push({ who: "check", n: t.n, repairing, run: t.check })
  }
  if (q.short?.by && q.short.by.thread !== q.judge?.thread) out.push({ who: "judge", repairing: false, run: q.short.by })
  if (q.judge) out.push({ who: "judge", repairing: false, run: q.judge })
  return out
}

/** Classifies [from, to] using only the stored runs on the documents; whatever is left is 'unknown'. */
function addFromDocs(partsMs: Record<Part, number>, q: Quest, docRuns: DocRun[], from: number, to: number, end: number) {
  if (to <= from) return
  const points = new Set<number>([from, to])
  const intervals = docRuns.map(d => {
    const a = Math.max(from, Math.min(to, d.run.started))
    const b = Math.max(from, Math.min(to, d.run.ended ?? end))
    if (b > a) { points.add(a); points.add(b) }
    return { ...d, a, b }
  }).filter(d => d.b > d.a)

  const liveFrom = q.pushed !== undefined && (q.state === "going" || q.state === "delivered")
    ? Math.max(from, Math.min(to, q.pushed))
    : undefined
  if (liveFrom !== undefined && liveFrom < to) points.add(liveFrom)

  const sorted = [...points].sort((a, b) => a - b)
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!, b = sorted[i + 1]!
    if (b <= a) continue
    let hasBuilding = false, hasRepairing = false, hasJudge = false, hasLeader = false
    for (const iv of intervals) {
      if (iv.a <= a && iv.b >= b) {
        if (iv.who === "task" || iv.who === "check") {
          if (iv.repairing) hasRepairing = true
          else hasBuilding = true
        } else if (iv.who === "judge") hasJudge = true
        else if (iv.who === "leader") hasLeader = true
      }
    }
    let part: Part = "unknown"
    if (hasBuilding) part = "building"
    else if (hasRepairing) part = "repairing"
    else if (hasJudge) part = "judging"
    else if (hasLeader) part = "planning"
    else if (liveFrom !== undefined && a >= liveFrom) part = "live"
    partsMs[part] += b - a
  }
}

function buildRuns(q: Quest, tasks: Task[], events: Happened[], docRuns: DocRun[], end: number): PastRun[] {
  const runs: PastRun[] = []
  const open = new Map<string, PastRun>()
  const key = (who: Who, n?: number) => n === undefined ? who : `${who}:${n}`
  const closeKey = (k: string, at: number) => {
    const cur = open.get(k)
    if (cur && cur.ended === undefined) { cur.ended = at; open.delete(k) }
  }
  const closeAll = (at: number) => {
    for (const k of [...open.keys()]) closeKey(k, at)
  }
  const startRun = (who: Who, server: string | undefined, model: string | undefined, started: number, n?: number) => {
    if (!server) return
    const k = key(who, n)
    closeKey(k, started)
    const entry: PastRun = { who, ...(n !== undefined && { n }), server, ...(model && { model }), started }
    runs.push(entry)
    open.set(k, entry)
  }

  for (const e of events) {
    switch (e.what) {
      case "leader":
        startRun("leader", e.server, e.model, e.at)
        break
      case "planned":
        closeKey("leader", e.at)
        for (const k of [...open.keys()]) if (k.startsWith("task:") || k.startsWith("check:")) closeKey(k, e.at)
        break
      case "begun":
        startRun("task", e.server, e.model, e.at, e.n)
        break
      case "check":
        if (e.n !== undefined) closeKey(key("task", e.n), e.at)
        startRun("check", e.server, e.model, e.at, e.n)
        break
      case "done":
      case "again":
        if (e.n !== undefined) {
          closeKey(key("task", e.n), e.at)
          closeKey(key("check", e.n), e.at)
        }
        break
      case "judge":
        startRun("judge", e.server, e.model, e.at)
        break
      case "passed":
      case "back":
        closeKey("judge", e.at)
        break
      case "lost": {
        const w = asWho(e.who)
        closeKey(key(w, w === "task" || w === "check" ? e.n : undefined), e.at)
        break
      }
      case "delivered":
      case "stopped":
      case "stuck":
      case "large":
        closeAll(e.at)
        break
      default:
        break
    }
  }

  // Close runs that ended on a finished quest even if the final event was missing.
  if (q.ended !== undefined) closeAll(end)

  // Fill models on event-derived runs from matching document runs, and add any document runs
  // not represented in events (for old quests with no events or half events).
  for (const d of docRuns) {
    const match = runs.find(r =>
      r.who === d.who && r.n === d.n && r.server === d.run.server
      && Math.abs(r.started - d.run.started) < 60_000,
    )
    if (match) {
      if (!match.model && d.run.model) match.model = d.run.model
      if (match.ended === undefined && d.run.ended !== undefined) match.ended = d.run.ended
      continue
    }
    // Also avoid duplicating if an event-derived run of the same (who, n) spans this doc run.
    const overlapping = runs.some(r =>
      r.who === d.who && r.n === d.n
      && r.started <= (d.run.ended ?? end) + 5_000
      && (r.ended ?? end) >= d.run.started - 5_000,
    )
    if (!overlapping) {
      runs.push({
        who: d.who,
        ...(d.n !== undefined && { n: d.n }),
        server: d.run.server,
        ...(d.run.model && { model: d.run.model }),
        started: d.run.started,
        ...(d.run.ended !== undefined && { ended: d.run.ended }),
      })
    }
  }

  runs.sort((a, b) => a.started - b.started)
  return runs
}

/** Turns one quest and its tasks into times, parts, retries and runs. */
export function past(q: Quest, tasks: Task[], now = Date.now()): Past {
  const qTasks = tasks.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
  const taskByN = new Map(qTasks.map(t => [t.n, t]))
  const start = q.at
  const end = Math.max(start, q.ended ?? now)
  const totalMs = end - start
  const partsMs = emptyParts()
  const docRuns = collectDocRuns(q, qTasks)
  const rawEvents = [...(q.events ?? [])].sort((a, b) => a.at - b.at)

  const partialQuest = !rawEvents.length || rawEvents[0]!.what !== "posted"

  // Collect `again` entries from events (`again`, `back`, `lost`), and older `pushing` -> `judge` re-judges.
  const again: Again[] = []
  let pushingOpen = false
  for (const e of rawEvents) {
    if (e.what === "again") {
      const who = e.who ? asWho(e.who) : "task"
      again.push({
        at: e.at,
        who,
        ...(e.n !== undefined && (who === "task" || who === "check") && { n: e.n }),
        cause: inferCause(e),
        ...(e.from && { from: e.from }),
        ...(e.why && { why: e.why }),
        ...(e.server && { server: e.server }),
        ...(e.model && { model: e.model }),
      })
      pushingOpen = false
    } else if (e.what === "back") {
      again.push({
        at: e.at,
        who: "judge",
        ...(e.n !== undefined && { n: e.n }),
        cause: inferCause(e),
        ...(e.from && { from: e.from }),
        ...(e.why && { why: e.why }),
        ...(e.server && { server: e.server }),
        ...(e.model && { model: e.model }),
      })
      pushingOpen = false
    } else if (e.what === "lost") {
      const who = asWho(e.who)
      again.push({
        at: e.at,
        who,
        ...(e.n !== undefined && (who === "task" || who === "check") && { n: e.n }),
        cause: inferCause(e),
        ...(e.from && { from: e.from }),
        ...(e.why && { why: e.why }),
        ...(e.server && { server: e.server }),
        ...(e.model && { model: e.model }),
      })
    } else if (e.what === "pushing") {
      pushingOpen = true
    } else if (e.what === "judge") {
      if (pushingOpen) {
        again.push({
          at: e.at,
          who: "judge",
          cause: "merge",
          why: "The main branch moved on, so the Angel tries it once more.",
        })
        pushingOpen = false
      }
    } else if (e.what !== "waits" && e.what !== "on" && e.what !== "paused" && e.what !== "resumed" && e.what !== "step") {
      pushingOpen = false
    }
  }

  if (!rawEvents.length) {
    addFromDocs(partsMs, q, docRuns, start, end, end)
  } else {
    // Augment old event streams that lack a `leader` event with `q.leader.started` when known.
    const hasLeaderEvent = rawEvents.some(e => e.what === "leader")
    const events: Happened[] = [...rawEvents]
    if (!hasLeaderEvent && q.leader) {
      const firstAt = events[0]!.at
      if (q.leader.started >= firstAt || events[0]!.what === "posted") {
        events.push({ at: q.leader.started, what: "leader", who: q.hero, server: q.leader.server, model: q.leader.model })
        events.sort((a, b) => a.at - b.at)
      }
    }

    const partial = events[0]!.what !== "posted"
    const evStart = partial ? Math.max(start, Math.min(end, events[0]!.at)) : start
    if (evStart > start) addFromDocs(partsMs, q, docRuns, start, evStart, end)

    let paused = false
    let asking = false
    let pushWait = false
    let stuck = false
    let leaderRunning = false
    let judgeRunning = false
    let live = false
    let preparing = false
    let waitCause: WaitCause | "other" | null = null
    const runningTasks = new Map<number, { repairing: boolean }>()
    const seenAgain = new Set<number>()
    const askingAgents = new Set<string>()
    const askKey = (e: Happened) => {
      const w = asWho(e.who)
      return (w === "task" || w === "check") && e.n !== undefined ? `${w}:${e.n}` : w
    }

    // For partial event streams, seed state from document runs active at `evStart`.
    if (partial) {
      for (const d of docRuns) {
        const active = d.run.started < evStart && (d.run.ended === undefined || d.run.ended > evStart)
        if (!active) continue
        if (d.who === "leader") leaderRunning = true
        else if (d.who === "judge") judgeRunning = true
        else if ((d.who === "task" || d.who === "check") && d.n !== undefined) {
          runningTasks.set(d.n, { repairing: d.repairing })
        }
      }
      if (q.pushed !== undefined && q.pushed <= evStart && (q.state === "going" || q.state === "delivered")) live = true
    }

    const classify = (): Part => {
      if (paused || asking || pushWait || stuck) return "owner"
      let activeBuilding = false
      let activeRepairing = false
      for (const [n, v] of runningTasks) {
        if (askingAgents.has(`task:${n}`) || askingAgents.has(`check:${n}`)) continue
        if (v.repairing) activeRepairing = true
        else activeBuilding = true
      }
      if (activeBuilding) return "building"
      if (activeRepairing) return "repairing"
      if (judgeRunning && !askingAgents.has("judge")) return "judging"
      if (leaderRunning && !askingAgents.has("leader")) return "planning"
      if (askingAgents.size > 0) return "owner"
      if (waitCause) {
        if (waitCause === "room") return "room"
        if (waitCause === "quest") return "quest"
        if (waitCause === "owner") return "owner"
        return "other"
      }
      if (live) return "live"
      if (preparing) return "preparing"
      return "unknown"
    }

    let cursor = evStart
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!
      const t = Math.max(cursor, Math.min(end, e.at))
      if (t > cursor) {
        partsMs[classify()] += t - cursor
        cursor = t
      }

      switch (e.what) {
        case "posted":
        case "taken":
          break
        case "step":
          preparing = true
          asking = false
          pushWait = false
          stuck = false
          break
        case "leader":
          leaderRunning = true
          askingAgents.delete("leader")
          preparing = false
          asking = false
          stuck = false
          live = false
          break
        case "planned": {
          leaderRunning = false
          askingAgents.delete("leader")
          for (const k of [...askingAgents]) if (k.startsWith("task:") || k.startsWith("check:")) askingAgents.delete(k)
          preparing = false
          runningTasks.clear()
          const afterIdx = events.findIndex((x, idx) => idx > i && x.what !== "paused" && x.what !== "resumed" && x.what !== "waits" && x.what !== "on" && x.what !== "step")
          const after = afterIdx >= 0 ? events[afterIdx] : undefined
          if (after?.what === "go") {
            asking = true
          } else if (after?.what === "added") {
            const nextAfter = events.slice(afterIdx + 1).find(x => x.what !== "paused" && x.what !== "resumed" && x.what !== "added" && x.what !== "step")
            if (nextAfter?.what === "leader" || nextAfter?.what === "planned" || (!nextAfter && q.state === "planning")) asking = true
          } else if (!after && (q.state === "asking" || (q.state === "paused" && q.before === "asking"))) {
            asking = true
          } else if (after?.what === "stopped" && q.ready === undefined && !qTasks.some(task => task.run)) {
            asking = true
          }
          break
        }
        case "go":
          asking = false
          preparing = false
          break
        case "added":
          if (asking) asking = false
          if (pushWait) pushWait = false
          if (stuck) stuck = false
          if (judgeRunning) {
            const after = events.slice(i + 1).find(x => x.what !== "added")
            if (after && after.what !== "passed" && after.what !== "back" && !(after.what === "lost" && after.who === "judge")) {
              judgeRunning = false
            }
          }
          break
        case "begun":
          if (e.n !== undefined) {
            const tDoc = taskByN.get(e.n)
            const repairing = tDoc?.role === "repair" || seenAgain.has(e.n) || (partial && (tDoc?.tries ?? 0) > 1)
            runningTasks.set(e.n, { repairing })
            askingAgents.delete(`task:${e.n}`)
            askingAgents.delete(`check:${e.n}`)
          }
          preparing = false
          asking = false
          stuck = false
          live = false
          break
        case "check":
          if (e.n !== undefined) {
            if (!runningTasks.has(e.n)) {
              const tDoc = taskByN.get(e.n)
              const repairing = tDoc?.role === "repair" || seenAgain.has(e.n) || (partial && (tDoc?.tries ?? 0) > 1)
              runningTasks.set(e.n, { repairing })
            }
            askingAgents.delete(`task:${e.n}`)
            askingAgents.delete(`check:${e.n}`)
          }
          preparing = false
          break
        case "done":
          if (e.n !== undefined) {
            runningTasks.delete(e.n)
            askingAgents.delete(`task:${e.n}`)
            askingAgents.delete(`check:${e.n}`)
          }
          break
        case "again":
          preparing = false
          if (e.who === "judge") {
            judgeRunning = false
            askingAgents.delete("judge")
            live = false
            pushWait = false
          } else if (e.n !== undefined) {
            runningTasks.delete(e.n)
            askingAgents.delete(`task:${e.n}`)
            askingAgents.delete(`check:${e.n}`)
            seenAgain.add(e.n)
          }
          break
        case "lost": {
          preparing = false
          const w = asWho(e.who)
          if (w === "leader") { leaderRunning = false; askingAgents.delete("leader") }
          else if (w === "judge") { judgeRunning = false; askingAgents.delete("judge") }
          else if ((w === "task" || w === "check") && e.n !== undefined) {
            runningTasks.delete(e.n)
            askingAgents.delete(`task:${e.n}`)
            askingAgents.delete(`check:${e.n}`)
          }
          break
        }
        case "asks":
          askingAgents.add(askKey(e))
          break
        case "answered":
          askingAgents.delete(askKey(e))
          break
        case "judge":
          judgeRunning = true
          askingAgents.delete("judge")
          preparing = false
          live = false
          pushWait = false
          stuck = false
          break
        case "back":
          judgeRunning = false
          askingAgents.delete("judge")
          preparing = false
          live = false
          pushWait = false
          break
        case "passed": {
          judgeRunning = false
          askingAgents.delete("judge")
          preparing = false
          const next = events[i + 1]
          if (next?.what === "pushing" && next.at - e.at <= 1_000) pushWait = false
          else if (next?.what === "delivered" && next.at - e.at <= 1_000) pushWait = false
          else if (next?.what === "step" && next.at - e.at <= 1_000) pushWait = false
          else pushWait = true
          break
        }
        case "pushing": {
          pushWait = false
          preparing = false
          const after = events.slice(i + 1).find(x => x.what !== "waits" && x.what !== "on" && x.what !== "paused" && x.what !== "resumed" && x.what !== "step")
          const rejudged = after
            ? (after.what === "judge" || after.what === "back" || (after.what === "again" && after.who === "judge"))
            : q.state === "judging"
          live = !rejudged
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
          if (paused) {
            paused = false
          } else {
            stuck = false
            asking = false
            pushWait = false
            leaderRunning = false
            judgeRunning = false
            runningTasks.clear()
            askingAgents.clear()
            live = false
            preparing = false
            waitCause = null
          }
          break
        case "stuck":
          stuck = true
          leaderRunning = false
          judgeRunning = false
          runningTasks.clear()
          askingAgents.clear()
          live = false
          preparing = false
          waitCause = null
          break
        case "large":
          asking = false
          pushWait = false
          stuck = false
          leaderRunning = false
          judgeRunning = false
          runningTasks.clear()
          seenAgain.clear()
          live = false
          preparing = true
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
          runningTasks.clear()
          askingAgents.clear()
          live = false
          preparing = false
          waitCause = null
          break
        default:
          break
      }
    }

    if (end > cursor) {
      partsMs[classify()] += end - cursor
    }
  }

  const parts = emptyParts()
  for (const p of PARTS) parts[p] = partsMs[p] / 60_000
  const minutes = totalMs / 60_000
  const runs = buildRuns(q, qTasks, rawEvents, docRuns, end)
  const takenBack = q.state === "stopped" && !!q.undo
  // Taken back days later: no run reaches past the moment it went live.
  if (takenBack) for (const r of runs) if (r.ended !== undefined && r.ended > end) r.ended = Math.max(r.started, end)
  const over = overAt(q)
  const sawJudge = !!q.judge || !!q.evidence?.length || !!q.found?.length || q.state === "delivered"
    || rawEvents.some(e => e.what === "judge" || e.what === "passed" || e.what === "back")
  const rounds = sawJudge ? Math.max(1, q.round || 1) : 0
  const merges = Math.max(q.merges ?? 0, again.filter(a => a.cause === "merge").length)
  const wishToLive = q.small && q.state === "delivered" && q.ended !== undefined
    ? Math.max(0, q.ended - (q.wished ?? q.at)) / 60_000
    : undefined

  return {
    id: q.id,
    n: q.n,
    title: q.title,
    state: q.state,
    ...(takenBack && { takenBack: true as const }),
    ...(q.small && { small: true }),
    ...(wishToLive !== undefined && { wishToLive }),
    at: q.at,
    ...(over !== undefined && { ended: over }),
    minutes,
    parts,
    again,
    runs,
    rounds,
    merges,
    ...(partialQuest && { partial: true }),
  }
}

function median(values: number[]): number {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

function summarize(slice: Past[]): Summary | null {
  if (!slice.length) return null
  const parts = emptyParts()
  for (const p of PARTS) parts[p] = median(slice.map(q => q.parts[p]))
  const byCause = emptyCauses()
  let again = 0, rounds = 0, merges = 0
  for (const q of slice) {
    again += q.again.length
    rounds += q.rounds
    merges += q.merges
    for (const a of q.again) byCause[a.cause]++
  }
  return {
    count: slice.length,
    delivered: slice.filter(q => q.state === "delivered").length,
    stopped: slice.filter(q => q.state === "stopped" && !q.takenBack).length,
    medianMinutes: median(slice.map(q => q.minutes)),
    parts,
    again,
    rounds,
    merges,
    byCause,
  }
}

function fmtMinutes(m: number): string {
  if (m < 0.05) return "0 minutes"
  if (m < 1) return `${Math.round(m * 60)} seconds`
  const rounded = m >= 10 ? Math.round(m) : Math.round(m * 10) / 10
  return rounded === 1 ? "1 minute" : `${rounded} minutes`
}

function fmtShort(m: number): string {
  if (m < 0.05) return "0m"
  if (m < 1) return `${Math.round(m * 60)}s`
  if (m < 60) return `${m >= 10 ? Math.round(m) : Math.round(m * 10) / 10}m`
  const h = Math.floor(m / 60), rem = Math.round(m % 60)
  return rem ? `${h}h ${rem}m` : `${h}h`
}

function fmtRate(n: number): string {
  const r = Math.round(n * 10) / 10
  return Number.isInteger(r) ? `${r}` : r.toFixed(1)
}

function describeChanges(last: Summary | null, before: Summary | null): string[] {
  if (!last) return ["No finished quests yet, so there is nothing to compare."]
  if (!before) {
    return [`Only ${last.count} finished ${last.count === 1 ? "quest" : "quests"} so far (median ${fmtMinutes(last.medianMinutes)}); nothing earlier to compare yet.`]
  }
  const lines: string[] = [
    `Compared the last ${last.count} quests with the ${before.count} before.`,
    `A quest takes ${fmtMinutes(last.medianMinutes)} now, ${fmtMinutes(before.medianMinutes)} before.`,
  ]

  const lastRate = last.again / last.count
  const beforeRate = before.again / before.count
  if (last.again > 0 || before.again > 0) {
    lines.push(`Second tries and lost runs: ${fmtRate(lastRate)} per quest now, ${fmtRate(beforeRate)} before.`)
  } else {
    lines.push("No second tries or lost runs in either group.")
  }

  // Highlight up to 2 parts with the largest median shift of at least 1 minute.
  const shifts = PARTS
    .filter(p => p !== "unknown")
    .map(p => ({ p, now: last.parts[p], prev: before.parts[p], diff: Math.abs(last.parts[p] - before.parts[p]) }))
    .filter(x => x.diff >= 1)
    .sort((a, b) => b.diff - a.diff)
    .slice(0, 2)
  for (const s of shifts) {
    const subject = s.p === "judging" ? "The Angel" : partWords[s.p]
    lines.push(`${subject} takes ${fmtMinutes(s.now)} now, ${fmtMinutes(s.prev)} before.`)
  }

  if (last.stopped > 0 || before.stopped > 0) {
    lines.push(`Delivered ${last.delivered} of ${last.count} now, ${before.delivered} of ${before.count} before.`)
  }

  return lines
}

/** Summarizes delivered and stopped quests (newest first) for one workspace (or all when project is omitted). */
export function history(quests: Quest[], tasks: Task[], project?: string, now = Date.now()): History {
  const filtered = quests
    .filter(q => (!project || q.project === project) && (q.state === "delivered" || q.state === "stopped") && q.joined === undefined)
    .sort((a, b) => (overAt(b) ?? b.at) - (overAt(a) ?? a.at) || b.n - a.n)

  const byQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    const list = byQuest.get(t.quest)
    if (list) list.push(t)
    else byQuest.set(t.quest, [t])
  }

  const pastQuests = filtered.map(q => past(q, byQuest.get(q.id) ?? [], now))

  // Aggregate retry/lost reasons across all finished quests.
  const reasonMap = new Map<Cause, { count: number; quests: number[]; example: string }>()
  for (const q of pastQuests) {
    for (const a of q.again) {
      const cur = reasonMap.get(a.cause) ?? { count: 0, quests: [], example: "" }
      cur.count++
      if (!cur.quests.includes(q.n)) cur.quests.push(q.n)
      if (!cur.example && a.why) cur.example = a.why.replace(/\s+/g, " ").trim().slice(0, 140)
      reasonMap.set(a.cause, cur)
    }
  }
  const reasons: Reason[] = CAUSES
    .flatMap(cause => {
      const r = reasonMap.get(cause)
      return r ? [{ cause, count: r.count, quests: r.quests, example: r.example }] : []
    })
    .sort((a, b) => b.count - a.count || CAUSES.indexOf(a.cause) - CAUSES.indexOf(b.cause))

  const last = summarize(pastQuests.slice(0, 10))
  const before = summarize(pastQuests.slice(10, 20))
  const changes = describeChanges(last, before)

  return { quests: pastQuests, reasons, last, before, changes }
}

/** Builds a fixed-width letter bar representing where a quest's time went. */
export function bar(parts: Record<Part, number>, width = 20): string {
  const total = PARTS.reduce((sum, p) => sum + Math.max(0, parts[p]), 0)
  if (total <= 0) return ".".repeat(width)
  const exact = PARTS.map(p => ({ p, val: (Math.max(0, parts[p]) / total) * width }))
  const counts = new Map<Part, number>(exact.map(x => [x.p, Math.floor(x.val)]))
  let left = width - [...counts.values()].reduce((a, b) => a + b, 0)
  const order = [...exact].sort((a, b) => (b.val - Math.floor(b.val)) - (a.val - Math.floor(a.val)))
  for (const x of order) {
    if (left <= 0) break
    if (x.val <= 0) continue
    counts.set(x.p, (counts.get(x.p) ?? 0) + 1)
    left--
  }
  return PARTS.map(p => partMarks[p].repeat(counts.get(p) ?? 0)).join("")
}

function fmtWish(m: number): string {
  if (m < 0.05) return "0 min"
  if (m < 1) return `${Math.round(m * 60)} s`
  const roundedMin = Math.round(m)
  if (roundedMin < 60) {
    const r = m >= 10 ? roundedMin : Math.round(m * 10) / 10
    return `${r} min`
  }
  const h = Math.floor(roundedMin / 60)
  const rem = roundedMin % 60
  return rem ? `${h} h ${rem} min` : `${h} h`
}

/** Plain-text report of history, for terminals and for the nightly improve agent. */
export function tell(h: History): string {
  const lines: string[] = []
  lines.push("Comparison")
  for (const c of h.changes) lines.push(`  ${c}`)

  if (!h.quests.length) return lines.join("\n")

  lines.push("")
  lines.push(`Quests (${h.quests.length})`)
  const usedParts = new Set<Part>()
  for (const q of h.quests) {
    const num = `Q${q.n}`.padEnd(5)
    const state = stateWord(q.state).padEnd(9)
    const dur = fmtShort(q.minutes).padStart(7)
    const b = bar(q.parts, 20)
    const extra: string[] = []
    if (q.small) {
      extra.push("small")
      if (q.wishToLive !== undefined) extra.push(`wish to live ${fmtWish(q.wishToLive)}`)
    }
    if (q.rounds > 1) extra.push(`${q.rounds} rounds`)
    if (q.merges > 0) extra.push(`${q.merges} ${q.merges === 1 ? "merge" : "merges"}`)
    if (q.again.length > 0) extra.push(`${q.again.length} ${q.again.length === 1 ? "retry" : "retries"}`)
    lines.push(`  ${num} ${state} ${dur}  [${b}]  ${q.title}${extra.length ? ` (${extra.join(", ")})` : ""}`)
    const breakdown = PARTS
      .filter(p => q.parts[p] > 0)
      .map(p => { usedParts.add(p); return `${partWords[p]} ${fmtShort(q.parts[p])}` })
    if (breakdown.length) lines.push(`        ${breakdown.join(", ")}`)
    if (q.partial) lines.push(`        ${partialNote}`)
  }

  const legendParts = usedParts.size ? PARTS.filter(p => usedParts.has(p)) : PARTS
  lines.push("")
  lines.push(`Legend: ${legendParts.map(p => `${partMarks[p]} ${partWords[p]}`).join(", ")}`)

  lines.push("")
  lines.push("Most frequent reasons for another try")
  if (!h.reasons.length) {
    lines.push("  None.")
  } else {
    for (const r of h.reasons) {
      const qs = r.quests.slice(0, 6).map(n => `Q${n}`).join(", ") + (r.quests.length > 6 ? ", ..." : "")
      lines.push(`  ${causeWords[r.cause]}: ${r.count} (${qs})${r.example ? ` — ${r.example}` : ""}`)
    }
  }

  return lines.join("\n")
}

/** What a scout may read of the quests it is given: two files, never a key, nothing of the God or the settings. */
export function scoutFiles(quests: Quest[], tasks: Task[], now = Date.now()): Record<"history.txt" | "quests.json", string> {
  const rows = [...quests].sort((a, b) => a.n - b.n).map(q => {
    const mine = tasks.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
    const p = past(q, mine, now)
    return {
      number: q.n, title: q.title, goal: q.goal, state: q.state,
      ...(p.small && { small: true }),
      times: { posted: new Date(q.at).toISOString(), ...(q.ended && { ended: new Date(q.ended).toISOString() }), minutes: p.minutes, ...(p.wishToLive !== undefined && { wishToLive: p.wishToLive }) },
      parts: p.parts,
      findings: q.findings ?? [],
      tasks: mine.map(t => ({ n: t.n, title: t.title, role: t.role, model: t.run?.model, result: t.result, summary: t.summary, tries: t.tries, reasons: t.tried })),
    }
  })
  // Each text on its own, so that hiding never breaks the file.
  return { "history.txt": hide(tell(history(quests, tasks, undefined, now))), "quests.json": JSON.stringify(rows, (_, v) => typeof v === "string" ? hide(v) : v, 1) }
}
