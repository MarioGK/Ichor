import { limitHit } from "../models.ts"
import { limitModelOf } from "../small.ts"
import { writerSnapshot } from "../park.ts"
import { sleepingCopy } from "../worker-backup.ts"
import { worker } from "../server-role.ts"
import { all, get } from "../store.ts"
import * as t3 from "../t3.ts"
import { checkQuiet, collectStoreThreads } from "../threads.ts"
import type { Project, Server } from "../types.ts"
import type { Kept, KeptTask } from "./kept.ts"
import { readableWorker, terminalRevision } from "./worker-terminal.ts"
import { attemptKey } from "./worker-start.ts"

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
type Report = { needsPreservation?: boolean; state: "owned" | "clear" | "blocked"; why: string; evidence: WriterEvidence[] }
type Candidate = WriterEvidence & { obsolete?: boolean; current?: boolean }
type Checked = {
  item: Candidate
  server: Server
  projectId: string
  work: string
  fingerprint: string
  changed: boolean
  count: number
}
type Detail = t3.ThreadShown & { latestRun?: { runId?: string; id?: string; status?: string } }
const recovering = new Set<string>()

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

function stamp(p: Project, q: Kept, t: KeptTask) {
  const hosts = all("server").filter(s => worker(s) && (!s.rented || s.rented.project === p.id))
    .map(s => [s.id, s.ssh, s.proxied, s.rented?.instance, s.rented?.made, s.rented?.idle_since, s.rented?.state, s.rented?.why, s.rented?.drain, s.agent?.joined, readableWorker(s, p)]).sort()
  return JSON.stringify([p.id, p.url, p.branch, p.archived, q.n, q.state, q.resuming, q.threads,
    q.agents?.filter(a => a.n === t.n).map(a => [a.thread, a.server, a.branch, a.role, a.started, a.ended, a.state]), q.lostTasks,
    attemptKey(q, t), t.quest, t.n, t.state, t.workerStart, t.run, t.parked, t.sleepCopy, t.providerRecovery, hosts])
}

function protectedElsewhere(p: Project, q: Kept, t: KeptTask, item: Candidate) {
  const tasks = all("task") as KeptTask[]
  const ended = t.run?.ended && t.run.thread === item.thread && t.run.branch === item.branch && t.run.server === item.server
  const ownPark = ended && t.parked?.thread === item.thread && t.parked.branch === item.branch &&
    (!t.parked.from || t.parked.from === item.server)
  // Cleanup reserves even lost agents. Exclude only this attempt's own history
  // from the competing-claims lookup, leaving the stored cleanup evidence intact.
  const quests = all("quest").map(other => other.id !== q.id ? other : {
    ...other, agents: other.agents?.filter(a => {
      if (a.n !== t.n || a.role !== (t.role ?? "builder") || a.thread !== item.thread ||
          a.server !== item.server || a.branch !== item.branch) return true
      if (item.current && a.state === "running" && !a.ended) return false
      if ((item.obsolete || ended) && a.state === "lost" && a.ended) return false
      if (ended && a.state === "running" && a.started === item.started && !a.ended) return false
      return true
    }),
  })
  const index = collectStoreThreads({ projects: all("project"), quests, routines: all("routine"),
    tasks: tasks.map(other => other.id === t.id ? { ...other, run: undefined, parked: ownPark ? undefined : other.parked } : other) })
  const owner = index.threadQuestMap.get(item.thread)
  return (owner && owner.questId !== q.id) || index.blocked.has(item.thread) || index.activeRunIds.has(item.thread) ||
    index.godPresentIds.has(item.thread) || index.activeBranchesByProject.get(p.id)?.has(item.branch) ||
    index.unknownActiveBranchProjects.has(p.id) ||
    tasks.some(other => other.id !== t.id && (other.run?.thread === item.thread || other.parked?.thread === item.thread)) ||
    all("quest").some(other => other.id !== q.id && (other as Kept).threads?.includes(item.thread))
}

function turnId(d: Detail) {
  const th = d.thread
  const last = d.messages?.at(-1)?.runId
  const id = d.latestRun?.runId ?? d.latestRun?.id ?? th.latestRunId ??
    (last?.endsWith(`:ordinal:${th.runCount}`) ? last : undefined)
  if (th.latestRunId && th.latestRunId !== id) return
  return id
}

function safeStatus(th: Detail["thread"], active: boolean, runStatus?: string) {
  if (runStatus && (active ? runStatus !== "running" :
      !["completed", "interrupted", "cancelled", "failed", "stopped"].includes(runStatus))) return false
  if (active && th.settled) return false
  return checkQuiet({ ...th, settled: false, status: active ? "completed" : th.status },
    { now: Date.now(), minAgeMs: -Infinity, minUpdatedMs: -Infinity, checkSnoozed: true }).ok
}

async function details(s: Server, id: string) {
  const r = await t3.cli(s, '"$T3" thread show "$ID" --messages 1 --json', { ID: id }, "", 20_000)
  if (!r.ok || r.lost) return
  try {
    const d = JSON.parse(r.out) as Detail
    if (d.thread?.threadId !== id) return
    // T3 includes the provider error in a successful show of a failed turn.
    // An unrelated error or a diagnostic from another turn is not evidence.
    if (d.error && (d.thread.status !== "failed" || (typeof d.error === "object" &&
        "runId" in d.error && d.error.runId !== turnId(d)))) return
    return d
  } catch {}
}

/** Never write the task, release an intent, launch, settle or remove a checkout.
 * The caller still owns the compare-and-swap on the task after this returns. */
export async function reconcileWriter(p: Project, q: Kept, t: KeptTask, mode: "inspect" | "recover",
  refresh?: () => Promise<void>, quota?: t3.Look): Promise<Report> {
  const ids = records(q, t)
  const evidence: Candidate[] = [...ids.values()]
  const blocked = (why: string): Report => ({ state: "blocked", why, evidence })
  const initial = stamp(p, q, t)
  function same() {
    const project = get("project", p.id), quest = get("quest", q.id), task = get("task", t.id)
    return !!project && !!quest && !!task && stamp(project, quest, task) === initial
  }
  const changed = "Worker assignment or task ownership changed."
  const recover = mode === "recover"
  if (p.id !== q.project || t.quest !== q.id || !same()) return blocked(changed)
  if (recover && recovering.has(t.id)) return blocked("Recovery already in progress.")
  if (recover) recovering.add(t.id)
  try {
    const prefix = `[Q${q.n}][T${t.n}]`
    const branch = new RegExp(`^ichor/q${q.n}-${t.n}-[a-z0-9]+$`)
    const hosts = all("server").filter(s => readableWorker(s, p))
    const checked: Checked[] = []
    // A completed result belongs to the normal reader. The exception is a
    // quota-only assistant message confirmed again on the same terminal turn.
    const matchesQuota = (d: Detail) => {
      const th = d.thread, last = d.messages?.at(-1)
      return t.run && quota?.state === "done" && limitHit(quota, limitModelOf(t.run)) &&
        (th.status === "completed" || th.status === "idle") && (!d.latestRun?.status || d.latestRun.status === "completed") &&
        !("activeRunId" in th && th.activeRunId != null) && !th.pendingApprovalCount && !th.pendingApprovalRequestIds?.length &&
        !th.pendingQuestionRequestIds?.length && !th.pendingRequests?.length &&
        th.runCount === quota.runCount && (!quota.updatedAt || th.updatedAt === quota.updatedAt) &&
        last?.role === "assistant" && last.runId === turnId(d) && last.text === quota.text
    }
    const terminal = (item: Candidate) => terminalRevision(p, { ...t, sleepCopy: undefined,
      parked: { thread: item.thread, branch: item.branch, from: item.server } }, true)
    let limited: Candidate | undefined, revision: string | undefined
    const releasing = (item: Candidate) => item.current && t.state === "running" &&
      t.providerRecovery?.token && t.providerRecovery.thread === item.thread &&
      t.providerRecovery.started === item.started && (limited === item || ["failed", "interrupted", "cancelled", "stopped"].includes(item.status))
    const inventories = new Map<Server, string>()
    const relevant = (row: t3.Listed) => ids.has(row.threadId) ||
      (row.title.startsWith(prefix) && !row.title.startsWith(prefix + "[CHECK]")) ||
      (q.threads?.includes(row.threadId) && !q.agents?.some(a => a.thread === row.threadId)) ||
      branch.test((row as t3.Listed & { branch?: string }).branch ?? "")
    const inventory = (rows: t3.Listed[]) => JSON.stringify(rows.filter(relevant)
      .map(r => [r.threadId, r.projectId, r.parentThreadId]).sort())
    async function unchangedInventory() {
      for (const [s, before] of inventories) {
        if (!same()) return false
        const rows = await t3.listThreads(s, p, 30_000, evidence.some(e => e.server === s.id))
        if (!rows || !same() || inventory(rows) !== before) return false
      }
      return true
    }
    const copy = t.state === "waiting" && t.parked?.verifyTerminal && t.run?.ended && t.parked.thread === t.run.thread &&
      t.parked.from === t.run.server && t.parked.branch === t.run.branch && sleepingCopy(p, t)
    for (const item of evidence) if (!hosts.some(s => s.id === item.server)) {
      if (!item.blocker && copy && item.thread === t.run!.thread && branch.test(item.branch) && !protectedElsewhere(p, q, t, item)) {
        item.active = false
        item.status = "asleep"
        item.saved = copy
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
        const d = await details(s, id), th = d?.thread
        if (!same()) return blocked(changed)
        let item = ids.get(id)
        if (!item || item.server !== s.id) {
          if (!item && th?.branch && !branch.test(th.branch) && !row?.title.startsWith(prefix)) continue
          item = { server: s.id, thread: id, started: Date.parse(th?.createdAt ?? "") || 0, branch: th?.branch ?? "",
            status: "unknown", ownership: "Unconfirmed candidate", blocker: "No matching task record on this worker." }
          evidence.push(item)
        }
        if (!d || !th || !row || !row.projectId || th.projectId !== row.projectId || !branch.test(item.branch) ||
            th.branch !== item.branch || !th.worktreePath?.startsWith("/") || row.parentThreadId ||
            row.status !== th.status || protectedElsewhere(p, q, t, item)) {
          item.blocker = "Thread, project, branch, checkout or retention identity is uncertain."
          continue
        }
        const count = th.runCount ?? 0
        const run = d.latestRun
        const runId = turnId(d)
        item.status = th.status
        item.active = th.status === "running"
        item.runId = runId
        if (!safeStatus(th, item.active, run?.status) || typeof runId !== "string" || !runId.trim() || !Number.isSafeInteger(count) || count < 1 ||
            (item.current && count !== (t.run?.seenCount ?? 0) + 1) ||
            (item.active && !item.current && (!item.obsolete || count !== 1 || th.settled || !item.started))) {
          item.blocker = "Current turn or safe stop cannot be verified."
          continue
        }
        if (item.current && quota) {
          if (!matchesQuota(d)) return blocked("The provider response changed or does not match the current turn.")
          revision = await terminal(item)
          if (!same() || !revision) return blocked("The quota-limited turn has not confirmed its end.")
          limited = item
        }
        const snapshot = await writerSnapshot(s, p.id, p.url, item.branch, th.worktreePath, "", !recover && (!item.current || !!releasing(item)) && !item.active)
        if (!same()) return blocked(changed)
        if (!snapshot || snapshot.changed === undefined) {
          item.blocker = "Cannot verify checkout and file versions."
          continue
        }
        item.saved = snapshot.saved
        checked.push({ item, server: s, projectId: row.projectId, work: th.worktreePath, count,
          fingerprint: snapshot.fingerprint, changed: snapshot.changed })
      }
    }
    const first = evidence.find(e => e.blocker)
    if (first) return blocked(first.blocker!)
    const began = q.events?.filter(e => e.what === "begun" && e.n === t.n) ?? []
    if (!hosts.length || (t.state === "running" && !t.run) || (t.tries > 0 && !evidence.length) ||
        began.some(e => !evidence.some(item => !e.server || item.server === e.server)))
      return blocked("No verifiable worker history.")
    const stale = checked.filter(c => !c.item.current || releasing(c.item))
    const live = stale.filter(c => c.item.active)
    const owner = checked.find(c => c.item.current && !releasing(c.item))
    if (new Set(evidence.map(item => item.branch)).size !== evidence.length)
      return blocked("Multiple attempts claim the same branch.")
    if (!recover) {
      if (checked.filter(c => c.changed).length > 1) return blocked("Divergent edits require reconciliation.")
      for (const c of stale) {
        if (c.item.active) c.item.blocker = "Another writer is still active."
        else if (!c.item.saved) c.item.blocker = "Earlier edits need verified preservation."
      }
      const unresolved = stale.find(c => c.item.blocker)
      if (unresolved) return { ...blocked(unresolved.item.blocker!), needsPreservation: !live.length && !owner }
    }
    if (recover && (p.archived || q.resuming || q.state !== "working" || live.length > 1 ||
        (live.length && (!owner?.item.active || t.state !== "running"))))
      return blocked("No unique superseding writer for recovery.")

    async function verify(c: Checked, stopped = false) {
      const { item, server, work } = c
      if (!same() || protectedElsewhere(p, q, t, item)) return false
      const d = await details(server, item.thread), th = d?.thread
      if (!same() || !d || !th || th.projectId !== c.projectId || th.branch !== item.branch || th.worktreePath !== work || th.runCount !== c.count ||
          turnId(d) !== item.runId || (limited === item && !matchesQuota(d)) ||
          (!stopped && th.status !== item.status)) return false
      if (!safeStatus(th, !stopped && !!item.active, d.latestRun?.status)) return false
      if (stopped) {
        item.active = false
        item.status = th.status
      }
      return true
    }
    async function preserve(c: Checked) {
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
      const next = await writerSnapshot(c.server, p.id, p.url, c.item.branch, c.work, "", !!c.item.saved)
      return same() && next?.fingerprint === c.fingerprint && (!c.item.saved || next.saved === c.item.saved)
    }
    if (recover) {
      if (refresh) await refresh()
      for (const c of checked) {
        if (owner === c && (!live.length || !c.changed)) continue
        if (!await verify(c) || !await preserve(c)) return blocked(c.item.blocker ?? changed)
      }
      if (checked.filter(c => c.changed).length > 1) return blocked("Divergent edits require reconciliation.")
    }
    if (recover) for (const c of live) {
      if (!owner || c.server.rented?.drain || !await unchangedInventory()) return blocked(changed)
      if (refresh) await refresh()
      for (const attempt of checked) if (!await unchangedFiles(attempt)) return blocked("Edits changed before stop.")
      if (!await verify(owner) || !await verify(c)) return blocked(changed)
      if (refresh) await refresh()
      if (!same() || protectedElsewhere(p, q, t, c.item) || protectedElsewhere(p, q, t, owner.item)) return blocked(changed)
      if (!await t3.interruptWriter(c.server, c.item.thread, c.item.runId!) || !await verify(c, true))
        return blocked("The exact turn has not confirmed its stop.")
      if (!await preserve(c)) return blocked(c.item.blocker ?? changed)
    }
    if (!await unchangedInventory()) return blocked(changed)
    if (refresh) await refresh()
    for (const c of checked) {
      if (owner !== c && !await unchangedFiles(c)) return blocked("Late edits need preservation.")
      if (!await verify(c)) return blocked(changed)
    }
    if (limited && (!same() || await terminal(limited) !== revision)) return blocked(changed)
    if (!same() || evidence.some(item => protectedElsewhere(p, q, t, item))) return blocked(changed)
    return owner ? { state: "owned", why: "The recorded task run owns this checkout.", evidence }
      : { state: "clear", why: "No outstanding writer among the verified attempts.", evidence }
  } catch {
    return blocked("Worker verification failed or timed out.")
  } finally {
    if (recover) recovering.delete(t.id)
  }
}
