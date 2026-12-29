/** Store listener tracking agent/God turn lifecycles, startup reconciliation, and background loop. */
import { all, get, listen } from "../store.ts"
import type { AgentRole, Change, Project, Quest, Run, Task } from "../types.ts"
import { agentsTick, clearCaptureQueue, drainQueue, enqueueGodCapture, enqueueQuestCapture } from "./capture.ts"
import {
  agentHints,
  consumeHint,
  godHints,
  inferEndedState,
  prevProjects,
  prevQuests,
  prevTasks,
  saveProjectTurns,
  saveQuestAgents,
  savingSelf,
  second,
  snapProject,
  snapQuest,
  snapTask,
} from "./records.ts"
import { reviewOf, seraphRuns } from "../seraphim.ts"
import { clearLiveCache } from "./route.ts"
import { agentsTiming, type KeptAgent, type KeptTurn } from "./types.ts"

// Agent history is deliberately absent from the socket. Let cleanup re-read it
// after all listeners have processed the task or quest that caused the change.
const historyListeners = new Set<(quest: string) => void>()
export function onAgentHistory(listener: (quest: string) => void) {
  historyListeners.add(listener)
  return () => { historyListeners.delete(listener) }
}
function saveHistory(q: Quest, agents: KeptAgent[]) {
  saveQuestAgents(q, agents)
  if (historyListeners.size) queueMicrotask(() => {
    for (const listener of historyListeners) listener(q.id)
  })
}

/** Upserts a run into `agents` (one thread = one agent) and returns whether capture should be scheduled. */
function applyRun(
  q: Quest,
  agents: KeptAgent[],
  run: Run,
  role: AgentRole,
  extra: { n?: number; round?: number } = {},
): { changed: boolean; endedNow?: KeptAgent } {
  const idx = agents.findIndex(a => a.thread === run.thread)
  const p = get("project", q.project)
  const isOver = Boolean(run.ended || p?.archived || q.state === "stopped")

  if (idx < 0) {
    const hint = isOver ? consumeHint(agentHints, `${q.id}\0${run.thread}`) : undefined
    const inferred = isOver && !hint ? inferEndedState(q, role, extra.n, run.started) : undefined
    const rec: KeptAgent = {
      thread: run.thread,
      role,
      ...(extra.n !== undefined && { n: extra.n }),
      ...(extra.round !== undefined && { round: extra.round }),
      server: run.server,
      model: run.model,
      ...(run.branch && { branch: run.branch }),
      started: run.started,
      ...(isOver && { ended: run.ended ?? Date.now() }),
      state: isOver ? (hint?.state ?? inferred!.state) : "running",
      ...((hint?.why ?? inferred?.why) && { why: hint?.why ?? inferred?.why }),
    }
    agents.push(rec)
    return { changed: true, endedNow: isOver ? rec : undefined }
  }

  const cur = agents[idx]!
  if (!isOver) {
    // Same thread resumed (e.g., sendBack or agent.say) or metadata updated while running.
    const next: KeptAgent = {
      ...cur,
      server: run.server,
      model: run.model,
      ...(run.branch && { branch: run.branch }),
      state: "running",
      ended: undefined,
      why: undefined,
      missing: undefined,
    }
    if (cur.state !== "running" || cur.ended !== undefined || cur.server !== next.server || cur.model !== next.model || cur.branch !== next.branch) {
      agents[idx] = next
      return { changed: true }
    }
    return { changed: false }
  }

  // Run has ended. Only transition if it was previously running (never clobber an already-ended run like short.by).
  if (cur.state === "running") {
    const hint = consumeHint(agentHints, `${q.id}\0${run.thread}`)
    const inferred = !hint ? inferEndedState(q, cur.role, cur.n, cur.started) : undefined
    const next: KeptAgent = {
      ...cur,
      ended: run.ended ?? Date.now(),
      state: hint?.state ?? inferred!.state,
      ...(hint?.why ?? inferred?.why ? { why: hint?.why ?? inferred?.why } : { why: undefined }),
    }
    agents[idx] = next
    return { changed: true, endedNow: next }
  }
  return { changed: false }
}

/** Marks a previously-running thread as ended when its field was cleared or replaced by another thread. */
function markReplacedRun(q: Quest, agents: KeptAgent[], prevRun: Run | undefined): { changed: boolean; endedNow?: KeptAgent } {
  if (!prevRun?.thread) return { changed: false }
  const idx = agents.findIndex(a => a.thread === prevRun.thread)
  if (idx < 0) return { changed: false }
  const cur = agents[idx]!
  if (cur.state !== "running") return { changed: false }
  const hint = consumeHint(agentHints, `${q.id}\0${prevRun.thread}`)
  const inferred = !hint ? inferEndedState(q, cur.role, cur.n, cur.started) : undefined
  const next: KeptAgent = {
    ...cur,
    ended: Date.now(),
    state: hint?.state ?? inferred!.state,
    ...(hint?.why ?? inferred?.why ? { why: hint?.why ?? inferred?.why } : { why: undefined }),
  }
  agents[idx] = next
  return { changed: true, endedNow: next }
}

function onQuestChange(q: Quest) {
  if (savingSelf.has(`quest:${q.id}`)) return
  const prev = prevQuests.get(q.id)
  prevQuests.set(q.id, snapQuest(q))

  const hasRuns = Boolean(q.leader || q.judge || q.agents?.length || prev?.leader || prev?.judge || seraphRuns(q).length)
  if (!hasRuns) return

  const agents = [...((q.agents ?? []) as KeptAgent[])]
  let changed = false
  const toCapture: KeptAgent[] = []

  const note = (res: { changed: boolean; endedNow?: KeptAgent }) => {
    if (res.changed) changed = true
    if (res.endedNow) toCapture.push(res.endedNow)
  }

  // Leader replaced/cleared
  if (prev?.leader && prev.leader.thread !== q.leader?.thread) {
    note(markReplacedRun(q, agents, prev.leader))
  }
  if (q.leader) {
    note(applyRun(q, agents, q.leader, "leader"))
  }

  // Judge / short check replaced/cleared
  if (prev?.judge && prev.judge.thread !== q.judge?.thread) {
    note(markReplacedRun(q, agents, prev.judge))
  }
  if (q.judge) {
    const isShort = Boolean(q.short && q.judge.thread !== q.short.by?.thread)
    note(applyRun(q, agents, q.judge, isShort ? "short" : "judge", { round: q.round }))
  }
  const review = reviewOf(q)
  if (review) for (const r of seraphRuns(q)) note(applyRun(q, agents, r, "judge", { round: review.round }))

  // If quest was stopped or delivered, close any still-running agents on it.
  if (q.state === "stopped" || q.state === "delivered") {
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i]!
      if (a.state !== "running") continue
      const hint = consumeHint(agentHints, `${q.id}\0${a.thread}`)
      const next: KeptAgent = {
        ...a,
        ended: Date.now(),
        state: hint?.state ?? (q.state === "stopped" ? "stopped" : "done"),
        ...(hint?.why ? { why: hint.why } : q.state === "stopped" ? { why: "Stopped by the owner." } : {}),
      }
      agents[i] = next
      changed = true
      toCapture.push(next)
    }
  }

  if (changed) saveHistory(q, agents)
  for (const a of toCapture) enqueueQuestCapture(q.id, a.thread)
}

function onTaskChange(t: Task) {
  const prev = prevTasks.get(t.id)
  prevTasks.set(t.id, snapTask(t))
  const q = get("quest", t.quest)
  if (!q) return

  const hasRuns = Boolean(t.run || t.check || prev?.run || prev?.check)
  if (!hasRuns) return

  const agents = [...((q.agents ?? []) as KeptAgent[])]
  let changed = false
  const toCapture: KeptAgent[] = []
  const note = (res: { changed: boolean; endedNow?: KeptAgent }) => {
    if (res.changed) changed = true
    if (res.endedNow) toCapture.push(res.endedNow)
  }

  if (prev?.run && prev.run.thread !== t.run?.thread) {
    note(markReplacedRun(q, agents, prev.run))
  }
  if (t.run) {
    note(applyRun(q, agents, t.run, t.role ?? "builder", { n: t.n }))
  }

  if (prev?.check && prev.check.thread !== t.check?.thread) {
    note(markReplacedRun(q, agents, prev.check))
  }
  if (t.check) {
    note(applyRun(q, agents, t.check, "check", { n: t.n }))
  }

  if (changed) saveHistory(q, agents)
  for (const a of toCapture) enqueueQuestCapture(q.id, a.thread)
}

function onProjectChange(p: Project) {
  if (savingSelf.has(`project:${p.id}`)) return
  const prev = prevProjects.get(p.id)
  prevProjects.set(p.id, snapProject(p))

  const turns = [...((p.godTurns ?? []) as KeptTurn[])]
  let changed = false
  const toCapture: number[] = []

  const syncGodRun = (curRun: Run | undefined, prevRun: Run | undefined, room?: string) => {
    // Previous running turn cleared or replaced by a new turn
    if (prevRun && (!curRun || curRun.started !== prevRun.started || curRun.thread !== prevRun.thread)) {
      const idx = turns.findIndex(t => t.started === prevRun.started && t.thread === prevRun.thread)
      if (idx >= 0 && turns[idx]!.state === "running") {
        const hint = consumeHint(godHints, `${p.id}\0${prevRun.started}`)
        turns[idx] = {
          ...turns[idx]!,
          ended: Date.now(),
          state: hint?.state ?? (p.archived ? "stopped" : "failed"),
          ...(hint?.why ? { why: hint.why } : p.archived ? { why: "The workspace was archived." } : {}),
        }
        changed = true
        toCapture.push(turns[idx]!.started)
      }
    }
    if (!curRun?.thread) return
    const isOver = Boolean(curRun.ended || p.archived)
    const idx = turns.findIndex(t => t.started === curRun.started && t.thread === curRun.thread)
    if (idx < 0) {
      // Only record a new turn if it is running or just transitioned in this process (avoid re-recording old pre-existing ended runs).
      const isNew = !isOver || (prevRun && (prevRun.started !== curRun.started || prevRun.thread !== curRun.thread || !prevRun.ended))
      if (!isNew) return
      const hint = isOver ? consumeHint(godHints, `${p.id}\0${curRun.started}`) : undefined
      const rec: KeptTurn = {
        started: curRun.started,
        ...(isOver && { ended: curRun.ended ?? Date.now() }),
        thread: curRun.thread,
        server: curRun.server,
        model: curRun.model,
        ...(room && { room }),
        state: isOver ? (hint?.state ?? (p.archived ? "stopped" : "done")) : "running",
        ...(hint?.why && { why: hint.why }),
      }
      turns.push(rec)
      changed = true
      if (isOver) toCapture.push(rec.started)
      return
    }
    const cur = turns[idx]!
    if (isOver && cur.state === "running") {
      const hint = consumeHint(godHints, `${p.id}\0${curRun.started}`)
      turns[idx] = {
        ...cur,
        ended: curRun.ended ?? Date.now(),
        state: hint?.state ?? (p.archived ? "stopped" : "done"),
        ...(hint?.why ? { why: hint.why } : p.archived ? { why: "The workspace was archived." } : {}),
      }
      changed = true
      toCapture.push(cur.started)
    }
  }

  syncGodRun(p.god, prev?.god, undefined)
  const roomIds = new Set([...Object.keys(second(p)), ...Object.keys(prev?.halls ?? {})])
  for (const room of roomIds) {
    syncGodRun(second(p)[room], prev?.halls?.[room], room)
  }

  if (changed) saveProjectTurns(p, turns)
  for (const started of toCapture) enqueueGodCapture(p.id, started)

  // If project was archived, close any running agents on its quests.
  if (p.archived && !prev?.archived) {
    for (const q of all("quest")) {
      if (q.project !== p.id || !q.agents?.length) continue
      const agents = [...(q.agents as KeptAgent[])]
      let qChanged = false
      const ended: string[] = []
      for (let i = 0; i < agents.length; i++) {
        if (agents[i]!.state !== "running") continue
        agents[i] = { ...agents[i]!, ended: Date.now(), state: "stopped", why: "The workspace was archived." }
        qChanged = true
        ended.push(agents[i]!.thread)
      }
      if (qChanged) saveHistory(q, agents)
      for (const th of ended) enqueueQuestCapture(q.id, th)
    }
  }
}

function onChange(c: Change) {
  if ("gone" in c) {
    if (c.kind === "quest") prevQuests.delete(c.gone)
    else if (c.kind === "task") prevTasks.delete(c.gone)
    else if (c.kind === "project") {
      prevProjects.delete(c.gone)
    }
    return
  }
  if (c.kind === "quest") onQuestChange(c.doc)
  else if (c.kind === "task") onTaskChange(c.doc)
  else if (c.kind === "project") onProjectChange(c.doc)
}

/** Reconciles existing store state on startup (including crash/restart recovery). */
function reconcileOnStart() {
  prevQuests.clear()
  prevTasks.clear()
  prevProjects.clear()

  for (const p of all("project")) prevProjects.set(p.id, snapProject(p))
  for (const q of all("quest")) prevQuests.set(q.id, snapQuest(q))
  for (const t of all("task")) prevTasks.set(t.id, snapTask(t))

  // Reconcile quests that already have `agents` OR have active runs right now.
  for (const q of all("quest")) {
    const p = get("project", q.project)
    const tasks = all("task").filter(t => t.quest === q.id)
    const activeThreads = new Set<string>()
    const addActive = (r?: Run) => { if (r && !r.ended && !p?.archived && q.state !== "stopped" && q.state !== "delivered") activeThreads.add(r.thread) }
    addActive(q.leader)
    addActive(q.judge)
    for (const r of seraphRuns(q)) addActive(r)
    for (const t of tasks) { addActive(t.run); addActive(t.check) }

    if (!q.agents?.length && !activeThreads.size) continue

    const agents = [...((q.agents ?? []) as KeptAgent[])]
    let changed = false

    // Ensure every active run has a record.
    if (q.leader && activeThreads.has(q.leader.thread)) {
      if (applyRun(q, agents, q.leader, "leader").changed) changed = true
    }
    if (q.judge && activeThreads.has(q.judge.thread)) {
      const isShort = Boolean(q.short && q.judge.thread !== q.short.by?.thread)
      if (applyRun(q, agents, q.judge, isShort ? "short" : "judge", { round: q.round }).changed) changed = true
    }
    for (const r of seraphRuns(q)) if (activeThreads.has(r.thread) && applyRun(q, agents, r, "judge", { round: reviewOf(q)!.round }).changed) changed = true
    for (const t of tasks) {
      if (t.run && activeThreads.has(t.run.thread) && applyRun(q, agents, t.run, t.role ?? "builder", { n: t.n }).changed) changed = true
      if (t.check && activeThreads.has(t.check.thread) && applyRun(q, agents, t.check, "check", { n: t.n }).changed) changed = true
    }

    // Close agents marked running that are no longer active, and queue ended agents missing final transcripts.
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i]!
      if (a.state === "running" && !activeThreads.has(a.thread)) {
        const inferred = inferEndedState(q, a.role, a.n, a.started)
        agents[i] = { ...a, ended: Date.now(), state: inferred.state, ...(inferred.why && { why: inferred.why }) }
        changed = true
      }
      const cur = agents[i]!
      if (cur.state !== "running" && !cur.missing && (!cur.transcript || (cur.ended !== undefined && (cur.capturedAt ?? 0) < cur.ended))) {
        enqueueQuestCapture(q.id, cur.thread, true)
      }
    }

    if (changed) saveHistory(q, agents)
  }

  // Reconcile projects with `turns` or active God runs.
  for (const p of all("project")) {
    const active = new Map<string, { run: Run; room?: string }>()
    if (!p.archived) {
      if (p.god && !p.god.ended) active.set(`${p.god.started}\0${p.god.thread}`, { run: p.god })
      for (const [room, run] of Object.entries(second(p))) {
        if (!run.ended) active.set(`${run.started}\0${run.thread}`, { run, room })
      }
    }
    if (!p.godTurns?.length && !active.size) continue

    const turns = [...((p.godTurns ?? []) as KeptTurn[])]
    let changed = false
    for (const { run, room } of active.values()) {
      if (!turns.some(t => t.started === run.started && t.thread === run.thread)) {
        turns.push({ started: run.started, thread: run.thread, server: run.server, model: run.model, ...(room && { room }), state: "running" })
        changed = true
      }
    }
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!
      if (t.state === "running" && !active.has(`${t.started}\0${t.thread}`)) {
        turns[i] = { ...t, ended: Date.now(), state: p.archived ? "stopped" : "done", ...(p.archived && { why: "The workspace was archived." }) }
        changed = true
      }
      const cur = turns[i]!
      if (cur.state !== "running" && !cur.missing && (!cur.transcript || (cur.ended !== undefined && (cur.capturedAt ?? 0) < cur.ended))) {
        enqueueGodCapture(p.id, cur.started, true)
      }
    }
    if (changed) saveProjectTurns(p, turns)
  }
}

let unlisten: (() => void) | undefined
let runningLoop = false

export function startAgents() {
  reconcileOnStart()
  unlisten ??= listen(onChange)
  void drainQueue()
}

export function stopAgents() {
  runningLoop = false
  if (unlisten) { unlisten(); unlisten = undefined }
  clearCaptureQueue()
  clearLiveCache()
}

export async function agentsLoop(): Promise<void> {
  runningLoop = true
  while (runningLoop) {
    agentsTick()
    await Bun.sleep(agentsTiming.tickMs)
  }
}
