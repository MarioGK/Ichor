import { limitHit } from "../models.ts"
import { limitModelOf } from "../small.ts"
import { readableWorker, terminalRevision } from "./worker-terminal.ts"
import { canCarryWords, effectiveHeard } from "../ask-run.ts"
import { unheard, unsentAnswerForThread } from "../ask.ts"
import { unsentCorrectionForThread } from "../answer-delivery.ts"
import { sending } from "../thread-sending.ts"
import { stepIsHeld } from "../stuck.ts"
import { writerSnapshot } from "../park.ts"
import { clean } from "../quest-text.ts"
import { worker } from "../server-role.ts"
import { all, confirmWrite, get } from "../store.ts"
import * as t3 from "../t3.ts"
import { checkQuiet, collectStoreThreads } from "../threads.ts"
import { competingLostTasks } from "./replanned-worker.ts"
import type { Project, Server } from "../types.ts"
import type { Kept, KeptTask } from "./kept.ts"
import { settledHistory } from "./settled-history.ts"
import { inspectFailedRepair } from "./failed-repair.ts"
import { commandRetry } from "./background-retry.ts"
import { eligibleBuilder } from "./builder-dispatch.ts"
import { handedOff, savedCopy } from "./owned-handoff.ts"
import { attemptKey, type WorkerStart } from "./worker-start.ts"

export type WriterEvidence = {
  server: string
  thread: string
  branch: string
  started: number
  status: string
  ownership: string
  runId?: string
  active?: boolean
  saved?: string
  blocker?: string
}
export type RecoveryClaim = NonNullable<KeptTask["providerRecovery"]> & { failedRepair?: string }
export const repairReceipt = (t: KeptTask) => (t.providerRecovery as RecoveryClaim | undefined)?.failedRepair
type Report = { invalidClaim?: boolean; failedRepair?: string; stillClear?: () => boolean; confirmCommand?: () => Promise<boolean>; state: "owned" | "clear" | "blocked"; why: string; evidence: WriterEvidence[]; stop?: "denied" | "unconfirmed"; runId?: string }
type Candidate = WriterEvidence & { obsolete?: boolean; current?: boolean; archived?: NonNullable<KeptTask["handoffs"]>[number] }
type Checked = {
  item: Candidate
  server: Server
  projectId: string
  work: string
  fingerprint: string
  changed: boolean
  stall?: string
  count: number
  updated: number
}
const recovering = new Set<string>()
const lastFailure = (q: Kept, t: KeptTask) => q.events?.findLast(e => e.n === t.n && e.what === "again")

// T3 can continue a single request across several ordinals. A later ordinal
// is ours only if the task already consumed its exact failure before retrying.
function consumedFault(q: Kept, t: KeptTask, d: t3.ThreadShown) {
  const r = t.run, th = d.thread, last = d.messages?.at(-1)
  if (!r?.ended || r.thread !== th.threadId || t.state !== "waiting" || !t.tries || t.retryRun || t.parked ||
      t.providerRecovery?.stop || t.providerRecovery?.attempts || th.status !== "completed" ||
      th.pendingRequestCount !== 0 || last?.role !== "assistant" || !last.text || !th.latestRunId ||
      th.latestRunId !== last.runId || !(Date.parse(th.updatedAt) <= r.ended)) return false
  const failure = lastFailure(q, t)
  if (!t.why || t.why !== t.tried?.at(-1) || failure?.cause !== "fault" || failure.at < r.ended ||
      failure.server !== r.server || failure.model !== r.model || failure.why !== clean(t.why, 300)) return false
  const answer = t3.answer<{ done?: unknown; summary?: unknown }>(last.text)
  return answer?.done === false && clean(answer.summary, 2_000) === t.why
}

function records(q: Kept, t: KeptTask) {
  const ids = new Map<string, Candidate>()
  const add = (r: Pick<WriterEvidence, "server" | "thread" | "started"> & { branch?: string }, ownership: string,
    obsolete = false, current = false) => {
    const old = ids.get(r.thread)
    const item: Candidate = { server: r.server, thread: r.thread, branch: r.branch ?? "", started: r.started,
      status: "unknown", ownership, obsolete, current }
    if (!r.thread || !r.server || !r.branch || old?.blocker || (old && (old.server !== r.server || old.branch !== r.branch)))
      item.blocker = "Conflicting worker or branch records."
    ids.set(r.thread, item)
  }
  for (const lost of q.lostTasks ?? []) if (lost.n === t.n && lost.run) add(lost.run, "Earlier task record")
  for (const a of q.agents ?? []) {
    if (a.n !== t.n || !["builder", "tester", "scout", "repair"].includes(a.role)) continue
    add(a, "Recorded task history", !!a.ended && ["lost", "failed", "stopped"].includes(a.state))
  }
  if (t.parked && !ids.has(t.parked.thread) && t.run?.thread !== t.parked.thread)
    add({ ...t.parked, server: t.parked.from ?? "", started: 0 }, "Parked attempt")
  if (t.run) add(t.run, t.run.ended ? "Ended task run" : "Current task run", false, !t.run.ended)
  if (t.parked) {
    const item = ids.get(t.parked.thread)!
    if ((t.parked.from && item.server !== t.parked.from) || (t.parked.branch && item.branch !== t.parked.branch))
      item.blocker = "Parked attempt disagrees with its original worker or branch."
  }
  const pending = t.workerStart
  if (pending) ids.set("", { server: pending.server, branch: pending.branch, thread: "", started: 0,
    status: "pending", ownership: "Worker launch", blocker: pending.key === attemptKey(q, t)
      ? "Original launch awaits adoption." : "Launch belongs to another attempt." })
  return ids
}

function stamp(p: Project, q: Kept, t: KeptTask, writers: ReadonlySet<string>) {
  const hosts = all("server").filter(s => worker(s) && (!s.rented || s.rented.project === p.id))
    // A different awake worker starts and stops its idle timer on every job.
    // Only a writer's timer or an actual sleep can identify a saved checkout.
    .map(s => {
      const r = s.rented
      const idle = r?.state === "awake" && !writers.has(s.id) ? undefined : r?.idle_since
      return [s.id, s.ssh, s.proxied, r?.instance, r?.made, r?.from, r?.key, r?.sleepCycle, idle,
        r?.state, r?.why, r?.drain, s.agent?.joined, s.agent?.revoked, readableWorker(s, p)]
    }).sort()
  return JSON.stringify([p.id, p.url, p.branch, p.archived, q.n, q.at, q.wished, q.state, q.resuming, q.threads,
    q.agents?.filter(a => a.n === t.n).map(a => [a.thread, a.server, a.branch, a.role, a.started, a.ended, a.state]), q.lostTasks,
    attemptKey(q, t), t.quest, t.n, t.state, t.workerStart, t.run, t.parked, t.handoffs, t.sleepCopy, t.repairEvidence, t.providerRecovery,
    t.why, t.tried?.at(-1), lastFailure(q, t), q.words, q.wordsCut, q.questions, hosts,
    t.failedRepair && [t.failedRepair, t.workerRepairs, q.commit, q.behind, q.agents, q.workerStart, q.help]])
}

function protectedElsewhere(p: Project, q: Kept, t: KeptTask, item: Candidate, author?: KeptTask) {
  const now = get("quest", q.id) as Kept | undefined
  if (!now || sending.has(item.thread) || unsentAnswerForThread(now, item.thread) ||
      unsentCorrectionForThread(now, item.thread) || stepIsHeld(now, "task", t.n)) return true
  const tasks = all("task") as KeptTask[]
  const ended = t.run?.ended && t.run.thread === item.thread && t.run.branch === item.branch && t.run.server === item.server
  const ownPark = ended && t.parked?.thread === item.thread && t.parked.branch === item.branch &&
    (!t.parked.from || t.parked.from === item.server)
  // Cleanup reserves even lost agents. Exclude only this attempt's own history
  // from the competing-claims lookup, leaving the stored cleanup evidence intact.
  const quests = all("quest").map(other => other.id !== q.id ? other : {
    ...other, lostTasks: ownPark || item.archived ? competingLostTasks(other, t, item.archived) : other.lostTasks,
    agents: other.agents?.filter(a => {
      if (a.n !== t.n || a.role !== (t.role ?? "builder") || a.thread !== item.thread ||
          a.server !== item.server || a.branch !== item.branch) return true
      if (t.run?.thread === item.thread && a.started === item.started &&
          ((a.state === "running" && !a.ended) || (a.state === "lost" && a.ended))) return false
      if (item.obsolete && a.state === "lost" && a.ended) return false
      return true
    }),
  })
  const index = collectStoreThreads({ projects: all("project"), quests, routines: all("routine"),
    tasks: tasks.map(other => other.id === t.id ? { ...other, run: undefined,
      parked: ownPark ? undefined : other.parked } : other) })
  const owner = index.threadQuestMap.get(item.thread)
  return (owner && owner.questId !== q.id) || index.blocked.has(item.thread) || index.activeRunIds.has(item.thread) ||
    index.godPresentIds.has(item.thread) || index.activeBranchesByProject.get(p.id)?.has(item.branch) ||
    index.unknownActiveBranchProjects.has(p.id) ||
    tasks.some(other => other.id !== t.id && ((other !== author && other.run?.thread === item.thread) || other.parked?.thread === item.thread)) ||
    all("quest").some(other => other.id !== q.id && (other as Kept).threads?.includes(item.thread))
}

// The last message may be a queued user turn. Only activeRunId identifies
// a writer. Verify the terminal ordinal from its message or read-only history.
async function turn(server: Server, d: t3.ThreadShown, expected: number, requireCount: boolean) {
  const th = d.thread, last = d.messages?.at(-1)?.runId
  const active = th.status === "running"
  if ((requireCount && th.pendingRequestCount !== 0) || th.queuedMessageCount || th.pendingMessageCount ||
      [th.pendingRequests, th.pendingQuestionRequestIds, th.pendingApprovalRequestIds, th.queuedMessages, th.pendingMessages]
        .some(list => list != null && (!Array.isArray(list) || list.length))) return
  const id = active ? th.activeRunId : last ?? (!d.messages?.length && th.activeRunId === null
    ? await t3.terminalWriter(server, th.threadId!, expected, th.status) : undefined)
  if (!Number.isSafeInteger(expected) || expected < 1 || th.runCount !== expected ||
      (th.latestRunId != null && th.latestRunId !== id) ||
      (d.latestRun && (d.latestRun.runId !== id || d.latestRun.status !== th.status)) ||
      typeof id !== "string" || !id.endsWith(`:ordinal:${expected}`) || ((active || !!d.messages?.length) && last !== id) ||
      (active ? th.settled : th.activeRunId !== null || th.status === "idle") ||
      th.pendingApprovalCount) return
  // Only the verified turn above is the target of this inspection. Every other source of work still blocks a stop.
  if (checkQuiet({ ...th, settled: false, activeRunId: null, status: active ? "completed" : th.status },
    { now: Date.now(), minAgeMs: -Infinity, minUpdatedMs: -Infinity, checkSnoozed: true }).ok) return id
}

function stall(d: t3.ThreadShown, started: number) {
  const signal = d.provider
  const now = Date.now()
  if (signal?.kind !== "stalled" || signal.at < started || signal.at > now ||
      !signal.retryAt || signal.retryAt <= now || signal.runCount !== d.thread.runCount) return
  return JSON.stringify([d.thread.activeRunId, signal.at, signal.retryAt, signal.repeats])
}

/** Never write the task, release an intent, launch, settle or remove a checkout.
 * The caller still owns the compare-and-swap on the task after this returns. */
export async function reconcileWriter(p: Project, q: Kept, t: KeptTask, mode: "inspect" | "recover" | "recover-stalled",
  refresh?: () => Promise<void>, quota?: t3.Look, intent?: WorkerStart): Promise<Report> {
  // Only the submitting closure holds this exact object. A persisted start
  // found on restart must go through recoverWorker, even on an empty list.
  const own = intent && intent === t.workerStart && intent.phase === "submit" &&
    intent.key === attemptKey(q, t) && repairReceipt(t) && mode === "inspect"
  const source = own ? { ...t, workerStart: undefined } : t
  const ids = records(q, source)
  const evidence: Candidate[] = [...ids.values()]
  const blocked = (why: string): Report => ({ state: "blocked", why, evidence })
  const writers = new Set(evidence.map(e => e.server))
  for (const h of t.handoffs ?? []) writers.add(h.server)
  if (t.parked?.from) writers.add(t.parked.from)
  const initial = stamp(p, q, t, writers)
  function same() {
    const project = get("project", p.id), quest = get("quest", q.id), task = get("task", t.id)
    return !!project && !!quest && !!task && stamp(project, quest, task, writers) === initial
  }
  const changed = "Worker assignment or task ownership changed."
  const claim = t.providerRecovery
  if (claim && (!t.run || claim.thread !== t.run.thread || claim.started !== t.run.started)) return blocked(changed)
  const recover = mode !== "inspect" && claim?.stop !== "denied"
  const stalled = recover && mode === "recover-stalled"
  if (p.id !== q.project || t.quest !== q.id || !same()) return blocked(changed)
  if (recover && recovering.has(t.id)) return blocked("Recovery already in progress.")
  if (recover) recovering.add(t.id)
  try {
    const prefix = `[Q${q.n}][T${t.n}]`
    const branch = new RegExp(`^ichor/q${q.n}-${t.n}-[a-z0-9]+$`)
    const hosts = all("server").filter(s => readableWorker(s, p))
    const checked: Checked[] = []
    if (intent && !own) return blocked("The repair launch changed. Check the pending start.")
    const submitted = t.role === "repair" && t.together && t.run?.ended && t.parked && !t.parked.unsentRepair &&
      !t.parked.verifyTerminal && /^a37-[a-f0-9]{6}$/.test(t.run.server) &&
      q.events?.some(e => e.n === t.n && e.what === "again" && e.cause === "fault")
    if (repairReceipt(t) || submitted || ((t.failedRepair || t.repairEvidence) && t.run?.ended) ||
        (t.role === "repair" && t.run?.ended && !get("server", t.run.server) &&
        t.parked && !t.sleepCopy && !t.parked.unsentRepair && !t.workerStart && !savedCopy(p, t))) {
      const proof = await inspectFailedRepair(p, q, source)
      if (!same()) return blocked(changed)
      if (proof.state === "blocked") return { ...blocked(proof.why), invalidClaim: proof.invalidClaim }
      if (proof.state === "other" && (submitted || repairReceipt(t) || t.failedRepair || t.repairEvidence))
        return blocked("Missing the exact failed turn and final clean checkout receipt. Keep the refs and request a read-only ownership review.")
      if (proof.state === "verified") {
        const item = ids.get(proof.thread)
        if (!item || item.blocker || evidence.length !== 1 || item.started !== proof.started ||
            item.branch !== proof.branch || item.server !== proof.server || get("server", proof.server) ||
            claim?.stop || claim?.phase === "preserving" || (claim?.saved && claim.saved !== proof.saved) ||
            (claim?.runId && claim.runId !== proof.runId)) return blocked("The failed repair no longer matches its saved turn.")
        const author = (all("task") as KeptTask[]).find(x => x.quest === q.id && x.id !== t.id &&
          x.state === "done" && x.run?.thread === proof.thread && x.run.server === proof.server &&
          x.run.branch === proof.branch && x.run.ended && x.run.ended <= proof.started &&
          x.commit && x.proved === x.commit && !x.workerStart && !x.providerRecovery && !x.parked)
        if (!author) return blocked("Check the completed builder's proof before resuming this repair.")
        const dependency = t.failedRepair?.resume && get("quest", t.failedRepair.resume.dependency)
        const completed = (all("task") as KeptTask[]).filter(x => x.quest === q.id && x.state === "done")
        const clear = () => {
          const now = get("quest", q.id) as Kept | undefined
          return get("task", author.id) === author && same() && get("task", t.id) === t && now === q &&
            get("project", p.id) === p && !!dependency && get("quest", dependency.id) === dependency &&
            completed.every(x => get("task", x.id) === x) &&
            all("task").filter(x => x.quest === q.id && x.state === "done").length === completed.length &&
            !get("server", proof.server) && !now.help?.mustAsk && !now.help?.pending && !now.planHold &&
            eligibleBuilder(now, t) && !now.behind?.length && !now.workerStart && !now.voiceLaunch && !now.voiceHold &&
            !now.questions?.some(x => x.state === "open") && !unheard(now, effectiveHeard(t, t.run!)).length &&
            !protectedElsewhere(p, now, t, item, author) &&
            !(all("task") as KeptTask[]).some(x => x.id !== t.id && (x.check?.thread === item.thread ||
              x.providerRecovery?.thread === item.thread || (claim?.token && x.providerRecovery?.token === claim.token) ||
              (x.quest === q.id && (x.n === t.n || x.providerRecovery?.branch === item.branch ||
                x.workerStart || (x !== author && x.run?.branch === item.branch)))))
        }
        if (q.questions?.some(x => x.state === "open") || q.help?.mustAsk || q.help?.pending)
          return blocked("Resolve the pending question or approval before resuming this repair.")
        if (q.behind?.length || !eligibleBuilder(q, t)) return blocked("Waiting for the repair dependencies and permission to resume.")
        if (unheard(q, effectiveHeard(t, t.run!)).length) return blocked("Review pending instructions on the failed repair.")
        if (!clear()) return blocked("Another claim or a change of ownership prevents repair pickup.")
        const available = all("server").filter(s => worker(s) && (!s.rented || s.rented.project === p.id))
        if (!hosts.length || hosts.length !== available.length) return blocked("Waiting for a complete worker inventory.")
        const inventory = async () => {
          const seen = new Set<string>(), rows: unknown[] = []
          for (const host of hosts) {
            const list = await t3.listThreads(host, p, 30_000, true)
            if (!list || !clear() || new Set(list.map(x => x?.projectId)).size > 1) return
            for (const row of list) {
              if (!row?.threadId || !row.projectId || typeof row.title !== "string" || !row.status ||
                  seen.has(row.threadId)) return
              seen.add(row.threadId)
              const name = (row as t3.Listed & { branch?: string }).branch
              // Untitled or renamed live threads cannot be ruled out by title.
              if (!name && !row.settled && (!["completed", "interrupted", "failed", "cancelled"].includes(row.status) ||
                  row.waitingForInput || row.blockedOnThreadWait)) {
                const details = await t3.writerDetails(host, row.threadId)
                const th = details?.thread
                if (!clear() || !th || th.projectId !== row.projectId || th.status !== row.status ||
                    !th.branch || th.branch === item.branch || th.branch.startsWith(`ichor/q${q.n}-${t.n}-`)) return
                rows.push([host.id, th.branch, th.activeRunId, th.runCount])
              }
              if (row.threadId === item.thread || row.title.startsWith(prefix) ||
                  row.title.startsWith(`[Q${q.n}][T${author.n}]`) || name === item.branch ||
                  name?.startsWith(`ichor/q${q.n}-${t.n}-`) ||
                  (q.threads?.includes(row.threadId) && !q.agents?.some(a => a.thread === row.threadId))) return
              rows.push([host.id, row])
            }
          }
          return JSON.stringify(rows)
        }
        const before = await inventory()
        if (!before) return blocked("A competing worker or incomplete thread inventory prevents repair pickup.")
        const again = await inspectFailedRepair(p, q, source)
        if (again.state !== "verified" || again.fingerprint !== proof.fingerprint ||
            again.saved !== proof.saved || again.runId !== proof.runId || !clear())
          return blocked(again.state === "blocked" ? again.why : "The failed turn or saved repair changed.")
        if (await inventory() !== before || !clear()) return blocked("Worker inventory or repair ownership changed.")
        if (repairReceipt(t) && repairReceipt(t) !== proof.fingerprint) return blocked("The saved repair evidence changed.")
        Object.assign(item, { active: false, status: "failed", saved: proof.saved, runId: proof.runId })
        return { state: "clear", why: "Verified the failed repair and its saved work.", evidence, failedRepair: proof.fingerprint, stillClear: clear }
      }
    }
    // A completed result belongs to the normal reader. The exception is a
    // quota-only assistant message confirmed again on the same terminal turn.
    const matchesQuota = (d: t3.ThreadShown) => {
      const th = d.thread, last = d.messages?.at(-1)
      return t.run && quota?.state === "done" && limitHit(quota, limitModelOf(t.run)) &&
        th.status === "completed" &&
        th.runCount === quota.runCount && (!quota.updatedAt || th.updatedAt === quota.updatedAt) &&
        last?.role === "assistant" && last.text === quota.text
    }
    const terminal = (item: Candidate) => terminalRevision(p, { ...t, sleepCopy: undefined,
      parked: { thread: item.thread, branch: item.branch, from: item.server } }, true)
    let limited: Candidate | undefined, revision: string | undefined, faultText: string | undefined
    let command: (() => Promise<string | undefined>) | undefined
    const inventories = new Map<Server, string>()
    const relevant = (row: t3.Listed) => ids.has(row.threadId) ||
      (row.title.startsWith(prefix) && !row.title.startsWith(prefix + "[CHECK]")) ||
      (q.threads?.includes(row.threadId) && !q.agents?.some(a => a.thread === row.threadId)) ||
      branch.test((row as t3.Listed & { branch?: string }).branch ?? "")
    const inventory = (rows: t3.Listed[]) => JSON.stringify(rows.filter(relevant)
      .map(r => r.settled ? [r.threadId, r] : [r.threadId, r.projectId, r.parentThreadId]).sort())
    async function unchangedInventory() {
      for (const [s, before] of inventories) {
        if (!same()) return false
        const rows = await t3.listThreads(s, p, 30_000, evidence.some(e => e.server === s.id))
        if (!rows || !same() || inventory(rows) !== before) return false
        for (const { item, server, count } of checked) {
          if (server !== s) continue
          const row = rows.find(r => r.threadId === item.thread)
          if (!row || row.status !== item.status ||
              ("activeRunId" in row && row.activeRunId !== (item.active ? item.runId : null)) ||
              ("runCount" in row && row.runCount !== count)) return false
        }
      }
      return true
    }
    const copy = t.state === "waiting" && t.parked?.verifyTerminal && t.run?.ended && t.parked.thread === t.run.thread &&
      t.parked.from === t.run.server && t.parked.branch === t.run.branch && savedCopy(p, t)
    for (const item of evidence) if (!hosts.some(s => s.id === item.server)) {
      if (!item.blocker && copy && item.thread === t.run!.thread && branch.test(item.branch) && !protectedElsewhere(p, q, t, item)) {
        item.active = false
        item.status = "asleep"
        item.saved = copy
      } else if (!item.blocker && handedOff(t, item) && !protectedElsewhere(p, q, t, item)) {
        item.active = false
        item.status = "handed off"
        item.saved = handedOff(t, item)
      } else item.blocker = "Original worker is unavailable."
    }
    for (const s of hosts) {
      if (!same()) return blocked(changed)
      const pending = t.workerStart
      if (pending?.server === s.id && pending.key === attemptKey(q, t)) {
        const match = await t3.findWorkerStart(s, p, pending)
        if (!same()) return blocked(changed)
        if (match) {
          const item = ids.get("")!
          item.thread = match.thread
          ids.set(item.thread, item)
        }
      }
      const list = await t3.listThreads(s, p, 30_000, evidence.some(e => e.server === s.id))
      if (!same()) return blocked(changed)
      if (!list || list.some(row => !row?.threadId || typeof row.title !== "string") ||
          new Set(list.map(row => row.threadId)).size !== list.length || new Set(list.map(row => row.projectId)).size > 1) {
        evidence.push({ server: s.id, thread: "", branch: "", started: 0, status: "unknown",
          ownership: "Worker inventory", blocker: "Project thread list unavailable or ambiguous." })
        continue
      }
      const candidates = new Set(evidence.filter(e => e.server === s.id && e.thread).map(e => e.thread))
      inventories.set(s, inventory(list))
      for (const row of list) if (relevant(row)) candidates.add(row.threadId)
      for (const id of candidates) {
        const row = list.find(r => r.threadId === id)
        if (!same()) return blocked(changed)
        const d = await t3.writerDetails(s, id, stalled && id === t.run?.thread), th = d?.thread
        if (!same()) return blocked(changed)
        let item = ids.get(id)
        if (!item || item.server !== s.id) {
          if (!item && th?.branch && !branch.test(th.branch) && !row?.title.startsWith(prefix)) continue
          if (!item && row && d && th?.branch && branch.test(th.branch) && !q.threads?.includes(id) &&
              !q.agents?.some(a => a.thread === id) && !evidence.some(e => e.server === s.id && e.branch === th.branch) &&
              settledHistory(row, d, Math.min(q.at, q.wished ?? q.at)) && await turn(s, d, th.runCount ?? 0, true)) continue
          item = { server: s.id, thread: id, started: Date.parse(th?.createdAt ?? "") || 0, branch: th?.branch ?? "",
            status: "unknown", ownership: "Unconfirmed candidate", blocker: "No matching task record on this worker." }
          evidence.push(item)
        }
        if (th?.status === "completed" && th.pendingRequestCount === 0 && id !== t.run?.thread &&
            q.lostTasks?.some(l => l.n === t.n && l.run?.thread === id)) {
          const receipt = t.handoffs?.find(h => h.thread === id && h.server === s.id &&
            h.started === item.started && h.branch === item.branch)
          if (receipt && competingLostTasks(q, t, receipt) !== q.lostTasks) item.archived = receipt
        }
        if (!d || !th || !row || !row.projectId || th.projectId !== row.projectId || !branch.test(item.branch) ||
            th.branch !== item.branch || !th.worktreePath?.startsWith("/") || row.parentThreadId ||
            row.status !== th.status || Date.parse(row.updatedAt) > Date.parse(th.updatedAt) ||
            ("activeRunId" in row && row.activeRunId !== th.activeRunId) ||
            ("latestRunId" in row && th.latestRunId != null && row.latestRunId !== th.latestRunId) ||
            protectedElsewhere(p, q, t, item)) {
          item.blocker = "Thread, project, branch, checkout or retention identity is uncertain."
          continue
        }
        const count = th.runCount ?? 0
        const timeout = t.run?.ended && t.parked?.verifyTerminal && !t.providerRecovery?.attempts && id === t.run.thread
        const ordinal = id === t.run?.thread ? (t.run.seenCount ?? 0) + 1 : 1
        if (count > ordinal && id === t.run?.thread) command = commandRetry(p, q, t, s, d)
        const consumed = count > ordinal && (consumedFault(q, t, d) || (command && id === t.run?.thread))
        const expected = timeout || consumed ? Math.max(ordinal, count) : ordinal
        item.status = th.status
        item.active = th.status === "running"
        item.runId = th.activeRunId ?? undefined
        const last = d.messages?.at(-1)?.runId
        if (item.active && item.runId?.endsWith(`:ordinal:${expected}`) &&
            (count > expected || (last && last !== item.runId))) {
          item.blocker = "A possible queued follow-up must stay with the active writer."
          continue
        }
        const runId = await turn(s, d, expected, !!claim?.stop || stalled)
        if (!same()) return blocked(changed)
        if (!timeout && claim?.thread === id && claim.runId && claim.runId !== runId) return blocked("The worker turn changed.")
        if (!runId || (item.active && !item.current && (!item.obsolete || !item.started))) {
          item.blocker = "Current turn or safe stop cannot be verified."
          continue
        }
        item.runId = runId
        if (consumed) {
          revision = command ? await command() : await terminal(item)
          if (!same() || !revision) return blocked("The completed worker has not confirmed its end.")
          faultText = d.messages!.at(-1)!.text
          limited = item
        }
        // A string diagnostic carries no run ID of its own. Check the actual
        // run history and checkout twice, including queued turns omitted by show.
        if (item.current && th.status === "failed" && typeof d.error === "string") {
          revision = await terminal(item)
          if (!same() || !revision) return blocked("The failed turn has not confirmed its end.")
          limited = item
        }
        if (item.current && quota) {
          if (!matchesQuota(d)) return blocked("The provider response changed or does not match the current turn.")
          revision = await terminal(item)
          if (!same() || !revision) return blocked("The quota-limited turn has not confirmed its end.")
          limited = item
        }
        if (item.current && th.status === "completed" && !quota)
          return blocked("The completed result must be read before replacing this worker.")
        const unpublished = !!command && limited === item
        const snapshot = await writerSnapshot(s, p.id, p.url, item.branch, th.worktreePath, "",
          item.archived?.commit ?? ((!recover || unpublished) && !item.active), unpublished)
        if (!same()) return blocked(changed)
        if (!snapshot || snapshot.changed === undefined) {
          item.blocker = "Cannot verify checkout and file versions."
          continue
        }
        if (unpublished && snapshot.changed) return blocked("The original worker has changes that need review.")
        if (item.archived && (snapshot.changed || !snapshot.saved || snapshot.saved !== item.archived.commit)) {
          item.blocker = "The archived worker no longer matches its saved handoff."
          continue
        }
        item.saved = snapshot.saved
        checked.push({ item, server: s, projectId: row.projectId, work: th.worktreePath, count, updated: Date.parse(th.updatedAt),
          stall: stalled && item.current && item.active ? stall(d, item.started) : undefined,
          fingerprint: snapshot.fingerprint, changed: snapshot.changed })
      }
    }
    const first = evidence.find(e => e.blocker)
    if (first) return blocked(first.blocker!)
    const began = q.events?.filter(e => e.what === "begun" && e.n === t.n) ?? []
    if (!hosts.length || (t.state === "running" && !t.run) || (t.tries > 0 && !evidence.length) ||
        began.some(e => !evidence.some(item => !e.server || item.server === e.server)))
      return blocked("No verifiable worker history.")
    const owner = checked.find(c => c.item.current && c.item.active)
    const stale = checked.filter(c => c !== owner)
    const live = stale.filter(c => c.item.active)
    if (new Set(evidence.map(item => item.branch)).size !== evidence.length)
      return blocked("Multiple attempts claim the same branch.")
    if (!recover) {
      if (checked.filter(c => c.changed).length > 1) return blocked("Divergent edits require reconciliation.")
      for (const c of stale) {
        if (c.item.active) c.item.blocker = "Another writer is still active."
        else if (!c.item.saved) c.item.blocker = "Earlier edits need verified preservation."
      }
      const unresolved = stale.find(c => c.item.blocker)
      if (unresolved) return blocked(unresolved.item.blocker!)
    }
    if (recover && (p.archived || q.resuming || q.state !== "working" || live.length > 1 ||
        (live.length && (!owner?.item.active || t.state !== "running"))))
      return blocked("No unique superseding writer for recovery.")

    if (recover && claim?.stop && (live.length || owner)) return blocked("The previous stop is still unconfirmed.")
    if (stalled && live.length) return blocked("Another writer is still active.")
    if (stalled && owner) {
      if (!owner.stall || !t.run || t.state !== "running" || !claim?.token || claim.phase !== "preserving" ||
          claim.thread !== owner.item.thread || claim.started !== owner.item.started ||
          !Number.isSafeInteger(claim.attempts) || claim.attempts < 0 || claim.attempts >= 3 ||
          t.run.toolAsking || t.run.asked?.state === "sending" ||
          (unheard(q, effectiveHeard(t, t.run)).length && !canCarryWords(q, t, t.run)))
        return blocked("No confirmed recovery claim and matching provider stall.")
      await confirmWrite("task", t.id)
      if (!same()) return blocked(changed)
      live.push(owner)
    }

    async function verify(c: Checked, stopped = false) {
      const { item, server, work } = c
      if (!same() || protectedElsewhere(p, q, t, item)) return false
      const observe = stalled && c === owner && item.active && !stopped
      const d = await t3.writerDetails(server, item.thread, observe), th = d?.thread
      if (!same() || !d || !th || th.projectId !== c.projectId || th.branch !== item.branch || th.worktreePath !== work || th.runCount !== c.count ||
          Date.parse(th.updatedAt) < c.updated ||
          (faultText && limited === item && (!(command ? commandRetry(p, q, t, server, d) : consumedFault(q, t, d)) ||
            d.messages?.at(-1)?.text !== faultText)) ||
          await turn(server, d, c.count, !!claim?.stop || stalled) !== item.runId ||
          !same() || (quota && limited === item && !matchesQuota(d)) || (observe && stall(d, item.started) !== c.stall) ||
          (stopped ? th.status === "running" : th.status !== item.status)) return false
      c.updated = Date.parse(th.updatedAt)
      if (stopped) {
        item.active = false
        item.status = th.status
      }
      return true
    }
    async function preserve(c: Checked) {
      if (c.item.archived) return unchangedFiles(c)
      const { item, server, work } = c
      if (!same()) return false
      const copy = await writerSnapshot(server, p.id, p.url, item.branch, work, c.fingerprint)
      if (!copy?.saved || (item.saved && item.saved !== copy.saved)) {
        item.blocker = "File versions changed or parking could not be verified."
        return false
      }
      item.saved = copy.saved
      return same()
    }
    async function unchangedFiles(c: Checked) {
      if (!same()) return false
      const next = await writerSnapshot(c.server, p.id, p.url, c.item.branch, c.work, "",
        c.item.archived?.commit ?? !!c.item.saved, !!command && limited === c.item)
      return same() && next?.fingerprint === c.fingerprint && (!c.item.saved || next.saved === c.item.saved)
    }
    if (recover) {
      if (refresh) await refresh()
      const divergent = checked.filter(c => c.changed).length > 1
      for (const c of checked) {
        if (c === owner && !stalled && !divergent && (!live.length || !c.changed)) continue
        if (!await verify(c) || !await preserve(c)) return blocked(c.item.blocker ?? changed)
      }
      if (divergent) {
        for (const c of checked) if (!await unchangedFiles(c)) return blocked("Late edits need preservation.")
        return blocked("Divergent edits require reconciliation.")
      }
    }
    if (recover) for (const c of live) {
      if (!owner || c.server.rented?.drain || !await unchangedInventory()) return blocked(changed)
      if (refresh) await refresh()
      for (const attempt of checked) if (!await unchangedFiles(attempt)) return blocked("Edits changed before stop.")
      if ((owner !== c && !await verify(owner)) || !await verify(c)) return blocked(changed)
      if (!same() || protectedElsewhere(p, q, t, c.item) || protectedElsewhere(p, q, t, owner.item)) return blocked(changed)
      // A refusal or lost response must never fall back to an untargeted stop.
      const stop = await t3.interruptWriter(c.server, c.item.thread, c.item.runId!)
      if (stop.state === "denied")
        return { ...blocked("Interruption denied. " + stop.reason), stop: "denied", runId: c.item.runId }
      if (stop.state !== "requested")
        return { ...blocked("Targeted interruption denied or uncertain. Owner review required."), stop: "unconfirmed", runId: c.item.runId }
      if (!await verify(c, true))
        return { ...blocked("The exact turn has not confirmed its stop."), stop: "unconfirmed", runId: c.item.runId }
      if (!await preserve(c)) return blocked(c.item.blocker ?? changed)
    }
    if (refresh) await refresh()
    for (const c of checked) {
      if (!await verify(c)) return blocked(changed)
      if ((!c.item.active || c.item.saved) && !await unchangedFiles(c)) return blocked("Late edits need preservation.")
    }
    if (limited && (!same() || (command ? await command() : await terminal(limited)) !== revision)) return blocked(changed)
    if (!await unchangedInventory() || !same() || evidence.some(item => protectedElsewhere(p, q, t, item))) return blocked(changed)
    if (owner?.item.active) return { state: "owned", why: "The recorded task run owns this checkout.", evidence }
    const report: Report = { state: "clear", why: "No outstanding writer among the verified attempts.", evidence }
    if (command && revision) {
      const source = checked.find(c => c.item === limited), inspect = command
      if (!source?.item.saved) return blocked(changed)
      const { server, work, fingerprint, item } = source
      // The durable launch reservation can take time. A late push or message
      // must cancel that reservation even after the original copy was verified.
      report.confirmCommand = async () => {
        const copy = await writerSnapshot(server, p.id, p.url, item.branch, work, "", item.saved, true)
        return copy?.changed === false && copy.saved === item.saved && copy.fingerprint === fingerprint && await inspect() === revision
      }
    }
    return report
  } catch {
    return blocked("Worker verification failed or timed out.")
  } finally {
    if (recover) recovering.delete(t.id)
  }
}
