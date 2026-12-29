/** Engine end hints, owner-say tracking, public projections, legacy synthesis, and store snapshot/save helpers. */
import { reviewOf, seraphRuns } from "../seraphim.ts"
import { all, get, saveQuiet } from "../store.ts"
import type { AgentRole, AgentRun, AgentState, GodTurn, Project, Quest, Run, Task } from "../types.ts"
import { activityTask } from "./delivered-activity.ts"
import { deleteTranscriptFile } from "./storage.ts"
import {
  MAX_AGENTS,
  MAX_SAID_HASHES,
  MAX_SAID_IDS,
  MAX_TURNS,
  plainWhy,
  textHash,
  type KeptAgent,
  type KeptTurn,
} from "./types.ts"

// --- Engine hints & owner-say tracking ---

export type EndHint = { state: AgentState; why?: string; at: number }
export const agentHints = new Map<string, EndHint>()
export const godHints = new Map<string, EndHint>()

/** Called by quests.ts right before ending/replacing a run when it knows the exact end state and plain reason. */
export function noteAgentEnd(questId: string, thread: string | undefined, state: AgentState, why?: string) {
  if (!thread) return
  agentHints.set(`${questId}\0${thread}`, { state, why: plainWhy(why), at: Date.now() })
}

/** Called by god.ts right before ending/clearing a God turn when it knows the exact end state and plain reason. */
export function noteGodEnd(projectId: string, started: number | undefined, state: AgentState, why?: string) {
  if (!started) return
  godHints.set(`${projectId}\0${started}`, { state, why: plainWhy(why), at: Date.now() })
}

export function consumeHint(map: Map<string, EndHint>, key: string): EndHint | undefined {
  const h = map.get(key)
  if (!h) return
  map.delete(key)
  return Date.now() - h.at < 60_000 ? h : undefined
}

const inFlightSayIds = new Set<string>()

/** Checks whether an agent.say id has already been accepted (in flight or persisted). */
export function hasOwnerSayId(questId: string, thread: string, id: string): boolean {
  if (inFlightSayIds.has(`${questId}\0${thread}\0${id}`)) return true
  const q = get("quest", questId)
  const rec = (q?.agents as KeptAgent[] | undefined)?.find(a => a.thread === thread)
  return Boolean(rec?.saidIds?.includes(id))
}

export function beginOwnerSayId(questId: string, thread: string, id: string): boolean {
  const key = `${questId}\0${thread}\0${id}`
  if (inFlightSayIds.has(key) || hasOwnerSayId(questId, thread, id)) return false
  inFlightSayIds.add(key)
  return true
}

export function cancelOwnerSayId(questId: string, thread: string, id: string) {
  inFlightSayIds.delete(`${questId}\0${thread}\0${id}`)
}

/** Persists the owner-written text hash (for `who: "owner"`) and optional idempotency id on the agent record. */
export function recordOwnerSay(questId: string, thread: string, cleanText: string, id?: string) {
  if (id) inFlightSayIds.delete(`${questId}\0${thread}\0${id}`)
  const q = get("quest", questId)
  if (!q) return
  const agents = agentsOfQuest(q)
  const idx = agents.findIndex(a => a.thread === thread)
  if (idx < 0) return
  const cur = agents[idx]!
  const h = textHash(cleanText)
  const said = cur.said?.includes(h) ? cur.said : [...(cur.said ?? []), h].slice(-MAX_SAID_HASHES)
  const saidIds = id && !cur.saidIds?.includes(id) ? [...(cur.saidIds ?? []), id].slice(-MAX_SAID_IDS) : cur.saidIds
  if (said === cur.said && saidIds === cur.saidIds) return
  agents[idx] = { ...cur, said, ...(saidIds && { saidIds }) }
  saveQuestAgents(q, agents)
}

// --- Synthesizing legacy records and cleaning public output ---

export function publicAgent(a: KeptAgent): AgentRun {
  return {
    thread: a.thread,
    role: a.role,
    ...(a.n !== undefined && { n: a.n }),
    ...(a.round !== undefined && { round: a.round }),
    server: a.server,
    model: a.model,
    ...(a.branch && { branch: a.branch }),
    started: a.started,
    ...(a.ended !== undefined && { ended: a.ended }),
    state: a.state,
    ...(a.why && { why: plainWhy(a.why) }),
    ...(a.size !== undefined && { size: a.size }),
    ...(a.cut && { cut: true }),
  }
}

export function publicTurn(t: KeptTurn): GodTurn & { role: "god" } {
  return {
    role: "god",
    started: t.started,
    ...(t.ended !== undefined && { ended: t.ended }),
    thread: t.thread,
    server: t.server,
    model: t.model,
    ...(t.room && { room: t.room }),
    state: t.state,
    ...(t.why && { why: plainWhy(t.why) }),
    ...(t.size !== undefined && { size: t.size }),
    ...(t.cut && { cut: true }),
  }
}

function inferStateFromRun(r: Run, q: Quest, p?: Project): AgentState {
  if (!r.ended) {
    if (p?.archived || q.state === "stopped") return "stopped"
    return "running"
  }
  return "done"
}

/** All known agents of a quest in order of start, synthesizing records for legacy quests from before this change. */
export function agentsOfQuest(q: Quest, tasks = all("task").filter(t => t.quest === q.id)): KeptAgent[] {
  const p = get("project", q.project)
  const byThread = new Map<string, KeptAgent>()
  for (const a of (q.agents ?? []) as KeptAgent[]) byThread.set(a.thread, a)

  const addFallback = (r: Run | undefined, role: AgentRole, extra: { n?: number; round?: number } = {}) => {
    if (!r?.thread || byThread.has(r.thread)) return
    byThread.set(r.thread, {
      thread: r.thread,
      role,
      ...extra,
      server: r.server,
      model: r.model,
      ...(r.branch && { branch: r.branch }),
      started: r.started,
      ...(r.ended !== undefined && { ended: r.ended }),
      state: inferStateFromRun(r, q, p),
    })
  }

  addFallback(q.leader, "leader")
  if (q.short?.by) addFallback(q.short.by, "judge", { round: q.round })
  addFallback(q.judge, q.short ? "short" : "judge", { round: q.round })
  const review = reviewOf(q)
  if (review) for (const r of seraphRuns(q)) addFallback(r, "judge", { round: review.round })
  for (const t of tasks) {
    addFallback(t.run, t.role ?? "builder", { n: t.n })
    addFallback(t.check, "check", { n: t.n })
  }

  return [...byThread.values()].sort((a, b) => a.started - b.started || a.thread.localeCompare(b.thread))
}

/** Use recorded completions on read only. Transcript capture and owner
 * messages must never write a projected end back to the stored record. */
export function questActivity(q: Quest) {
  const tasks = all("task").filter(t => t.quest === q.id)
  return agentsOfQuest(q, tasks.map(t => activityTask(q, t)))
}

/** The God's second thread, for turns with a member's words. */
export const second = (p: Project): Record<string, Run> => p.memberGod ? { members: p.memberGod } : {}

/** All known God turns of a workspace in order of start, synthesizing from the live runs when there are none. */
export function turnsOfProject(p: Project): KeptTurn[] {
  const byStarted = new Map<number, KeptTurn>()
  for (const t of (p.godTurns ?? []) as KeptTurn[]) byStarted.set(t.started, t)

  const addFallback = (r: Run | undefined, room?: string) => {
    if (!r?.thread || byStarted.has(r.started)) return
    byStarted.set(r.started, {
      started: r.started,
      ...(r.ended !== undefined && { ended: r.ended }),
      thread: r.thread,
      server: r.server,
      model: r.model,
      ...(room && { room }),
      state: r.ended ? "done" : p.archived ? "stopped" : "running",
    })
  }
  addFallback(p.god)
  for (const [room, run] of Object.entries(second(p))) addFallback(run, room)

  return [...byStarted.values()].sort((a, b) => a.started - b.started)
}

// --- Store snapshots and quiet writes ---

export type QuestSnap = {
  state: Quest["state"]
  leader?: Run
  judge?: Run
  short?: boolean
  shortBy?: string
  round: number
}
export type TaskSnap = {
  quest: string
  n: number
  role?: Task["role"]
  state: Task["state"]
  run?: Run
  check?: Run
}
export type ProjectSnap = {
  archived?: number
  god?: Run
  halls: Record<string, Run>
}

export const prevQuests = new Map<string, QuestSnap>()
export const prevTasks = new Map<string, TaskSnap>()
export const prevProjects = new Map<string, ProjectSnap>()
export const savingSelf = new Set<string>()

export function snapQuest(q: Quest): QuestSnap {
  return { state: q.state, leader: q.leader, judge: q.judge, short: !!q.short, shortBy: q.short?.by?.thread, round: q.round }
}
export function snapTask(t: Task): TaskSnap {
  return { quest: t.quest, n: t.n, role: t.role, state: t.state, run: t.run, check: t.check }
}
export function snapProject(p: Project): ProjectSnap {
  return { archived: p.archived, god: p.god, halls: second(p) }
}

function trimAgents(agents: KeptAgent[]): KeptAgent[] {
  if (agents.length <= MAX_AGENTS) return agents
  // Keep running agents and newest ended agents up to MAX_AGENTS.
  const sorted = [...agents].sort((a, b) => a.started - b.started || a.thread.localeCompare(b.thread))
  const out = [...sorted]
  while (out.length > MAX_AGENTS) {
    const dropIdx = out.findIndex(a => a.state !== "running")
    if (dropIdx >= 0) out.splice(dropIdx, 1)
    else out.shift()
  }
  return out
}

export function saveQuestAgents(q: Quest, agents: KeptAgent[]) {
  const trimmed = trimAgents(agents)
  const latest = get("quest", q.id)
  if (!latest) return
  if (JSON.stringify(latest.agents ?? []) === JSON.stringify(trimmed)) return
  const key = `quest:${q.id}`
  savingSelf.add(key)
  try {
    const updated = { ...latest, agents: trimmed }
    prevQuests.set(q.id, snapQuest(updated))
    saveQuiet("quest", updated)
  } finally {
    savingSelf.delete(key)
  }
}

export function saveProjectTurns(p: Project, turns: KeptTurn[]) {
  const sorted = [...turns].sort((a, b) => a.started - b.started)
  const dropped = sorted.length > MAX_TURNS ? sorted.slice(0, sorted.length - MAX_TURNS) : []
  const kept = sorted.length > MAX_TURNS ? sorted.slice(-MAX_TURNS) : sorted
  const latest = get("project", p.id)
  if (!latest) return
  if (JSON.stringify(latest.godTurns ?? []) === JSON.stringify(kept)) return
  const key = `project:${p.id}`
  savingSelf.add(key)
  try {
    const updated = { ...latest, godTurns: kept }
    prevProjects.set(p.id, snapProject(updated))
    saveQuiet("project", updated)
  } finally {
    savingSelf.delete(key)
  }
  for (const d of dropped) {
    if (d.transcript) void deleteTranscriptFile(d.transcript)
  }
}

export function inferEndedState(q: Quest, role: AgentRole, n?: number, since = 0): { state: AgentState; why?: string } {
  const p = get("project", q.project)
  if (p?.archived) return { state: "stopped", why: "The workspace was archived." }
  if (q.state === "stopped") return { state: "stopped", why: "Stopped by the owner." }
  // Inspect recent events (newest first, within last 10s) for lost/failed cause.
  const now = Date.now()
  for (let i = (q.events?.length ?? 0) - 1; i >= 0; i--) {
    const ev = q.events![i]!
    if (now - ev.at > 15_000 || ev.at < since) break
    const matchesTask = n !== undefined ? ev.n === n : ev.n === undefined
    if (ev.what === "lost") {
      const matchesWho =
        (role === "leader" && ev.who === "leader")
        || ((role === "judge" || role === "short") && ev.who === "judge")
        || (role === "check" && ev.who === "check" && matchesTask)
        || (["builder", "scout", "tester", "repair"].includes(role) && ev.who === "task" && matchesTask)
      if (matchesWho) {
        return { state: ev.cause === "server" ? "lost" : "failed", why: plainWhy(ev.why) }
      }
    }
    if (ev.what === "again" && matchesTask && ["builder", "scout", "tester", "repair"].includes(role)) {
      return { state: "failed", why: plainWhy(ev.why) }
    }
  }
  return { state: "done" }
}
