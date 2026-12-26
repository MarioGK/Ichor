/** Background transcript capture, retry queue, and 2-minute live refresh. */
import { all, get, newId } from "../store.ts"
import * as t3 from "../t3.ts"
import { inferEndedState, saveProjectTurns, saveQuestAgents } from "./records.ts"
import { writeTranscriptFile } from "./storage.ts"
import { buildTranscript } from "./transcript.ts"
import { agentsTiming, type KeptAgent, type KeptTurn } from "./types.ts"

type CaptureJob =
  | { kind: "quest"; questId: string; thread: string; tries: number; due: number; final: boolean }
  | { kind: "god"; projectId: string; started: number; tries: number; due: number; final: boolean }

const queue = new Map<string, CaptureJob>()
const capturing = new Set<string>()
const lastRefresh = new Map<string, number>()

export function clearCaptureQueue() {
  queue.clear()
}

export function enqueueQuestCapture(questId: string, thread: string, final = true) {
  const key = `q:${questId}:${thread}`
  const existing = queue.get(key)
  if (existing) {
    existing.final = existing.final || final
    existing.due = Math.min(existing.due, Date.now())
    return
  }
  queue.set(key, { kind: "quest", questId, thread, tries: 0, due: Date.now(), final })
  void drainQueue()
}

export function enqueueGodCapture(projectId: string, started: number, final = true) {
  const key = `g:${projectId}:${started}`
  const existing = queue.get(key)
  if (existing) {
    existing.final = existing.final || final
    existing.due = Math.min(existing.due, Date.now())
    return
  }
  queue.set(key, { kind: "god", projectId, started, tries: 0, due: Date.now(), final })
  void drainQueue()
}

async function runQuestCapture(questId: string, thread: string): Promise<"done" | "retry" | "gone"> {
  const q = get("quest", questId)
  if (!q) return "done"
  const agents = [...((q.agents ?? []) as KeptAgent[])]
  const idx = agents.findIndex(a => a.thread === thread)
  if (idx < 0) return "done"
  const agent = agents[idx]!
  const s = get("server", agent.server)
  if (!s) return "gone"

  const res = await t3.fetchMessages(s, thread)
  if (!res.ok) {
    if (res.gone) {
      const curQ = get("quest", questId)
      if (curQ?.agents) {
        const curAgents = [...(curQ.agents as KeptAgent[])]
        const curIdx = curAgents.findIndex(a => a.thread === thread)
        if (curIdx >= 0 && !curAgents[curIdx]!.missing) {
          curAgents[curIdx] = { ...curAgents[curIdx]!, missing: true }
          saveQuestAgents(curQ, curAgents)
        }
      }
      return "gone"
    }
    return "retry"
  }

  const ownerHashes = new Set(agent.said ?? [])
  const { transcript } = await buildTranscript(res.data, { isGod: false, ownerHashes, reduced: res.reduced })

  // Refresh after async work
  const curQ = get("quest", questId)
  if (!curQ) return "done"
  const curAgents = [...((curQ.agents ?? []) as KeptAgent[])]
  const curIdx = curAgents.findIndex(a => a.thread === thread)
  if (curIdx < 0) return "done"
  let cur = curAgents[curIdx]!
  // The engine writes down why an agent ended right after it ended.
  if (cur.state === "done" && cur.ended !== undefined && cur.capturedAt === undefined) {
    const end = inferEndedState(curQ, cur.role, cur.n, cur.started)
    if (end.state !== "done") curAgents[curIdx] = cur = { ...cur, ...end }
  }

  const id = cur.transcript ?? newId()
  // Avoid redundant writes during live refreshes when nothing changed.
  const unchangedSize = cur.transcript === id && cur.size === transcript.size && Boolean(cur.cut) === Boolean(transcript.cut) && cur.state === "running"
  await writeTranscriptFile(id, transcript)
  const now = Date.now()
  lastRefresh.set(`q:${questId}:${thread}`, now)
  if (!unchangedSize || cur.capturedAt === undefined || (cur.ended !== undefined && cur.capturedAt < cur.ended)) {
    curAgents[curIdx] = {
      ...cur,
      transcript: id,
      size: transcript.size,
      ...(transcript.cut ? { cut: true } : { cut: undefined }),
      capturedAt: now,
      missing: undefined,
    }
    saveQuestAgents(curQ, curAgents)
  }
  return "done"
}

async function runGodCapture(projectId: string, started: number): Promise<"done" | "retry" | "gone"> {
  const p = get("project", projectId)
  if (!p) return "done"
  const turns = [...((p.godTurns ?? []) as KeptTurn[])]
  const idx = turns.findIndex(t => t.started === started)
  if (idx < 0) return "done"
  const turn = turns[idx]!
  const s = get("server", turn.server)
  if (!s) return "gone"

  const res = await t3.fetchMessages(s, turn.thread)
  if (!res.ok) {
    if (res.gone) {
      const curP = get("project", projectId)
      if (curP?.godTurns) {
        const curTurns = [...(curP.godTurns as KeptTurn[])]
        const curIdx = curTurns.findIndex(t => t.started === started)
        if (curIdx >= 0 && !curTurns[curIdx]!.missing) {
          curTurns[curIdx] = { ...curTurns[curIdx]!, missing: true }
          saveProjectTurns(curP, curTurns)
        }
      }
      return "gone"
    }
    return "retry"
  }

  const { transcript, ordinal } = await buildTranscript(res.data, { isGod: true, ordinal: turn.ordinal, reduced: res.reduced })

  const curP = get("project", projectId)
  if (!curP) return "done"
  const curTurns = [...((curP.godTurns ?? []) as KeptTurn[])]
  const curIdx = curTurns.findIndex(t => t.started === started)
  if (curIdx < 0) return "done"
  const cur = curTurns[curIdx]!

  const id = cur.transcript ?? newId()
  await writeTranscriptFile(id, transcript)
  const now = Date.now()
  lastRefresh.set(`g:${projectId}:${started}`, now)
  curTurns[curIdx] = {
    ...cur,
    ...(ordinal !== undefined && { ordinal }),
    transcript: id,
    size: transcript.size,
    ...(transcript.cut ? { cut: true } : { cut: undefined }),
    capturedAt: now,
    missing: undefined,
  }
  saveProjectTurns(curP, curTurns)
  return "done"
}

export async function drainQueue() {
  const now = Date.now()
  for (const [key, job] of [...queue.entries()]) {
    if (job.due > now || capturing.has(key)) continue
    capturing.add(key)
    void (async () => {
      try {
        const outcome = job.kind === "quest"
          ? await runQuestCapture(job.questId, job.thread)
          : await runGodCapture(job.projectId, job.started)
        if (outcome === "done" || outcome === "gone") {
          queue.delete(key)
        } else {
          const wait = agentsTiming.retryWaits[job.tries]
          if (wait === undefined) {
            queue.delete(key)
          } else {
            job.tries++
            job.due = Date.now() + wait
          }
        }
      } catch (e) {
        console.warn("Transcript capture failed:", e instanceof Error ? e.message : e)
        const wait = agentsTiming.retryWaits[job.tries]
        if (wait === undefined) queue.delete(key)
        else { job.tries++; job.due = Date.now() + wait }
      } finally {
        capturing.delete(key)
      }
    })()
  }
}

/** Schedules 2-minute live refreshes for running agents and drains pending capture retries. */
export function agentsTick(now = Date.now()) {
  for (const q of all("quest")) {
    for (const a of (q.agents ?? []) as KeptAgent[]) {
      if (a.state !== "running") continue
      const key = `q:${q.id}:${a.thread}`
      const last = lastRefresh.get(key) ?? a.capturedAt ?? a.started
      if (now - last >= agentsTiming.refreshMs) {
        lastRefresh.set(key, now)
        enqueueQuestCapture(q.id, a.thread, false)
      }
    }
  }
  for (const p of all("project")) {
    for (const t of (p.godTurns ?? []) as KeptTurn[]) {
      if (t.state !== "running") continue
      const key = `g:${p.id}:${t.started}`
      const last = lastRefresh.get(key) ?? t.capturedAt ?? t.started
      if (now - last >= agentsTiming.refreshMs) {
        lastRefresh.set(key, now)
        enqueueGodCapture(p.id, t.started, false)
      }
    }
  }
  void drainQueue()
}

/** Test/trial helper: waits for queued transcript captures to finish. */
export async function flushCaptures(ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    void drainQueue()
    const hasDue = [...queue.values()].some(j => j.due <= Date.now())
    if (!hasDue && !capturing.size) return
    await Bun.sleep(25)
  }
}
