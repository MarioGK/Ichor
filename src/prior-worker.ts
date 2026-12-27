/** Confirm that every same-title thread is already accounted for by this quest. */
import { get } from "./store.ts"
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
  inspect: (id: string) => Promise<ThreadShown["thread"] | undefined>) {
  const rows = list.filter(row => row?.title === x.title)
  if (!rows.length || rows.length > 16) return false
  const q = questFor(p, x), project = rows[0]?.projectId
  if (!q || !Array.isArray(q.threads) || !project || typeof project !== "string" ||
      list.some(row => !row || row.projectId !== project || !row.threadId || typeof row.threadId !== "string" ||
        typeof row.title !== "string" || !row.status || typeof row.status !== "string" || typeof row.settled !== "boolean") ||
      new Set(list.map(row => row.threadId)).size !== list.length) return false
  for (const row of rows) {
    if (row.settled !== false || !q.threads.includes(row.threadId) || row.status !== "completed" || row.waitingForInput !== false ||
        row.blockedOnThreadWait !== false || !empty(row.pendingBackgroundTasks)) return false
    const t = await inspect(row.threadId)
    if (!t || t.title !== x.title || t.threadId !== row.threadId || t.projectId !== project || t.settled !== false ||
        t.status !== "completed" || !("activeRunId" in t) || t.activeRunId !== null || t.pendingRequestCount !== 0 ||
        t.waitingForInput || t.blockedOnThreadWait || (t.pendingBackgroundTasks != null && !empty(t.pendingBackgroundTasks)) ||
        t.pendingApprovalCount || t.pendingApprovalRequestIds?.length || t.pendingQuestionRequestIds?.length || t.pendingRequests?.length ||
        ("branch" in row && row.branch !== t.branch) || !earlierBranch(q.n, x.branch, t.branch)) return false
  }
  return true
}
