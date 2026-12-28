import { recoverRepairs } from "../cleanup.ts"
import { settleFinishedQuestThreads } from "../quest-thread.ts"
import { all, automationPaused, get, listen, manualOnly, save } from "../store.ts"
import { questSnapshot } from "../quest-thread-snapshot.ts"
import type { StoreThreads } from "../threads.ts"
import type { Change, Quest, Server } from "../types.ts"
import type { Kept, KeptTask } from "./kept.ts"

const terminal = (q: Quest) => q.state === "delivered" || q.state === "stopped"
const available = (s?: Server) => !!s?.on && s.load?.online !== false
const open = (q: Quest) => ["working", "judging", "push?", "pushing", "going"].includes(q.state)
const delays = [2_000, 5_000, 15_000]

/** Installed only after the store has loaded. Index the existing backlog once, then
 * follow changes to its owners, reservations and workers, never the engine clock. */
export function watchCleanup(quests: readonly Kept[], end: (q: Kept) => void) {
  if (automationPaused || manualOnly) return () => {}
  let stopped = false, scheduled = false
  const waiting = new Set<string>(), active = new Set<string>()
  const deadlines = new Map<string, ReturnType<typeof setTimeout>>()
  const attempts = new Map<string, number>()
  const returning = new Map<string, Set<string>>()
  const tasks = new Map<string, KeptTask>()
  const completed = new Map<string, Set<string>>()
  const owners = new Map<string, Set<string>>()
  const branches = new Map<string, Set<string>>()
  const agents = new Map<string, Set<string>>()
  const projects = new Map(all("project").map(p => [p.id, p]))
  const routines = new Map(all("routine").map(r => [r.id, r]))
  const workers = new Map<string, Set<string>>()
  const prior = new Map<string, Kept>()
  const servers = new Map(all("server").map(s => [s.id, s]))
  let enabled = get("schedule", "threads")?.on === true

  function link(index: Map<string, Set<string>>, key: string, id: string, add: boolean) {
    const set = index.get(key) ?? new Set<string>()
    if (add) set.add(id)
    else set.delete(id)
    if (set.size) index.set(key, set)
    else index.delete(key)
  }
  function cancel(id: string) {
    clearTimeout(deadlines.get(id))
    deadlines.delete(id)
  }
  function later(id: string, ms: number) {
    cancel(id)
    const timer = setTimeout(() => {
      deadlines.delete(id)
      enqueue(id)
    }, ms)
    timer.unref()
    deadlines.set(id, timer)
  }
  function enqueue(id: string) {
    if (stopped || waiting.has(id)) return
    waiting.add(id)
    if (!scheduled) { scheduled = true; queueMicrotask(pump) }
  }
  function changed(id: string, server?: string) {
    if (server) {
      if (!waiting.has(id) || returning.has(id)) link(returning, id, server, true)
    } else returning.delete(id)
    attempts.delete(id)
    cancel(id)
    enqueue(id)
  }
  // A successful receipt needs no more probes. A worker lock, a running
  // descendant or a delayed T3 completion may have no store event of its own.
  function retryNeeded(questId: string, snap: StoreThreads) {
    const keep = new Set(get("schedule", "threads")?.keep)
    for (const r of all("routine")) if (r.kind === "threads" && r.state !== "undone")
      for (const item of r.threads ?? []) keep.add(item.thread)
    for (const id of snap.completions.keys()) {
      const claim = snap.claims.get(id)
      if (claim?.quest === questId && claim.server && available(get("server", claim.server)) &&
          !keep.has(id) && !snap.blocked.has(id) && !snap.activeRunIds.has(id)) return true
    }
    return false
  }
  // This inexpensive index lookup is only a wake hint. The guarded sweep
  // rebuilds ownership and all repair evidence before touching the worker.
  function recorded(q: Kept, server?: string) {
    const ids = new Set<string>()
    if (q.state !== "delivered" || !q.cleanup || (!q.cleaned && !q.closed)) return ids
    for (const item of q.cleanup.left) {
      if (item.kind !== "thread" || (item.repairTries ?? 0) >= 3 || (server && item.server !== server)) continue
      const matches = [...owners.get(item.thread) ?? []].map(id => tasks.get(id))
        .filter(t => t?.quest === q.id && t.run?.thread === item.thread && t.run.server === item.server)
      if (matches.length > 1 && matches.some(t => t?.role === "repair")) ids.add(item.thread)
    }
    return ids
  }
  function pump() {
    scheduled = false
    if (stopped) return
    for (const id of waiting) {
      if (active.has(id)) continue
      const q = get("quest", id) as Kept | undefined
      if (!q || get("project", q.project)?.archived || q.undo?.state === "taking" || q.undo?.state === "bringing") {
        waiting.delete(id)
        continue
      }
      if (terminal(q)) {
        const due = Math.max(q.closed ? q.cleanup?.next ?? 0 : 0, q.finishFails?.until ?? 0)
        const targets = enabled && (q.cleaned || due > Date.now()) ? recorded(q) : new Set<string>()
        const hosts = returning.get(id)
        for (const item of q.cleanup?.left ?? []) if (item.kind === "thread" &&
            ((hosts && !hosts.has(item.server)) || !available(get("server", item.server))))
          targets.delete(item.thread)
        if (targets.size && active.size >= 4) continue
        returning.delete(id)
        waiting.delete(id)
        if (!q.cleaned) {
          if (due > Date.now()) later(id, due - Date.now())
          else end(q)
        }
        if (targets.size) {
          active.add(id)
          void recoverRepairs(q, targets).then(retry => {
            if (retry && !stopped && !waiting.has(id)) later(id, q.cleaned ? 2_000 : Math.max(0, Math.min(2_000, due - Date.now())))
          }).catch(e => console.error("Delivered repair cleanup", id, e)).finally(() => {
            active.delete(id)
            pump()
          })
        }
        continue
      }
      if (!enabled || !open(q) || (!completed.has(id) && !q.agents?.some(a => a.ended)) || q.resuming) {
        waiting.delete(id)
        continue
      }
      if (active.size >= 4) continue
      waiting.delete(id)
      active.add(id)
      const snapshot = questSnapshot(id)
      void settleFinishedQuestThreads(id, snapshot).catch(e => {
        console.error("Quest thread cleanup", id, e)
      }).then(() => {
        if (stopped || waiting.has(id) || !enabled || !retryNeeded(id, snapshot())) return
        const n = attempts.get(id) ?? 0, delay = delays[n]
        if (delay !== undefined) {
          attempts.set(id, n + 1)
          later(id, delay)
        }
      }).finally(() => {
        active.delete(id)
        pump()
      })
    }
  }

  function task(t: KeptTask, add: boolean) {
    if (add) tasks.set(t.id, t)
    else tasks.delete(t.id)
    if (t.state !== "done" || !t.run?.thread) return
    link(completed, t.quest, t.id, add)
    for (const r of [t.run, t.check]) if (r) {
      link(owners, r.thread, t.id, add)
      if (r.branch) link(branches, r.branch, t.id, add)
      link(workers, r.server, t.id, add)
    }
  }
  function affected(thread?: string, branch?: string) {
    const wake = (id: string) => {
      const q = prior.get(tasks.get(id)!.quest)
      if (q && (open(q) || recorded(q).size)) changed(q.id)
    }
    if (thread) for (const id of owners.get(thread) ?? []) wake(id)
    if (branch) for (const id of branches.get(branch) ?? []) wake(id)
  }
  const endedByWorker = new Map<string, Set<string>>()
  function track(q: Kept, add: boolean) {
    if (open(q)) for (const a of q.agents ?? []) if (a.ended) link(agents, a.server, q.id, add)
    if (!terminal(q) || q.cleaned) return
    for (const l of q.cleanup?.left ?? []) if (l.kind !== "worktree" || !l.final)
      link(endedByWorker, l.server, q.id, add)
  }
  function returned(server: string) {
    for (const id of agents.get(server) ?? []) changed(id)
    for (const id of workers.get(server) ?? []) {
      const q = prior.get(tasks.get(id)!.quest)
      if (q && open(q)) changed(q.id)
      else if (q && recorded(q, server).size) changed(q.id, server)
    }
    for (const id of [...endedByWorker.get(server) ?? []]) {
      const q = get("quest", id)
      if (!q?.cleanup?.next || recorded(q, server).size || q.cleanup.tries > 3 || q.cleaned || !terminal(q) ||
          get("project", q.project)?.archived || q.undo?.state === "taking" || q.undo?.state === "bringing") continue
      if (q.cleanup.next > Date.now()) save("quest", { ...q, cleanup: { ...q.cleanup, next: Date.now() } })
      changed(id)
    }
  }
  function update(c: Change) {
    const id = "gone" in c ? c.gone : c.doc.id
    if (c.kind === "task") {
      const old = tasks.get(id), next = "doc" in c ? c.doc as KeptTask : undefined
      if (old) task(old, false)
      if (next) task(next, true)
      const evidence = (t?: KeptTask) => t && JSON.stringify([t.quest, t.n, t.state, t.role, t.run, t.check,
        t.commit, t.proved, t.summary, t.result, t.parked, t.workerStart, t.retryRun, t.retryProof, t.retryMerge,
        t.proofTarget, t.shots?.length, t.providerRecovery, t.workerRepairs?.pickup, t.retainedRental, t.sleepCopy, t.agentProve?.length])
      if (evidence(old) === evidence(next)) return
      for (const t of [old, next]) if (t) {
        if (completed.has(t.quest)) changed(t.quest)
        affected(t.run?.thread, t.run?.branch)
        affected(t.check?.thread, t.check?.branch)
        affected(t.parked?.thread, t.workerStart?.branch)
      }
    } else if (c.kind === "quest") {
      const old = prior.get(id), q = "doc" in c ? c.doc as Kept : undefined
      if (old) track(old, false)
      if (!q) {
        prior.delete(id)
        cancel(id)
        attempts.delete(id)
      } else {
        prior.set(id, q)
        track(q, true)
      }
      // Exclude progress, notice and report writes from the trigger.
      const evidence = (x?: Kept) => x && JSON.stringify([x.state, x.project, x.n, x.ended, x.undo?.state,
        x.resuming, x.workerStart, x.voiceHold, x.voiceLaunch, x.backWanted, x.broke,
        x.questions?.map(a => [a.thread, a.state, a.sent, a.correction?.sent, a.why]),
        x.agents?.map(a => [a.thread, a.server, a.branch, a.state, a.ended]), x.threads, x.lostTasks,
        x.leader?.thread, x.judge?.thread, x.short?.by?.thread, x.cleaned, x.cleanup?.next, x.finishFails?.until])
      if (evidence(old) === evidence(q)) {
        if (q && old?.cleanup?.left !== q.cleanup?.left) {
          const before = old && recorded(old)
          if ([...recorded(q)].some(thread => !before?.has(thread))) changed(id)
        }
        return
      }
      if (q && (terminal(q) || completed.has(id) || q.agents?.some(a => a.ended))) changed(id)
      for (const x of [old, q]) if (x) {
        for (const thread of x.threads ?? []) affected(thread)
        for (const r of [x.leader, x.judge, x.short?.by, ...x.agents ?? []]) affected(r?.thread, r?.branch)
        for (const a of x.questions ?? []) affected(a.thread)
      }
    } else if (c.kind === "project") {
      const old = projects.get(id)
      if ("doc" in c) projects.set(id, c.doc)
      else projects.delete(id)
      const now = projects.get(id)
      if (old?.archived && now && !now.archived) {
        for (const q of prior.values()) if (q.project === id && (open(q) || recorded(q).size || (terminal(q) && !q.cleaned))) changed(q.id)
      }
      for (const x of [old, now]) if (x) {
        for (const r of [x.god, x.memberGod, ...x.leaving ?? [], ...x.godTurns ?? []]) if (r) affected(r.thread, "branch" in r ? r.branch : undefined)
      }
    } else if (c.kind === "routine") {
      const old = routines.get(id)
      if ("doc" in c) routines.set(id, c.doc)
      else routines.delete(id)
      // Only a released foreign reservation matters. Our own lifecycle
      // intents and confirmations must never schedule another pass.
      const now = routines.get(id)
      if (old?.pendingThread && old.pendingThread.thread !== now?.pendingThread?.thread) affected(old.pendingThread.thread)
      if (old?.run && (old.run.thread !== now?.run?.thread || old.run.ended !== now?.run?.ended))
        affected(old.run.thread, old.run.branch)
    } else if (c.kind === "server") {
      const was = servers.get(id)
      if ("doc" in c) {
        servers.set(id, c.doc)
        if (available(c.doc) && (!available(was) || (was?.agent?.connected === false && c.doc.agent?.connected) ||
            (was && !was.load && c.doc.load?.online))) {
          returned(id)
          for (const alias of servers.values()) if (alias.id !== id && alias.ssh === c.doc.ssh) returned(alias.id)
        }
      } else servers.delete(id)
    } else if (c.kind === "schedule" && id === "threads") {
      const was = enabled
      enabled = "doc" in c && c.doc.on
      if (!was && enabled) {
        for (const q of prior.values()) if (recorded(q).size || (open(q) && (completed.has(q.id) || q.agents?.some(a => a.ended)))) changed(q.id)
      }
    }
  }

  for (const t of all("task")) task(t, true)
  for (const q of quests) {
    prior.set(q.id, q)
    track(q, true)
    if (recorded(q).size || (terminal(q) && !q.cleaned) || (open(q) && (completed.has(q.id) || q.agents?.some(a => a.ended)))) enqueue(q.id)
  }
  const off = listen(update)
  return () => {
    stopped = true
    off()
    for (const id of deadlines.keys()) cancel(id)
    waiting.clear()
  }
}
