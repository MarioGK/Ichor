import type { Kept, KeptTask } from "./quests.ts"
import { sameGitObjectFormat } from "./git-object-format.ts"
import type { Run } from "./types.ts"

function terminal(r: Run) {
  return Number.isFinite(r.started) && r.started > 0 && !!r.ended && Number.isFinite(r.ended) &&
    r.started <= r.ended && !r.turn && !r.toolAsking && r.asked?.state !== "sending"
}

/** A repair offer copies an ended run. Only keepSendBack records a new attempt
 * with the previous answer and run count after the message actually went out. */
export function completedRepairReuse(q: Kept, tasks: readonly KeptTask[], thread: string, opts?: { open?: boolean }) {
  const isOpen = opts?.open === true && ["working", "judging", "push?", "pushing", "going"].includes(q.state) && !q.ended
  const isTerminal = q.state === "delivered" || q.state === "stopped"
  if ((!isTerminal && !isOpen) || (!isOpen && (!q.ended || !Number.isFinite(q.ended))) ||
      !q.id || !q.project || !Number.isSafeInteger(q.n) || q.n < 1 ||
      q.voiceLaunch || q.voiceHold || q.backWanted || !thread || q.threads?.filter(id => id === thread).length !== 1 || q.workerStart || q.resuming ||
      [q.leader, q.judge, q.short?.by].some(r => r?.thread === thread)) return
  const peers = tasks.filter(t => t.run?.thread === thread).sort((a, b) => a.n - b.n)
  const first = peers[0], agents = q.agents?.filter(a => a.thread === thread), agent = agents?.[0]
  if (peers.length < 2 || !first || !agent || agents?.length !== 1 || agent.state !== "done" ||
      (agent.role !== "builder" && agent.role !== "repair") || agent.n !== first.n || !agent.model || !agent.server ||
      !agent.branch || !new RegExp(`^ichor/q${q.n}-${first.n}-[a-z0-9]+$`).test(agent.branch) ||
      !Number.isFinite(agent.started) || agent.started <= 0 || agent.started > first.run!.started ||
      (agent.started !== first.run!.started && !first.run!.seenCount) ||
      !agent.ended || !Number.isFinite(agent.ended) || !first.run!.ended || agent.ended < first.run!.ended) return
  // agents/sync.ts keeps the first role, number and start across sends. Its
  // recorded end can belong to an earlier completed turn (borrowed-run.ts).
  const { server, branch } = agent
  const numbers = new Set(peers.map(t => t.n))
  if (numbers.size !== peers.length || tasks.some(t =>
    t.check?.thread === thread || t.parked?.thread === thread || (t.quest === q.id && (t.check?.branch === branch ||
      t.workerStart?.branch === branch || t.parked?.branch === branch ||
      (t.run?.thread !== thread && (numbers.has(t.n) || t.run?.branch === branch))))) ||
      q.agents?.some(a => a.thread !== thread && (a.branch === branch ||
        (a.n !== undefined && numbers.has(a.n) && a.role !== "check"))) ||
      q.questions?.some(x => x.thread === thread && (x.state === "open" ||
        (x.state === "answered" && !x.sent) || (x.correction && !x.correction.sent) ||
        x.why === "System repair pending" || x.why === "System repair delivery uncertain"))) return

  const commits: string[] = []
  for (const [i, t] of peers.entries()) {
    const r = t.run!, previous = peers[i - 1]?.run
    if (t.quest !== q.id || !Number.isSafeInteger(t.n) || t.n < 1 || t.id !== `${q.id}-${t.n}` ||
        t.state !== "done" || !Number.isSafeInteger(t.tries) || t.tries < 1 ||
        t.workerStart || t.parked || t.retryRun || t.retryMerge || t.retryProof || t.proofTarget ||
        t.workerRepairs?.pickup || t.providerRecovery || t.sleepCopy || t.retainedRental ||
        t.shots?.length || t.agentProve?.length || (t.check && !terminal(t.check)) ||
        (t.commit ? t.proved !== t.commit : (!previous || t.role !== "repair" || !(t.proved || t.summary?.trim() || t.result?.trim()))) ||
        !terminal(r) || (!isOpen && r.ended! > q.ended!) || r.server !== server ||
        r.branch !== branch || !r.model ||
        (r.seenCount !== undefined && (!Number.isSafeInteger(r.seenCount) || r.seenCount < 0))) return
    if (previous) {
      const queuedTerminalRepair = !isOpen && i >= 2 && r.started >= first.run!.ended! &&
        r.seenCount !== undefined && r.seenCount >= (previous.seenCount ?? 0)
      if (t.role !== "repair" || t.together !== true ||
          (!queuedTerminalRepair && (r.started < previous.ended! || r.started <= previous.started)) ||
          !r.seen || !r.seenCount ||
          (!queuedTerminalRepair && r.seenCount <= (previous.seenCount ?? 0))) return
    } else {
      const firstRole = t.role ?? "builder"
      if ((firstRole !== "builder" && firstRole !== "repair") || firstRole !== agent.role ||
          (firstRole === "builder" && t.together)) return
    }
    if (t.commit) commits.push(t.commit)
  }
  if (!commits.length || !sameGitObjectFormat(...commits)) return
  const receipt = JSON.stringify([q.project, q.id, q.n, q.state, q.ended, q.commit, thread, server, branch,
    agent.n, agent.role, agent.model, agent.started, agent.ended, agent.state,
    peers.map(t => [t.id, t.quest, t.n, t.role, t.together, t.tries, t.state, t.base, t.commit, t.proved, t.run, t.check])])
  const repo = first.run?.repo ?? first.repo
  return { project: q.project, quest: q.id, server, thread, branch, ...(repo && { repo }), commits, receipt }
}
