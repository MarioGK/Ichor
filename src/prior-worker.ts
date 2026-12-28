/** Confirm that every same-title thread is accounted for or predates this wish. */
import { all, get } from "./store.ts"
import { settledHistory } from "./engine/settled-history.ts"
import type { KeptTask } from "./engine/kept.ts"
import type { Listed, ThreadShown } from "./t3.ts"
import type { Project, Quest } from "./types.ts"

type Identity = { title: string; branch: string; questId?: string; key?: string }

function questFor(p: Project, x: Identity) {
  // New starts carry the quest ID directly. Durable attempts carry it in attemptKey.
  let id = x.questId
  if (!id && x.key) {
    try {
      const key = JSON.parse(x.key)
      if (Array.isArray(key) && key[0] === p.id && typeof key[1] === "string") id = key[1]
    } catch { return }
  }
  const q = id && get("quest", id) as (Quest & { threads?: string[] }) | undefined
  return q && q.project === p.id ? q : undefined
}

function earlierBranch(n: number, wanted: string, prior?: string | null) {
  const prefix = `ichor/q${n}-`
  if (!prior || prior === wanted || !prior.startsWith(prefix) || !wanted.startsWith(prefix)) return false
  const a = /^(plan|\d+)-([a-z0-9]+)$/.exec(wanted.slice(prefix.length))
  const b = /^(plan|\d+)-([a-z0-9]+)$/.exec(prior.slice(prefix.length))
  return !!a && !!b && a[1] === b[1] && (a[1] !== "plan" || Number(b[2]) < Number(a[2]))
}

const empty = (x: unknown) => x === 0 || (Array.isArray(x) && x.length === 0)

/** An incomplete or running candidate still needs normal reconciliation. */
export async function onlyEarlierWorkers(p: Project, x: Identity, list: Listed[],
  inspect: (id: string) => Promise<ThreadShown | undefined>) {
  const rows = list.filter(row => row?.title === x.title)
  if (!rows.length || rows.length > 16) return false
  const q = questFor(p, x), project = rows[0]?.projectId
  if (!q || !Array.isArray(q.threads) || !project || typeof project !== "string" ||
      list.some(row => !row || row.projectId !== project || !row.threadId || typeof row.threadId !== "string" ||
        typeof row.title !== "string" || !row.status || typeof row.status !== "string" || typeof row.settled !== "boolean") ||
      new Set(list.map(row => row.threadId)).size !== list.length) return false
  for (const row of rows) {
    if (row.status !== "completed" || row.waitingForInput !== false ||
        row.blockedOnThreadWait !== false || !empty(row.pendingBackgroundTasks)) return false
    const details = await inspect(row.threadId), t = details?.thread
    if (!t || t.title !== x.title || t.threadId !== row.threadId || t.projectId !== project || t.settled !== row.settled ||
        t.status !== "completed" || !("activeRunId" in t) || t.activeRunId !== null || t.pendingRequestCount !== 0 ||
        t.waitingForInput || t.blockedOnThreadWait || (t.pendingBackgroundTasks != null && !empty(t.pendingBackgroundTasks)) ||
        t.pendingApprovalCount || t.pendingApprovalRequestIds?.length || t.pendingQuestionRequestIds?.length || t.pendingRequests?.length ||
        ("branch" in row && row.branch !== t.branch) || !earlierBranch(q.n, x.branch, t.branch)) return false
    if (!row.settled) {
      if (!q.threads.includes(row.threadId)) return false
      continue
    }
    // A settled thread already verified above as completed with no active run,
    // pending requests, or background tasks on an earlier branch of this quest.
    const id = row.threadId
    const claimed = q.threads.includes(id)
    const tasks = (all("task") as KeptTask[]).filter(a => a.quest === q.id)
    const endedAgent = q.agents?.some(a => a.thread === id && a.state !== "running" && !!a.ended && (!a.branch || a.branch === t.branch))
    const endedTask = q.lostTasks?.some(a => a.run?.thread === id && !!a.run.ended && (!a.run.branch || a.run.branch === t.branch)) ||
      tasks.some(a => (a.run?.thread === id && !!a.run.ended && (!a.run.branch || a.run.branch === t.branch)) ||
        (a.parked?.thread === id && (!a.parked.branch || a.parked.branch === t.branch)))
    const liveClaim = q.leader?.thread === id || q.leader?.branch === t.branch ||
      q.judge?.thread === id || q.judge?.branch === t.branch ||
      q.agents?.some(a => (a.thread === id || a.branch === t.branch) && (a.state === "running" || !a.ended)) ||
      q.lostTasks?.some(a => (a.run?.thread === id || a.run?.branch === t.branch) && !a.run?.ended) ||
      tasks.some(a => (a.run?.thread === id || a.run?.branch === t.branch) && !a.run?.ended)
    const before = Math.min(q.at, q.wished ?? q.at)
    const made = Date.parse(row.createdAt ?? t.createdAt ?? "")
    const settledDuringQuest = Number.isFinite(made) && made >= before &&
      (!row.createdAt || !t.createdAt || row.createdAt === t.createdAt) &&
      (!row.settledAt || !t.settledAt || row.settledAt === t.settledAt)
    if (claimed && !liveClaim && (endedAgent || endedTask || settledDuringQuest)) {
      if (t.queuedMessageCount || t.pendingMessageCount || t.queuedMessages?.length || t.pendingMessages?.length) return false
      continue
    }
    // After a reset a different wish can reuse a task number and title.
    // Require agreement through the last run and no claim by this quest.
    if (claimed || q.agents?.some(a => a.thread === id || a.branch === t.branch) ||
        q.lostTasks?.some(a => a.run?.thread === id || a.run?.branch === t.branch) ||
        tasks.some(a => a.run?.thread === id || a.run?.branch === t.branch ||
          a.parked?.thread === id || a.parked?.branch === t.branch) ||
        !Number.isSafeInteger(t.runCount) || t.runCount! < 1 || !t.latestRunId?.endsWith(`:ordinal:${t.runCount}`) ||
        t.queuedMessageCount || t.pendingMessageCount || t.queuedMessages?.length || t.pendingMessages?.length ||
        !settledHistory(row, details, before)) return false
  }
  return true
}
