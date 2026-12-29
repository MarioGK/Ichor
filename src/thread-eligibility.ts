import type { Kept, KeptTask } from "./quests.ts"
import { completedRepairReuse } from "./thread-repair-reuse.ts"
import type { Project, Routine, Run } from "./types.ts"

type Claim = { project: string; quest?: string; server?: string; branch?: string; repo?: string }
type Completion = { passedReview?: true; finishedLeader?: true; reusedRepair?: true; task?: string; receipt?: string; tag: string; branch: string; repo?: string; commit?: string; ended: number }

export type Lifecycle = { questId: string }

function open(q: Kept) {
  return ["asking", "working", "judging", "push?", "pushing", "going"].includes(q.state) &&
    !q.ended && !q.resuming && !q.workerStart && !q.voiceHold && !q.voiceLaunch && !q.backWanted && !q.broke &&
    q.undo?.state !== "taking" && q.undo?.state !== "bringing"
}

/** Only the final saves in part.ts and part-join.ts count. A pushed branch alone may still need a retry. */
function completed(q: Kept, t: KeptTask, immediate: boolean): Completion | undefined {
  const r = t.run
  if ((!immediate && q.state !== "working") || q.state === "asking" || q.resuming || q.workerStart || t.state !== "done" || !r?.ended ||
      !r.server || !r.thread || !r.branch?.startsWith(`ichor/q${q.n}-${t.n}-`) ||
      t.workerStart || t.parked || t.retryRun || t.retryProof || t.retryMerge || t.proofTarget ||
      t.shots?.length || (t.check && !t.check.ended)) return
  if (immediate && (!open(q) || !t.id || !Number.isSafeInteger(t.n) || t.n < 1 ||
      !Number.isFinite(r.ended) || !(r.started <= r.ended) || !/^ichor\/q\d+-\d+-[a-z0-9]+$/.test(r.branch) || r.turn || t.providerRecovery ||
      t.workerRepairs?.pickup || t.retainedRental || t.sleepCopy || t.agentProve?.length ||
      t.check?.toolAsking || t.check?.asked?.state === "sending")) return
  const role = t.role ?? "builder"
  if (role === "scout") {
    if (t.commit || !t.summary?.trim()) return
  } else if (t.commit) {
    if (t.proved !== t.commit) return
  } else if ((role !== "tester" && role !== "repair") || !(t.proved || t.summary?.trim() || t.result?.trim())) return
  return {
    task: t.id, tag: `[Q${q.n}][T${t.n}][${role.toUpperCase()}]`, branch: r.branch, ...(r.repo || t.repo ? { repo: r.repo ?? t.repo } : {}), commit: t.commit, ended: r.ended,
    ...(immediate && { receipt: JSON.stringify([r.started, r.model, t.proved, t.commit ? undefined : t.summary,
      t.commit ? undefined : t.result, t.check]) }),
  }
}

/** A title is a reservation or a consistency check, never evidence of ownership. */
export function eligibility(docs: {
  projects: readonly Project[]
  quests: readonly Kept[]
  tasks: readonly KeptTask[]
  routines: readonly Routine[]
}, lifecycle?: Lifecycle) {
  const claims = new Map<string, Claim>()
  const blocked = new Set<string>()
  const completions = new Map<string, Completion>()
  const taskIds = new Set<string>()
  const taskNumbers = new Map<string, KeptTask>()
  const byQuest = new Map<string, KeptTask[]>()
  const repeated = new Set<string>(), seen = new Set<string>()
  for (const t of docs.tasks) {
    const tasks = byQuest.get(t.quest) ?? []
    tasks.push(t)
    byQuest.set(t.quest, tasks)
    if (!t.run) continue
    if (seen.has(t.run.thread)) repeated.add(t.run.thread)
    seen.add(t.run.thread)
  }
  const claim = (id: string, project: string, quest?: string, run?: Pick<Run, "server" | "branch" | "repo">, repo?: string) => {
    if (!id) return
    const nextRepo = run?.repo ?? repo
    const old = claims.get(id)
    if (old && (old.project !== project || old.quest !== quest ||
        (old.server && run && old.server !== run.server) ||
        (old.branch && run?.branch && old.branch !== run.branch) ||
        (old.repo && nextRepo && old.repo !== nextRepo))) blocked.add(id)
    claims.set(id, { project, quest, server: run?.server ?? old?.server, branch: run?.branch ?? old?.branch, ...(nextRepo || old?.repo ? { repo: nextRepo ?? old?.repo } : {}) })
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
    const terminal = q.state === "delivered" || q.state === "stopped"
    const immediate = lifecycle?.questId === q.id && open(q)
    const protect = q.state === "paused" || q.state === "stuck" || q.resuming || q.workerStart
    const qTasks = byQuest.get(q.id) ?? []
    const link = (id: string, run?: Pick<Run, "server" | "branch">) => {
      claim(id, q.project, q.id, run)
      if (protect) blocked.add(id)
    }
    for (const id of q.threads ?? []) link(id)
    for (const id of q.retainedCheckouts?.threads ?? []) blocked.add(id)
    for (const r of [q.leader, q.judge, q.short?.by]) if (r) link(r.thread, r)
    const seenAgents = immediate ? new Set<string>() : undefined
    for (const a of q.agents ?? []) {
      link(a.thread, a)
      if (!a.ended || !Number.isFinite(a.ended) || a.state === "running" || (a.state === "lost" && !terminal)) blocked.add(a.thread)
      if (!seenAgents) continue
      if (seenAgents.has(a.thread)) blocked.add(a.thread)
      seenAgents.add(a.thread)
      const superseded = !protect && q.state !== "asking" &&
        (a.role === "builder" || a.role === "repair" || a.role === "scout" || a.role === "tester") &&
        (a.state === "done" || a.state === "failed" || a.state === "stopped") &&
        Number.isSafeInteger(a.n) && a.n! >= 1 &&
        !!a.ended && Number.isFinite(a.ended) && a.started <= a.ended &&
        !!a.server && !!a.branch && /^ichor\/q\d+-\d+-[a-z0-9]+$/.test(a.branch) &&
        a.branch.startsWith(`ichor/q${q.n}-${a.n}-`) &&
        !!q.threads?.includes(a.thread) &&
        ![q.leader, q.judge, q.short?.by].some(r => r?.thread === a.thread) &&
        !(q.lostTasks ?? []).some(l => l.run?.thread === a.thread || l.check?.thread === a.thread ||
          l.run?.branch === a.branch || l.check?.branch === a.branch) &&
        !(q.agents ?? []).some(other => other !== a && (other.thread === a.thread || other.branch === a.branch)) &&
        !qTasks.some(t => t.run?.thread === a.thread || t.check?.thread === a.thread || t.parked?.thread === a.thread ||
          t.sleepCopy?.thread === a.thread || t.run?.branch === a.branch || t.check?.branch === a.branch ||
          t.parked?.branch === a.branch || t.workerStart?.branch === a.branch ||
          t.collisionRetry?.original?.branch === a.branch || t.sleepCopy?.branch === a.branch ||
          (t.n === a.n && !!(t.workerStart || t.parked || t.retryRun || t.retryMerge || t.retryProof ||
            t.proofTarget || t.providerRecovery || t.workerRepairs?.pickup || t.sleepCopy ||
            t.retainedRental || t.failedRepair)))
      if (superseded) {
        completions.set(a.thread, {
          tag: `[Q${q.n}][T${a.n}][${a.role.toUpperCase()}]`,
          branch: a.branch!,
          ended: a.ended!,
          receipt: JSON.stringify(["superseded", a.state, a.started, a.model]),
        })
        continue
      }
      if (a.state !== "done" || !a.ended || !(a.started <= a.ended)) blocked.add(a.thread)
      // A current Angel is reserved through judging, including gaps between
      // turns. Only a saved pass for this exact review can release that slot.
      // A current Leader is reserved during planning and until its exact ended
      // run is recorded with no pending turn or prompt.
      if (!a.ended || !a.server || !a.branch?.startsWith(`ichor/q${q.n}-`) ||
          !q.threads?.includes(a.thread) || q.short?.by?.thread === a.thread) continue
      const leader = q.leader?.thread === a.thread ? q.leader : undefined
      if (leader && (a.role !== "leader" || !Number.isFinite(a.ended) || !(a.started <= a.ended) ||
          q.state === "planning" || leader.ended !== a.ended || leader.branch !== a.branch ||
          leader.server !== a.server || leader.turn || leader.toolAsking || leader.asked?.state === "sending")) continue
      const review = q.judge?.thread === a.thread ? q.judge : undefined
      if (review && (a.role !== "judge" || a.round !== q.round || !["push?", "pushing", "going"].includes(q.state) ||
          !q.passed || q.passed !== q.commit || review.ended !== a.ended || review.branch !== a.branch ||
          review.server !== a.server || review.toolAsking || review.asked?.state === "sending")) continue
      const suffix = a.branch.slice(`ichor/q${q.n}-`.length)
      const tag = a.role === "leader" && /^plan-\d+$/.test(suffix) ? "LEADER"
        : a.role === "judge" && /^judge-(flash-)?\d+$/.test(suffix) && a.round ? `ANGEL R${a.round}`
        : a.role === "short" && /^short-\d+$/.test(suffix) ? "CHECK" : undefined
      if (tag) completions.set(a.thread, {
        tag: `[Q${q.n}][${tag}]`, branch: a.branch, ended: a.ended, receipt: JSON.stringify([a.started, a.model]),
        ...(leader && { finishedLeader: true as const }),
        ...(review && { passedReview: true as const, commit: q.passed }),
      })
    }
    // Also admit an ended q.leader before agents/sync.ts appends a matching
    // q.agents row (provided no conflicting q.agents record exists for it).
    if (immediate && q.leader && !completions.has(q.leader.thread) && !blocked.has(q.leader.thread) &&
        q.state !== "planning" && !!q.leader.ended && Number.isFinite(q.leader.ended) &&
        q.leader.started <= q.leader.ended && !q.leader.turn && !q.leader.toolAsking &&
        q.leader.asked?.state !== "sending" && !!q.leader.server &&
        !!q.leader.branch?.startsWith(`ichor/q${q.n}-plan-`) && /^ichor\/q\d+-plan-\d+$/.test(q.leader.branch) &&
        !!q.threads?.includes(q.leader.thread) && !(q.agents ?? []).some(a => a.thread === q.leader!.thread)) {
      completions.set(q.leader.thread, {
        tag: `[Q${q.n}][LEADER]`,
        branch: q.leader.branch,
        ended: q.leader.ended,
        receipt: JSON.stringify([q.leader.started, q.leader.model]),
        finishedLeader: true as const,
      })
    }
    for (const question of q.questions ?? []) if (question.state === "open" || (lifecycle &&
        ((question.state === "answered" && !question.sent) || (question.correction && !question.correction.sent) ||
         question.why === "System repair pending" || question.why === "System repair delivery uncertain"))) blocked.add(question.thread)
    for (const l of q.cleanup?.left ?? []) if (l.kind === "thread") link(l.thread, l)
    for (const lost of q.lostTasks ?? []) {
      for (const r of [lost.run, lost.check]) if (r && !(terminal && !!r.ended && Number.isFinite(r.ended))) blocked.add(r.thread)
    }
  }
  // Index once. Only repeated task runs can qualify, never a check or a
  // claim from another quest. All independent protections still accumulate.
  const repairReuses = new Map<string, NonNullable<ReturnType<typeof completedRepairReuse>>>()
  const openRepairReuses = new Map<string, NonNullable<ReturnType<typeof completedRepairReuse>>>()
  for (const id of repeated) {
    const claim = claims.get(id), q = claim?.quest && quests.get(claim.quest)
    if (!q || blocked.has(id) || docs.projects.filter(p => p.id === q.project).length !== 1 ||
        docs.quests.some(other => other !== q && (other.id === q.id ||
          (other.project === q.project && other.n === q.n)))) continue
    const qTasks = byQuest.get(q.id) ?? []
    if (q.state === "delivered" || q.state === "stopped") {
      const reuse = completedRepairReuse(q, qTasks, id)
      if (reuse) repairReuses.set(id, reuse)
    } else if (lifecycle?.questId === q.id && open(q) && q.state !== "asking") {
      const reuse = completedRepairReuse(q, qTasks, id, { open: true })
      if (reuse) openRepairReuses.set(id, reuse)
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
    const termReuse = t.run && repairReuses.get(t.run.thread)?.quest === t.quest
    const openReuse = t.run && openRepairReuses.get(t.run.thread)?.quest === t.quest
    const reuse = termReuse || openReuse
    if (!reuse && agent && (agent.n !== t.n || agent.role !== (t.role ?? "builder"))) blocked.add(agent.thread)
    for (const r of [t.run, t.check]) {
      if (!r) continue
      if (!q || (taskIds.has(r.thread) && !(reuse && r === t.run))) blocked.add(r.thread)
      taskIds.add(r.thread)
      if (!q) continue
      claim(r.thread, q.project, q.id, r, t.repo)
      if (t.workerStart || t.parked || t.retryRun || t.retryMerge || t.retryProof || r.toolAsking ||
          r.asked?.state === "sending") blocked.add(r.thread)
      if (q.state === "delivered" || q.state === "stopped") continue
      const immediate = lifecycle?.questId === q.id
      if (openReuse && r === t.run && immediate) {
        const info = openRepairReuses.get(r.thread)!
        const peers = (byQuest.get(q.id) ?? []).filter(p => p.run?.thread === r.thread).sort((a, b) => a.n - b.n)
        const first = peers[0], latest = peers.at(-1)
        if (first && latest && t === latest && r.ended && r.branch &&
            (latest.commit || (latest.role === "repair" && (latest.proved || latest.summary?.trim() || latest.result?.trim())))) {
          const originalRole = first.role ?? "builder"
          completions.set(r.thread, {
            task: latest.id,
            tag: `[Q${q.n}][T${first.n}][${originalRole.toUpperCase()}]`,
            branch: r.branch,
            ...(info.repo && { repo: info.repo }),
            commit: latest.commit ?? info.commits.at(-1),
            ended: r.ended,
            receipt: info.receipt,
            reusedRepair: true as const,
          })
        }
        continue
      }
      const proof = completed(q, t, immediate)
      if (r === t.check && immediate && proof && r.ended && r.branch?.startsWith(`ichor/q${q.n}-`) &&
          q.agents?.some(a => a.thread === r.thread && a.role === "check" && a.n === t.n && a.state === "done" &&
            a.server === r.server && a.branch === r.branch && a.ended === r.ended)) {
        completions.set(r.thread, { ...proof, tag: `[Q${q.n}][T${t.n}][CHECK]`, branch: r.branch, ended: r.ended })
        continue
      }
      if (proof && r === t.run) completions.set(r.thread, proof)
      else blocked.add(r.thread)
    }
  }
  for (const r of docs.routines) {
    if (r.run) claim(r.run.thread, r.project, undefined, r.run)
    if (r.pendingThread) blocked.add(r.pendingThread.thread)
    for (const item of r.threads ?? []) if (item.own) blocked.add(item.thread)
  }
  if (lifecycle || repairReuses.size || openRepairReuses.size) {
    const writers = new Map<string, string>()
    for (const [id, claim] of claims) {
      if (!claim.branch) continue
      const key = JSON.stringify([claim.project, claim.branch])
      const other = writers.get(key)
      if (other && other !== id) {
        if (lifecycle || repairReuses.has(other) || openRepairReuses.has(other)) blocked.add(other)
        if (lifecycle || repairReuses.has(id) || openRepairReuses.has(id)) blocked.add(id)
      }
      writers.set(key, id)
    }
  }
  for (const id of blocked) {
    repairReuses.delete(id)
    openRepairReuses.delete(id)
    completions.delete(id)
  }
  return { claims, blocked, completions, taskIds, repairReuses }
}
