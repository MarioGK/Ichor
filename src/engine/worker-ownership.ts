import { writerSnapshot } from "../park.ts"
import { worker } from "../server-role.ts"
import { all, get } from "../store.ts"
import * as t3 from "../t3.ts"
import { checkQuiet, collectStoreThreads } from "../threads.ts"
import type { Project, Server } from "../types.ts"
import type { Kept, KeptTask } from "./kept.ts"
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
type Report = {
  state: "owned" | "clear" | "blocked"
  why: string
  evidence: WriterEvidence[]
  stop?: "denied" | "unconfirmed"
  runId?: string
}
type Candidate = WriterEvidence & { obsolete?: boolean; current?: boolean }
type Checked = {
  item: Candidate
  server: Server
  projectId: string
  work: string
  fingerprint: string
  changed: boolean
  count: number
  updated: number
}
type Detail = t3.ThreadShown & {
  thread: { queuedMessageCount?: number; pendingMessageCount?: number; queuedMessages?: unknown[]; pendingMessages?: unknown[] }
  latestRun?: { runId?: string; status?: string }
}
const recovering = new Set<string>()
const awake = (s: Server, p: Project) => worker(s) && s.on && s.load?.online !== false &&
  (!s.rented || (s.rented.state === "awake" && s.rented.project === p.id))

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
    .map(s => [s.id, s.ssh, s.proxied, s.rented?.instance, awake(s, p)]).sort()
  return JSON.stringify([p.id, p.url, p.branch, p.archived, q.n, q.state, q.resuming, q.threads,
    q.agents?.filter(a => a.n === t.n).map(a => [a.thread, a.server, a.branch, a.role, a.started, a.ended, a.state]), q.lostTasks,
    attemptKey(q, t), t.quest, t.n, t.state, t.workerStart, t.run, t.parked, t.providerRecovery, hosts])
}

function protectedElsewhere(p: Project, q: Kept, t: KeptTask, item: Candidate) {
  const tasks = all("task") as KeptTask[]
  // Cleanup reserves even lost agents. Exclude only this attempt's own history
  // from the competing-claims lookup, leaving the stored cleanup evidence intact.
  const quests = all("quest").map(other => other.id !== q.id ? other : {
    ...other, agents: other.agents?.filter(a => {
      if (a.n !== t.n || a.role !== (t.role ?? "builder") || a.thread !== item.thread ||
          a.server !== item.server || a.branch !== item.branch) return true
      if (item.current && a.state === "running" && !a.ended) return false
      if (item.obsolete && a.state === "lost" && a.ended) return false
      return true
    }),
  })
  const index = collectStoreThreads({ projects: all("project"), quests, routines: all("routine"),
    tasks: tasks.map(other => other.id === t.id ? { ...other, run: undefined } : other) })
  const owner = index.threadQuestMap.get(item.thread)
  return (owner && owner.questId !== q.id) || index.blocked.has(item.thread) || index.activeRunIds.has(item.thread) ||
    index.godPresentIds.has(item.thread) || index.activeBranchesByProject.get(p.id)?.has(item.branch) ||
    index.unknownActiveBranchProjects.has(p.id) ||
    tasks.some(other => other.id !== t.id && (other.run?.thread === item.thread || other.parked?.thread === item.thread)) ||
    all("quest").some(other => other.id !== q.id && (other as Kept).threads?.includes(item.thread))
}

async function exactRun(s: Server, d: Detail) {
  const th = d.thread, active = th.status === "running"
  if (th.pendingRequestCount !== 0 || th.pendingApprovalCount || th.queuedMessageCount || th.pendingMessageCount ||
      [th.pendingRequests, th.pendingQuestionRequestIds, th.pendingApprovalRequestIds, th.queuedMessages, th.pendingMessages]
        .some(list => list != null && (!Array.isArray(list) || list.length)) ||
      !checkQuiet({ ...th, settled: false, status: active ? "completed" : th.status },
        { now: Date.now(), minAgeMs: -Infinity, minUpdatedMs: -Infinity, checkSnoozed: true }).ok) return
  if (active ? th.settled || !th.activeRunId : th.activeRunId !== null ||
      !["completed", "interrupted", "cancelled", "failed", "stopped"].includes(th.status)) return
  const id = active ? th.activeRunId : th.latestRunId ?? await t3.terminalWriter(s, th.threadId!, th.runCount!, th.status)
  if (typeof id !== "string" || !id.trim() || (th.latestRunId != null && th.latestRunId !== id)) return
  if (d.latestRun && (d.latestRun.runId !== id || d.latestRun.status !== th.status)) return
  // A queued user turn can already be visible before the thread status advances.
  const last = d.messages?.at(-1)
  if (last?.role === "user" && last.runId !== id) return
  return id
}

async function details(s: Server, id: string) {
  const r = await t3.cli(s, '"$T3" thread show "$ID" --messages 1 --json', { ID: id }, "", 20_000)
  if (!r.ok || r.lost) return
  try {
    const d = JSON.parse(r.out) as Detail
    if (!d.error && d.thread?.threadId === id) return d
  } catch {}
}

/** Never write the task, release an intent, launch, settle or remove a checkout.
 * The caller still owns the compare-and-swap on the task after this returns. */
export async function reconcileWriter(p: Project, q: Kept, t: KeptTask, mode: "inspect" | "recover",
  refresh?: () => Promise<void>): Promise<Report> {
  const ids = records(q, t)
  const evidence: Candidate[] = [...ids.values()]
  const claim: (KeptTask["providerRecovery"] & { runId?: string; stop?: string }) | undefined = t.providerRecovery
  const provider = !!claim && !!t.run && claim.thread === t.run.thread && claim.started === t.run.started
  let runId: string | undefined
  const blocked = (why: string): Report => ({ state: "blocked", why, evidence, runId })
  const initial = stamp(p, q, t)
  function same() {
    const project = get("project", p.id), quest = get("quest", q.id), task = get("task", t.id)
    return !!project && !!quest && !!task && stamp(project, quest, task) === initial
  }
  const changed = "Worker assignment or task ownership changed."
  const recover = mode === "recover" && !claim?.stop
  if (p.id !== q.project || t.quest !== q.id || !same()) return blocked(changed)
  if (claim && !provider) return blocked(changed)
  if (recover && recovering.has(t.id)) return blocked("Recovery already in progress.")
  if (recover) recovering.add(t.id)
  try {
    const prefix = `[Q${q.n}][T${t.n}]`
    const branch = new RegExp(`^ichor/q${q.n}-${t.n}-[a-z0-9]+$`)
    const hosts = all("server").filter(s => awake(s, p))
    const checked: Checked[] = []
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
    for (const item of evidence) if (!hosts.some(s => s.id === item.server))
      item.blocker = "Original worker is unavailable."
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
            row.status !== th.status || Date.parse(row.updatedAt) > Date.parse(th.updatedAt) ||
            ("activeRunId" in row && row.activeRunId !== th.activeRunId) ||
            ("latestRunId" in row && th.latestRunId != null && row.latestRunId !== th.latestRunId) ||
            protectedElsewhere(p, q, t, item)) {
          item.blocker = "Thread, project, branch, checkout or retention identity is uncertain."
          continue
        }
        const count = th.runCount ?? 0
        item.status = th.status
        item.active = th.status === "running"
        item.runId = await exactRun(s, d)
        if (!same()) return blocked(changed)
        const claimed = provider && item.thread === claim?.thread
        if (!item.runId || !Number.isSafeInteger(count) || count < 1 ||
            ((item.current || claimed) && count !== (t.run?.seenCount ?? 0) + 1) ||
            (claimed && claim?.runId !== undefined && claim.runId !== item.runId) ||
            (item.active && !item.current && (!item.obsolete || count !== 1 || th.settled || !item.started))) {
          item.blocker = "Current turn or safe stop cannot be verified."
          continue
        }
        if (item.current || claimed) runId = item.runId
        const verifySaved = !recover && (!item.current || provider) && !item.active
        const snapshot = await writerSnapshot(s, p.id, p.url, item.branch, th.worktreePath, "", verifySaved)
        if (!same()) return blocked(changed)
        if (!snapshot || snapshot.changed === undefined) {
          item.blocker = "Cannot verify checkout and file versions."
          continue
        }
        item.saved = snapshot.saved
        checked.push({ item, server: s, projectId: row.projectId, work: th.worktreePath, count, updated: Date.parse(th.updatedAt),
          fingerprint: snapshot.fingerprint, changed: snapshot.changed })
      }
    }
    const first = evidence.find(e => e.blocker)
    if (first) return blocked(first.blocker!)
    const began = q.events?.filter(e => e.what === "begun" && e.n === t.n) ?? []
    if (!hosts.length || (t.state === "running" && !t.run) || (t.tries > 0 && !evidence.length) ||
        began.some(e => !evidence.some(item => !e.server || item.server === e.server)))
      return blocked("No verifiable worker history.")
    const releasing = (c: Checked) => provider && c.item.current && !c.item.active
    const stale = checked.filter(c => !c.item.current || releasing(c))
    const live = stale.filter(c => c.item.active)
    const owner = checked.find(c => c.item.current && !releasing(c))
    if (new Set(checked.map(c => c.item.branch)).size !== checked.length)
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

    async function verify(c: Checked, stopped = false) {
      const { item, server, work } = c
      if (!same() || protectedElsewhere(p, q, t, item)) return false
      const d = await details(server, item.thread), th = d?.thread
      if (!same() || !d || !th || th.projectId !== c.projectId || th.branch !== item.branch || th.worktreePath !== work || th.runCount !== c.count ||
          Date.parse(th.updatedAt) < c.updated || (stopped && th.status === "running") ||
          (!stopped && th.status !== item.status)) return false
      if (await exactRun(server, d) !== item.runId || !same()) return false
      c.updated = Date.parse(th.updatedAt)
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
        if (c === owner && ((!live.length && !provider) || !c.changed)) continue
        if (!await verify(c) || !await preserve(c)) return blocked(c.item.blocker ?? changed)
      }
      if (checked.filter(c => c.changed).length > 1) return blocked("Divergent edits require reconciliation.")
    }
    if (recover) for (const c of live) {
      if (!owner || !await unchangedInventory()) return blocked(changed)
      if (refresh) await refresh()
      for (const attempt of checked) if (!await unchangedFiles(attempt)) return blocked("Edits changed before stop.")
      if (!await verify(owner) || !await verify(c)) return blocked(changed)
      if (refresh) await refresh()
      if (!same() || protectedElsewhere(p, q, t, c.item) || protectedElsewhere(p, q, t, owner.item)) return blocked(changed)
      const stop = await t3.interruptWriter(c.server, c.item.thread, c.item.runId!)
      const terminal = await verify(c, true)
      if (stop.state === "denied" || !terminal) {
        const denied = stop.state === "denied"
        const why = denied ? "Interruption denied. " + stop.reason : "The exact turn has not confirmed its stop."
        // The durable provider claim belongs to the current task. The interrupted
        // orphan retains its own run ID in evidence, even when both are live.
        return { ...blocked(why), stop: denied ? "denied" : "unconfirmed", runId: provider ? runId : c.item.runId }
      }
      if (!await preserve(c)) return blocked(c.item.blocker ?? changed)
    }
    if (!await unchangedInventory()) return blocked(changed)
    if (refresh) await refresh()
    for (const c of checked) {
      if (c !== owner && !await unchangedFiles(c)) return blocked("Late edits need preservation.")
      if (!await verify(c)) return blocked(changed)
    }
    if (!same() || checked.some(c => protectedElsewhere(p, q, t, c.item))) return blocked(changed)
    return owner ? { state: "owned", why: "The recorded task run owns this checkout.", evidence, runId }
      : { state: "clear", why: "No outstanding writer among the verified attempts.", evidence, runId }
  } catch {
    return blocked("Worker verification failed or timed out.")
  } finally {
    if (recover) recovering.delete(t.id)
  }
}
