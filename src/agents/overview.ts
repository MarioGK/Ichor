/** Owner-only, read-only dashboard. Never fetch a transcript or contact a worker. */
import { createHash } from "node:crypto"
import { godsOf } from "../access.ts"
import type { Me } from "../auth.ts"
import { MODEL_SPEC_RE } from "../model-list.ts"
import { splitModel } from "../model-words.ts"
import { looksSecret } from "../secret.ts"
import { usable } from "../startup-memory.ts"
import { all } from "../store.ts"
import type { AgentRun, GodTurn, Quest, Server, Task } from "../types.ts"
import { activityTask } from "./delivered-activity.ts"
import { agentsOfQuest, turnsOfProject } from "./records.ts"
import { MAX_AGENTS, MAX_TURNS } from "./types.ts"

export type OverviewRow = {
  id: string
  project: string
  quest: string | null
  task: number | null
  role: string
  state: "running" | "waiting" | "completed" | "failed" | "lost" | "stopped"
  model: string | null
  provider: string | null
  server: string | null
  started: number | null
  ended: number | null
  reason: string | null
  usage: { label: string; value: number; unit: string }[]
}
export type OverviewServer = {
  id: string
  at: number | null
  online: boolean
  load: number | null
  freeGiB: number | null
  totalGiB: number | null
}
export type AgentOverview = { at: number; rows: OverviewRow[]; servers: OverviewServer[]; partial?: boolean }

const stamp = (v?: number) => v && Number.isSafeInteger(v) && v > 0 ? v : null
const safeId = (s: string) => typeof s === "string" && /^[\w-]{1,128}$/.test(s) && !looksSecret(s)
const roles = new Set(["leader", "builder", "scout", "tester", "repair", "check", "judge", "short", "god"])
const states = new Set(["running", "waiting", "completed", "failed", "lost", "stopped"])
const causes = new Map([["fault", "Agent error"], ["limit", "Usage limit"], ["answer", "Invalid answer"],
  ["merge", "Merge conflict"], ["server", "Server unavailable"]])

function heartbeat(s: Server, now: number): OverviewServer {
  const l = s.load
  const online = !!(s.on && l && usable(l, now) && (!s.rented || s.rented.state === "awake"))
  return { id: s.id, at: stamp(l?.at), online, load: online ? l!.load1 : null,
    freeGiB: online ? l!.freeGb : null, totalGiB: online ? l!.totalGb : null }
}

// A retained thread can span multiple attempts. Match failure evidence only within
// this attempt and lane, never by quest number, free-form message or model alone.
function failure(q: Quest, a: AgentRun) {
  const who = a.role === "judge" || a.role === "short" ? "judge"
    : a.role === "leader" || a.role === "check" ? a.role : "task"
  return q.events?.findLast(e => e.at >= a.started && e.at <= (a.ended ?? Infinity)
    && (e.what === "lost" && e.who === who || e.what === "again" && who === "task")
    && e.n === a.n && (!e.server || e.server === a.server) && (!e.model || e.model === a.model))
}

function attempts(q: Quest, tasks: Task[]) {
  // agentsOfQuest normally collapses by thread. Synthesize current runs separately
  // so a retry on the same thread cannot erase a retained terminal outcome.
  const current = agentsOfQuest({ ...q, agents: [] }, [])
  const taskOnly = { ...q, agents: [], leader: undefined, judge: undefined, short: undefined }
  for (const task of tasks) current.push(...agentsOfQuest(taskOnly, [task]))
  const byAttempt = new Map<string, AgentRun>()
  const key = (a: AgentRun) => JSON.stringify([a.thread, a.started])
  for (const a of q.agents ?? []) {
    if (!a.thread) continue
    if (a.state === "running" && current.some(c => c.thread === a.thread && c.started !== a.started)) continue
    if (a.state !== "running" || !byAttempt.has(key(a))) byAttempt.set(key(a), a)
  }
  for (const a of current) {
    const kept = byAttempt.get(key(a))
    if (!kept || kept.state === "running") byAttempt.set(key(a), a)
  }
  return byAttempt.values()
}

export function agentOverview(me: Me): AgentOverview {
  const at = Date.now()
  if (!me.owner) return { at, rows: [], servers: [] }
  let partial = false
  function bounded<T>(list: T[], limit: number) {
    if (list.length <= limit) return list
    partial = true
    return list.slice(-limit)
  }
  const projects = bounded(godsOf(me).filter(p => !p.archived && safeId(p.id)), 256)
  const allowed = new Set(projects.map(p => p.id))
  const servers = bounded(all("server").filter(s => safeId(s.id) &&
    (!s.rented?.project || allowed.has(s.rented.project))), 256).map(s => heartbeat(s, at))
  const tasks = new Map<string, Task[]>()
  for (const t of bounded(all("task"), 20000)) {
    const group = tasks.get(t.quest) ?? []
    group.push(t)
    tasks.set(t.quest, group)
  }
  const rows: OverviewRow[] = []
  function add(project: string, quest: string | null, task: number | null, role: string,
    run?: AgentRun | GodTurn, cause?: string, waitAt?: number) {
    if (!roles.has(role) || task !== null && (!Number.isSafeInteger(task) || task <= 0)) return
    const started = stamp(run?.started ?? waitAt)
    const id = createHash("sha256").update(JSON.stringify([project, quest, task, role, run?.thread, started])).digest("hex")
    const model = run?.model && (MODEL_SPEC_RE.test(run.model) || /^[\w.-]{1,120}$/.test(run.model))
      && !looksSecret(run.model) ? run.model : null
    const state = !run ? "waiting" : run.state === "done" ? "completed" : run.state
    if (!states.has(state)) return
    const reason = state === "lost" ? "Server unavailable" : state === "failed" ? causes.get(cause ?? "") ?? null : null
    // Quota is account-wide. Transcript size and message counts are not run usage.
    rows.push({ id, project, quest, task, role, state, model, provider: splitModel(model).provider || null,
      server: run && safeId(run.server) ? run.server : null, started, ended: stamp(run?.ended), reason, usage: [] })
  }
  for (const p of projects) {
    const godTurns = bounded(p.godTurns ?? [], MAX_TURNS)
    for (const turn of turnsOfProject({ ...p, godTurns, memberGod: undefined })) {
      if (!turn.room && turn.thread) add(p.id, null, null, "god", turn)
    }
  }
  const quests = bounded(bounded(all("quest"), 10000).filter(q => allowed.has(q.project) && safeId(q.id))
    .sort((a, b) => (a.ended ?? Infinity) - (b.ended ?? Infinity) || a.at - b.at), 2000)
  for (const quest of quests.reverse()) {
    if (rows.length >= 12000) { partial = true; break }
    const q = { ...quest, agents: bounded(quest.agents ?? [], MAX_AGENTS), events: bounded(quest.events ?? [], 400) }
    const group = bounded(tasks.get(q.id) ?? [], 200).map(t => activityTask(quest, t))
    const running = new Set<number>()
    const activeRoles = new Set<string>()
    for (const a of attempts(q, group)) {
      const event = a.state === "failed" || a.state === "done" ? failure(q, a) : undefined
      const state = a.state === "done" && event ? event.cause === "server" ? "lost" : "failed" : a.state
      if (state === "running") {
        activeRoles.add(a.role)
        if (a.n !== undefined) running.add(a.n)
      }
      add(q.project, q.id, a.n ?? null, a.role, { ...a, state }, event?.cause)
    }
    if (q.state === "delivered" || q.state === "stopped") continue
    let waiting = false
    for (const t of group) {
      if (t.state !== "waiting" || running.has(t.n)) continue
      add(q.project, q.id, t.n, t.role ?? "builder")
      waiting = true
    }
    if (q.wait && !waiting && (q.state === "planning" || q.state === "judging")) {
      const role = q.state === "planning" ? "leader" : "judge"
      if (!activeRoles.has(role) && !activeRoles.has("short")) add(q.project, q.id, null, role, undefined, undefined, q.wait.at)
    }
  }
  const active = (r: OverviewRow) => Number(r.state === "running" || r.state === "waiting")
  rows.sort((a, b) => active(a) - active(b) || (a.ended ?? a.started ?? 0) - (b.ended ?? b.started ?? 0) || a.id.localeCompare(b.id))
  return { at, rows: bounded(rows, 2000).reverse(), servers, ...(partial && { partial }) }
}
