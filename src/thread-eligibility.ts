import type { Kept, KeptTask } from "./quests.ts"
import type { Project, Routine, Run } from "./types.ts"

type Claim = { project: string; quest?: string; server?: string; branch?: string }
type Completion = { task: string; tag: string; branch: string; commit?: string; ended: number }

/** Only the final saves in part.ts and part-join.ts count. A pushed branch alone may still need a retry. */
function completed(q: Kept, t: KeptTask): Completion | undefined {
  const r = t.run
  if (q.state !== "working" || q.resuming || q.workerStart || t.state !== "done" || !r?.ended ||
      !r.server || !r.thread || !r.branch?.startsWith(`ichor/q${q.n}-${t.n}-`) ||
      t.workerStart || t.parked || t.retryRun || t.retryProof || t.retryMerge || t.proofTarget ||
      t.shots?.length || (t.check && !t.check.ended)) return
  const role = t.role ?? "builder"
  if (role === "scout") {
    if (t.commit || !t.summary?.trim()) return
  } else if (t.commit) {
    if (t.proved !== t.commit) return
  } else if (role !== "tester" || !(t.proved || t.summary?.trim() || t.result?.trim())) return
  return { task: t.id, tag: `[Q${q.n}][T${t.n}][${role.toUpperCase()}]`, branch: r.branch, commit: t.commit, ended: r.ended }
}

/** A title is a reservation or a consistency check, never evidence of ownership. */
export function eligibility(docs: {
  projects: readonly Project[]
  quests: readonly Kept[]
  tasks: readonly KeptTask[]
  routines: readonly Routine[]
}) {
  const claims = new Map<string, Claim>()
  const blocked = new Set<string>()
  const completions = new Map<string, Completion>()
  const taskIds = new Set<string>()
  const taskNumbers = new Map<string, KeptTask>()
  const claim = (id: string, project: string, quest?: string, run?: Pick<Run, "server" | "branch">) => {
    if (!id) return
    const old = claims.get(id)
    if (old && (old.project !== project || old.quest !== quest ||
        (old.server && run && old.server !== run.server) ||
        (old.branch && run?.branch && old.branch !== run.branch))) blocked.add(id)
    claims.set(id, { project, quest, server: run?.server ?? old?.server, branch: run?.branch ?? old?.branch })
  }
  for (const p of docs.projects) {
    for (const r of [p.god, p.memberGod, ...p.leaving ?? [], ...p.godTurns ?? []]) {
      if (!r) continue
      claim(r.thread, p.id, undefined, r)
      if (!r.ended || ("state" in r && r.state === "running")) blocked.add(r.thread)
    }
  }
  const quests = new Map(docs.quests.map(q => [q.id, q]))
  for (const q of docs.quests) {
    const protect = q.state === "paused" || q.state === "stuck" || q.resuming || q.workerStart
    const link = (id: string, run?: Pick<Run, "server" | "branch">) => {
      claim(id, q.project, q.id, run)
      if (protect) blocked.add(id)
    }
    for (const id of q.threads ?? []) link(id)
    for (const r of [q.leader, q.judge, q.short?.by]) if (r) link(r.thread, r)
    for (const a of q.agents ?? []) {
      link(a.thread, a)
      if (!a.ended || a.state === "running" || a.state === "lost") blocked.add(a.thread)
    }
    for (const question of q.questions ?? []) if (question.state === "open") blocked.add(question.thread)
    for (const l of q.cleanup?.left ?? []) if (l.kind === "thread") link(l.thread, l)
    for (const lost of q.lostTasks ?? []) {
      for (const r of [lost.run, lost.check]) if (r) blocked.add(r.thread)
    }
  }
  for (const t of docs.tasks) {
    const q = quests.get(t.quest)
    const key = JSON.stringify([t.quest, t.n])
    const other = taskNumbers.get(key)
    if (other) {
      for (const run of [other.run, other.check, t.run, t.check]) if (run) blocked.add(run.thread)
    }
    taskNumbers.set(key, t)
    if (t.parked) blocked.add(t.parked.thread)
    const agent = q?.agents?.find(a => a.thread === t.run?.thread)
    if (agent && (agent.n !== t.n || agent.role !== (t.role ?? "builder"))) blocked.add(agent.thread)
    for (const r of [t.run, t.check]) {
      if (!r) continue
      if (!q || taskIds.has(r.thread)) blocked.add(r.thread)
      taskIds.add(r.thread)
      if (!q) continue
      claim(r.thread, q.project, q.id, r)
      if (t.workerStart || t.parked || t.retryRun || t.retryMerge || t.retryProof || r.toolAsking ||
          r.asked?.state === "sending") blocked.add(r.thread)
      if (q.state === "delivered" || q.state === "stopped") continue
      const proof = r === t.run && completed(q, t)
      if (proof) completions.set(r.thread, proof)
      else blocked.add(r.thread)
    }
  }
  for (const r of docs.routines) {
    if (r.run) claim(r.run.thread, r.project, undefined, r.run)
    if (r.pendingThread) blocked.add(r.pendingThread.thread)
    for (const item of r.threads ?? []) if (item.own) blocked.add(item.thread)
  }
  return { claims, blocked, completions, taskIds }
}
