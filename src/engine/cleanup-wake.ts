import { onAgentHistory } from "../agents/sync.ts"
import { recoverRepairs, recoverTerminalThreads } from "../cleanup.ts"
import { onEnd, word } from "../hear.ts"
import { settleFinishedQuestThreads } from "../quest-thread.ts"
import { seraphRuns } from "../seraphim.ts"
import { all, automationPaused, get, listen, manualOnly, save } from "../store.ts"
import { questSnapshot } from "../quest-thread-snapshot.ts"
import type { StoreThreads } from "../threads.ts"
import type { Change, Quest, Server } from "../types.ts"
import type { Kept, KeptTask } from "./kept.ts"
import { settlementRecovery } from "./settlement-recovery.ts"

const terminal = (q: Quest) => q.state === "delivered" || q.state === "stopped"
const available = (s?: Server) => !!s?.on && !s.rented && !s.agent?.revoked && s.load?.online !== false
const open = (q: Quest) => ["asking", "working", "judging", "push?", "pushing", "going"].includes(q.state)
const delays = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000]
const reconcileDelay = 5 * 60_000

/** Installed only after the store has loaded. Index the existing backlog once, then
 * follow changes to its owners, reservations and workers, never the engine clock. */
export function watchCleanup(quests: readonly Kept[], end: (q: Kept) => void) {
  if (automationPaused || manualOnly) return () => {}
  let stopped = false, scheduled = false
  const waiting = new Set<string>(), active = new Set<string>()
  const advancing = new Set<string>()
  const deadlines = new Map<string, ReturnType<typeof setTimeout>>()
  const attempts = new Map<string, number>()
  const returning = new Map<string, Set<string>>()
  const tasks = new Map<string, KeptTask>()
  const completed = new Map<string, Set<string>>()
  const owners = new Map<string, Set<string>>()
  const branches = new Map<string, Set<string>>()
  const questThreads = new Map<string, Set<string>>()
  const questBranches = new Map<string, Set<string>>()
  const agents = new Map<string, Set<string>>()
  const projects = new Map(all("project").map(p => [p.id, p]))
  const routines = new Map(all("routine").map(r => [r.id, r]))
  const workers = new Map<string, Set<string>>()
  const prior = new Map<string, Kept>()
  const servers = new Map(all("server").map(s => [s.id, s]))
  let enabled = get("schedule", "threads")?.on === true
  let keepIds = new Set(get("schedule", "threads")?.keep ?? [])
  const receipts = settlementRecovery(thread => affected(thread))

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
    if (stopped) return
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
  const observedSettled = new Map<string, number>()
  const hostKeyOf = (server: string) => {
    const s = get("server", server) ?? servers.get(server)
    return s ? s.ssh ?? "@local" : server
  }
  const threadKeyOf = (server: string, thread: string) => hostKeyOf(server) + "\0" + thread
  const clearObservedThread = (thread: string) => {
    const suffix = "\0" + thread
    for (const k of observedSettled.keys()) if (k.endsWith(suffix)) observedSettled.delete(k)
  }
  // A successful receipt needs no more probes unless a newer completion ended
  // after that receipt (reused repair thread). A worker lock, a running
  // descendant or a delayed T3 completion may have no store event of its own.
  function retryNeeded(questId: string, snap: StoreThreads) {
    const keep = new Set(get("schedule", "threads")?.keep)
    const settledAt = new Map<string, number>()
    for (const r of routines.values()) if (r.kind === "threads" && r.state !== "undone") {
      const at = r.ended ?? r.at
      for (const item of r.threads ?? []) {
        const identity = threadKeyOf(item.server, item.thread)
        const prev = settledAt.get(identity)
        if (prev === undefined || at > prev) settledAt.set(identity, at)
      }
    }
    for (const [id, proof] of snap.completions) {
      const claim = snap.claims.get(id)
      if (claim?.quest === questId && claim.server && available(get("server", claim.server)) &&
          !keep.has(id) && !snap.blocked.has(id) && !snap.activeRunIds.has(id)) {
        const idKey = threadKeyOf(claim.server, id)
        if (Math.max(settledAt.get(idKey) ?? -1, observedSettled.get(idKey) ?? -1) < proof.ended) return true
      }
    }
    return false
  }
  // This inexpensive index lookup is only a wake hint. The guarded sweep
  // rebuilds ownership and all repair evidence before touching the worker.
  function recorded(q: Kept, server?: string, legacy = false) {
    const ids = new Set<string>()
    if ((!legacy && q.state !== "delivered" && !(q.state === "stopped" && q.cleaned)) ||
        (legacy && q.state !== "delivered") || !q.cleanup || (!q.cleaned && !q.closed)) return ids
    for (const item of q.cleanup.left) {
      if (item.kind !== "thread" || (server && item.server !== server)) continue
      if (legacy ? item.repairTries !== 3 || item.repairChecked || q.cleaned || !q.cleanup.next :
          (item.repairTries ?? 0) >= 3) continue
      const matches = [...owners.get(item.thread) ?? []].map(id => tasks.get(id))
        .filter(t => t?.quest === q.id && t.run?.thread === item.thread && t.run.server === item.server)
      if (matches.length > 1 && matches.some(t => t?.role === "repair")) ids.add(item.thread)
    }
    return ids
  }
  function leftoverThreads(q: Kept, server?: string) {
    const ids = new Set<string>()
    if (!terminal(q) || !q.cleaned || !q.cleanup) return ids
    const repairs = recorded(q, server)
    const keep = new Set(get("schedule", "threads")?.keep ?? [])
    for (const item of q.cleanup.left) {
      if (item.kind !== "thread" || (server && item.server !== server)) continue
      if ((item.repairTries ?? 0) >= 3 || repairs.has(item.thread) || keep.has(item.thread)) continue
      ids.add(item.thread)
    }
    return ids
  }
  function pending(q: Kept, server?: string) {
    return recorded(q, server).size || recorded(q, server, true).size || leftoverThreads(q, server).size
  }
  function pump() {
    scheduled = false
    if (stopped) return
    for (const id of waiting) {
      if (active.has(id) || advancing.has(id)) continue
      let q = get("quest", id) as Kept | undefined
      const project = q && get("project", q.project)
      if (!q || !project || project.archived || q.undo?.state === "taking" || q.undo?.state === "bringing") {
        waiting.delete(id)
        continue
      }
      if (terminal(q)) {
        const now = Date.now()
        let cleanup = q.cleanup
        // Bring forward only the recorded portion of an existing ordinary
        // deadline. Newly charged attempts are never legacy backlog.
        if (enabled && !q.cleaned && q.closed && cleanup?.next && cleanup.next > now && !cleanup.repairDue) {
          const legacy = recorded(q, undefined, true)
          const threads = cleanup.left.flatMap(item => item.kind === "thread" && legacy.has(item.thread) &&
            available(get("server", item.server)) && !get("schedule", "threads")?.keep?.includes(item.thread) ? [item.thread] : [])
          if (threads.length) {
            if (active.size + advancing.size >= 8) continue
            cleanup = { ...cleanup, repairDue: { at: now, threads, delays: 0 } }
            q = save("quest", { ...q, cleanup })
          }
        }
        const deadline = Math.min(cleanup?.next ?? 0, enabled ? cleanup?.repairDue?.at ?? Infinity : Infinity)
        const due = Math.max(q.closed ? deadline : 0, q.finishFails?.until ?? 0)
        const targets = enabled && (q.cleaned || due > Date.now()) ? recorded(q) : new Set<string>()
        const leftovers = enabled && q.cleaned ? leftoverThreads(q) : new Set<string>()
        const hosts = returning.get(id)
        for (const item of q.cleanup?.left ?? []) if (item.kind === "thread" &&
            ((hosts && !hosts.has(item.server)) || !available(get("server", item.server)))) {
          targets.delete(item.thread)
          leftovers.delete(item.thread)
        }
        const early = !q.cleaned && cleanup?.repairDue && due <= now && (cleanup.next ?? 0) > now
        if ((targets.size || leftovers.size || early) && active.size + advancing.size >= 8) continue
        returning.delete(id)
        waiting.delete(id)
        if (!q.cleaned) {
          if (due > Date.now()) later(id, due - Date.now())
          else {
            if (early) advancing.add(id)
            end(q)
          }
        }
        if (targets.size || leftovers.size) {
          active.add(id)
          const quest = q
          const cleaned = quest.cleaned
          const runRecovery = async () => {
            let retry: "deferred" | "held" | undefined
            if (targets.size) retry = await recoverRepairs(quest, targets)
            const freshQ = get("quest", id) as Kept | undefined
            if (leftovers.size && freshQ?.cleaned) {
              const extra = await recoverTerminalThreads(freshQ, leftovers)
              if (extra && (!retry || (extra === "deferred" && retry === "held"))) retry = extra
            }
            return retry
          }
          void runRecovery().catch(e => {
            console.error("Delivered repair cleanup", id, e)
            return "deferred" as const
          }).then(retry => {
            if (!retry || stopped || waiting.has(id)) return
            const n = retry === "deferred" ? attempts.get(id) ?? 0 : 0
            attempts.set(id, Math.min(n + 1, 5))
            const wait = Math.min(60_000, 2_000 * 2 ** n)
            later(id, cleaned ? wait : Math.max(0, Math.min(wait, due - Date.now())))
          }).finally(() => {
            active.delete(id)
            pump()
          })
        }
        continue
      }
      if (!enabled || !open(q) || (!completed.has(id) && !q.agents?.some(a => a.ended) && !q.leader?.ended) || q.resuming) {
        waiting.delete(id)
        continue
      }
      if (active.size + advancing.size >= 8) continue
      waiting.delete(id)
      active.add(id)
      const snapshot = questSnapshot(id)
      void settleFinishedQuestThreads(id, snapshot, (server, thread, ended) => {
        const idKey = threadKeyOf(server, thread)
        const prev = observedSettled.get(idKey)
        if (prev === undefined || ended > prev) observedSettled.set(idKey, ended)
      }).catch(e => {
        console.error("Quest thread cleanup", id, e)
      }).then(() => {
        if (stopped || waiting.has(id) || !enabled || !retryNeeded(id, snapshot())) return
        const n = attempts.get(id) ?? 0
        const delay = delays[n] ?? reconcileDelay
        if (n < delays.length) attempts.set(id, n + 1)
        later(id, delay)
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
  function hasOpenEligible(q?: Kept) {
    return !!q && open(q) && (completed.has(q.id) || !!q.agents?.some(a => a.ended) || !!q.leader?.ended)
  }
  function affected(thread?: string, branch?: string) {
    const wake = (questId: string) => {
      const q = prior.get(questId)
      if (q && (open(q) || pending(q))) changed(q.id)
    }
    if (thread) {
      clearObservedThread(thread)
      for (const id of owners.get(thread) ?? []) wake(tasks.get(id)!.quest)
      for (const qid of questThreads.get(thread) ?? []) wake(qid)
    }
    if (branch) {
      for (const id of branches.get(branch) ?? []) wake(tasks.get(id)!.quest)
      for (const qid of questBranches.get(branch) ?? []) wake(qid)
    }
  }
  const endedByWorker = new Map<string, Set<string>>()
  const cleanedByWorker = new Map<string, Set<string>>()
  function track(q: Kept, add: boolean) {
    if (open(q)) {
      for (const a of q.agents ?? []) {
        if (a.ended) link(agents, a.server, q.id, add)
        link(questThreads, a.thread, q.id, add)
        if (a.branch) link(questBranches, a.branch, q.id, add)
      }
      for (const r of [q.leader, q.judge, q.short?.by, ...seraphRuns(q)]) if (r) {
        if (r === q.leader && r.ended) link(agents, r.server, q.id, add)
        link(questThreads, r.thread, q.id, add)
        if (r.branch) link(questBranches, r.branch, q.id, add)
      }
    }
    if (!terminal(q)) return
    for (const l of q.cleanup?.left ?? []) {
      if (l.kind === "thread") link(questThreads, l.thread, q.id, add)
      if (!q.cleaned && l.kind === "server") link(endedByWorker, l.server, q.id, add)
      else if (q.cleaned && l.kind === "thread" && (l.repairTries ?? 0) < 3) link(cleanedByWorker, l.server, q.id, add)
    }
  }
  function returned(server: string) {
    for (const id of agents.get(server) ?? []) changed(id)
    for (const id of workers.get(server) ?? []) {
      const q = prior.get(tasks.get(id)!.quest)
      if (q && open(q)) changed(q.id)
      else if (q && pending(q, server)) changed(q.id, server)
    }
    for (const id of [...cleanedByWorker.get(server) ?? []]) {
      const q = get("quest", id) as Kept | undefined
      if (q && terminal(q) && q.cleaned && pending(q, server)) changed(id, server)
    }
    for (const id of [...endedByWorker.get(server) ?? []]) {
      const q = get("quest", id)
      if (!q?.cleanup?.next || pending(q, server) || q.cleanup.tries > 3 || q.cleaned || !terminal(q) ||
          !q.cleanup.left.some(l => l.kind === "server" && l.server === server) ||
          q.cleanup.left.some(item => item.kind === "thread" && item.server === server && item.repairTries === 3) ||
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
        t.proofTarget, t.shots?.length, t.providerRecovery, t.workerRepairs?.pickup, t.retainedRental, t.sleepCopy,
        t.collisionRetry?.original?.branch, t.failedRepair, t.agentProve?.length])
      if (evidence(old) === evidence(next)) return
      for (const t of [old, next]) if (t) {
        // A parked or otherwise retained task can release an agent that ended
        // earlier, with no further change to its private history.
        const q = prior.get(t.quest)
        if (completed.has(t.quest) || hasOpenEligible(q) || (q && pending(q))) changed(t.quest)
        affected(t.run?.thread, t.run?.branch)
        affected(t.check?.thread, t.check?.branch)
        affected(t.parked?.thread, t.parked?.branch ?? t.workerStart?.branch)
        affected(undefined, t.workerStart?.branch)
        affected(t.sleepCopy?.thread, t.sleepCopy?.branch)
        affected(undefined, t.collisionRetry?.original?.branch)
      }
    } else if (c.kind === "quest") {
      const old = prior.get(id), q = "doc" in c ? c.doc as Kept : undefined
      if (old) track(old, false)
      if (advancing.has(id) && (!q || q.cleaned || q.state !== "delivered" ||
          old?.cleanup?.repairDue !== q.cleanup?.repairDue || old?.undo?.state !== q.undo?.state ||
          old?.project !== q.project || old?.ended !== q.ended || old?.n !== q.n ||
          old?.finishFails !== q.finishFails)) {
        advancing.delete(id)
        enqueue(id)
      }
      if (!q) {
        prior.delete(id)
        cancel(id)
        attempts.delete(id)
      } else {
        prior.set(id, q)
        track(q, true)
      }
      // Exclude progress, notice and report writes from the trigger.
      const evidence = (x?: Kept) => x && JSON.stringify([x.state, x.project, x.n, x.round, x.ended, x.commit, x.passed, x.undo?.state,
        x.resuming, x.workerStart, x.voiceHold, x.voiceLaunch, x.backWanted, x.broke,
        x.questions?.map(a => [a.thread, a.state, a.sent, a.correction?.sent, a.why]),
        x.agents?.map(a => [a.thread, a.server, a.branch, a.state, a.ended]), x.threads, x.lostTasks,
        x.leader?.thread, x.leader?.ended, x.leader?.turn, x.leader?.toolAsking, x.leader?.asked?.state,
        x.judge?.thread, x.judge?.ended, x.judge?.toolAsking, x.judge?.asked?.state, x.short?.by?.thread, x.short?.by?.ended,
        x.cleaned, x.cleanup?.next, x.cleanup?.repairDue, x.finishFails?.until])
      if (evidence(old) === evidence(q)) {
        if (q && !active.has(id) && old?.cleanup?.left !== q.cleanup?.left) {
          const before = old && recorded(old)
          if ([...recorded(q)].some(thread => !before?.has(thread))) changed(id)
        }
        return
      }
      if (q && (terminal(q) || completed.has(id) || q.agents?.some(a => a.ended) || q.leader?.ended)) changed(id)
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
      if (!now || now.archived || old?.url !== now.url || old?.branch !== now.branch) for (const quest of advancing) {
        if (prior.get(quest)?.project === id) { advancing.delete(quest); enqueue(quest) }
      }
      if (old?.archived && now && !now.archived) {
        for (const q of prior.values()) if (q.project === id && (open(q) || pending(q) || (terminal(q) && !q.cleaned))) changed(q.id)
      }
      for (const x of [old, now]) if (x) {
        for (const r of [x.god, x.memberGod, ...x.leaving ?? [], ...x.godTurns ?? []]) if (r) affected(r.thread, "branch" in r ? r.branch : undefined)
      }
    } else if (c.kind === "routine") {
      const old = routines.get(id)
      if ("doc" in c) routines.set(id, c.doc)
      else routines.delete(id)
      // A pending receipt needs only a single-thread confirmation. Do not
      // wake the quest on our own intent or successful confirmation.
      const now = routines.get(id)
      const before = old?.lifecyclePending?.length ?? 0
      const after = now?.lifecyclePending?.length ?? 0
      if (after > before || (!after && before)) receipts.changed(after > before)
      if (old?.pendingThread && old.pendingThread.thread !== now?.pendingThread?.thread) affected(old.pendingThread.thread)
      if (old?.run && (!now?.run || old.run.thread !== now.run.thread || old.run.branch !== now.run.branch || old.run.ended !== now.run.ended))
        affected(old.run.thread, old.run.branch)
      if (old?.state === "running" && now?.state !== "running") {
        if (old.run) affected(old.run.thread, old.run.branch)
        if ((old.kind === "tidy" || old.kind === "improve") && old.project) {
          for (const q of prior.values()) if (q.project === old.project && (hasOpenEligible(q) || pending(q))) changed(q.id)
        }
      }
      if (old?.threads?.some(x => x.own)) {
        const nowOwn = new Set(now?.threads?.filter(x => x.own).map(x => x.thread) ?? [])
        for (const item of old.threads) if (item.own && !nowOwn.has(item.thread)) affected(item.thread)
      }
    } else if (c.kind === "server") {
      const was = servers.get(id)
      if ("doc" in c) {
        servers.set(id, c.doc)
        if (available(c.doc) && (!available(was) || (was?.agent?.connected === false && c.doc.agent?.connected) ||
            (was && !was.load && c.doc.load?.online))) {
          const prefix = (c.doc.ssh ?? "@local") + "\0"
          for (const k of observedSettled.keys()) if (k.startsWith(prefix)) observedSettled.delete(k)
          receipts.resume(id)
          returned(id)
          for (const alias of servers.values()) if (alias.id !== id && alias.ssh === c.doc.ssh) returned(alias.id)
        }
      } else servers.delete(id)
    } else if (c.kind === "schedule" && id === "threads") {
      const was = enabled
      enabled = "doc" in c && c.doc.on
      if (was !== enabled) {
        observedSettled.clear()
        receipts.resume()
      }
      const prevKeep = keepIds
      keepIds = new Set("doc" in c ? c.doc.keep ?? [] : [])
      for (const tid of prevKeep) if (!keepIds.has(tid)) affected(tid)
      if (!enabled) {
        for (const quest of advancing) enqueue(quest)
        advancing.clear()
      }
      if (!was && enabled) {
        for (const q of prior.values()) {
          if (terminal(q) && !q.cleaned && q.cleanup?.left.some(l => l.kind === "thread" && l.why === "thread cleanup is paused or disabled")) {
            if ((q.cleanup.next ?? 0) > Date.now()) save("quest", { ...q, cleanup: { ...q.cleanup, next: Date.now() } })
            changed(q.id)
            continue
          }
          if (q.cleanup?.repairDue || pending(q) || hasOpenEligible(q)) changed(q.id)
        }
      }
    }
  }

  for (const t of all("task")) task(t, true)
  for (const q of quests) {
    prior.set(q.id, q)
    track(q, true)
    if (pending(q) || (terminal(q) && !q.cleaned) || (open(q) && (completed.has(q.id) || q.agents?.some(a => a.ended) || q.leader?.ended))) enqueue(q.id)
  }
  const off = listen(update)
  receipts.changed(false)
  const offHistory = onAgentHistory(id => {
    const q = get("quest", id)
    if (q && open(q) && q.agents !== prior.get(id)?.agents) update({ kind: "quest", doc: q })
  })
  const offEnd = onEnd(r => {
    if (!enabled) return
    const state = word(r)?.state
    if (state !== "done" && state !== "ended") return
    // Hearing an end only prompts a fresh, guarded inspection. Match the
    // worker as well as the thread, and leave unrelated retry timers alone.
    const matches = (run?: { server: string; thread: string }) => run?.server === r.server && run.thread === r.thread
    for (const id of owners.get(r.thread) ?? []) {
      const t = tasks.get(id)
      if (!t || (!matches(t.run) && !matches(t.check))) continue
      const q = prior.get(t.quest)
      if (q && open(q)) changed(q.id)
    }
    for (const id of questThreads.get(r.thread) ?? []) {
      const q = prior.get(id)
      if (q && open(q) && (q.agents?.some(a => a.ended && matches(a)) || (q.leader?.ended && matches(q.leader)))) changed(id)
      else if (q?.cleaned && q.cleanup?.left.some(item => item.kind === "thread" && matches(item) && (item.repairTries ?? 0) < 3))
        changed(id, r.server)
    }
  })
  return () => {
    stopped = true
    receipts.stop()
    off()
    offHistory()
    offEnd()
    for (const id of deadlines.keys()) cancel(id)
    waiting.clear()
  }
}
