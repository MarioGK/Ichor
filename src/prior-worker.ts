/** Confirm that every same-title thread is accounted for or predates this wish. */
import { all, get } from "./store.ts"
import { openQuestionForThread, unsentAnswerForThread } from "./ask.ts"
import { unsentCorrectionForThread } from "./answer-delivery.ts"
import { sending } from "./thread-sending.ts"
import { settledHistory } from "./engine/settled-history.ts"
import { lookupReceipt } from "./engine/legacy-start.ts"
import { sameGitObjectFormat } from "./git-object-format.ts"
import type { Kept, KeptTask } from "./engine/kept.ts"
import type { Listed, ThreadShown } from "./t3.ts"
import type { Project, Quest } from "./types.ts"

type Identity = { title: string; branch: string; questId?: string; key?: string; phase?: string; token?: string }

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

// T3 can omit these fields in either view. A reported queue must be empty.
function noMessages(record: object) {
  const r = record as Record<string, unknown>
  return ["queuedMessageCount", "pendingMessageCount"].every(k => !(k in r) || r[k] === 0) &&
    ["queuedMessages", "pendingMessages"].every(k => !(k in r) || (Array.isArray(r[k]) && !r[k].length))
}

/** A failed provider turn can share the title of an unsent replacement.
 * This exception can clear only an empty lookup. It never adopts a failed
 * writer, releases a submission, or grants permission to use the saved files.
 * Pickup will verify the worker, checkout and saved revision all over again. */
function failedPreflight(q: Kept, x: Identity, row: Listed, details: ThreadShown, server?: string) {
  const d = details.thread, id = row.threadId
  if (!server || x.phase !== "lookup" || !x.key || !x.token || q.state !== "working" || q.resuming || q.wait?.owner ||
      row.parentThreadId || d.parentThreadId || row.settled || row.activeRunId != null || d.status !== "failed" ||
      q.threads?.filter(thread => thread === id).length !== 1 || !noMessages(row) || !noMessages(d) ||
      sending.has(id) || openQuestionForThread(q, id) || unsentAnswerForThread(q, id) || unsentCorrectionForThread(q, id)) return false
  const owners = (all("task") as KeptTask[]).filter(t => t.run?.thread === id || t.parked?.thread === id ||
    t.providerRecovery?.thread === id || t.check?.thread === id || t.workerStart?.branch === x.branch && t.quest === q.id)
  const t = owners[0], r = t?.run, claim = t?.providerRecovery, intent = t?.workerStart
  if (owners.length !== 1 || !t || t.quest !== q.id || t.state !== "waiting" || !t.tries || t.collisionRetry ||
      !intent || intent.phase !== "lookup" || intent.key !== x.key || intent.token !== x.token || intent.server !== server ||
      intent.title !== x.title || intent.branch !== x.branch || intent.base !== "origin/" + x.branch + "-parked" ||
      !intent.origin || intent.lookupReceipt !== lookupReceipt(intent) || !x.branch.startsWith("ichor/q" + q.n + "-" + t.n + "-") ||
      !r?.ended || r.started > r.ended || r.thread !== id || r.server !== server || r.branch !== d.branch ||
      r.toolAsking || r.asked?.state === "sending" || r.turn || t.parked?.thread !== id || t.parked.branch !== d.branch ||
      (t.parked.from && t.parked.from !== server) || t.parked.unsentRepair ||
      !claim?.token || claim.phase !== "waiting" || claim.stop || claim.why || claim.thread !== id || claim.started !== r.started ||
      claim.server !== server || claim.branch !== r.branch || !claim.saved || !sameGitObjectFormat(claim.saved) ||
      /^0+$/.test(claim.saved) || (t.parked.snapshot && claim.saved !== t.parked.snapshot)) return false
  const prior = q.agents?.filter(a => a.thread === id || a.branch === d.branch)
  const agent = prior?.[0]
  if (prior?.length !== 1 || !agent || agent.thread !== id || agent.n !== t.n || agent.role !== (t.role ?? "builder") ||
      agent.state !== "done" || agent.server !== server || agent.branch !== r.branch || agent.started !== r.started ||
      agent.ended !== r.ended || agent.model !== r.model || agent.repo !== r.repo) return false
  // A creation time is optional, but cannot contradict the other view or the recorded start.
  const created = row.createdAt === undefined ? d.createdAt : row.createdAt
  if (created !== undefined && (typeof created !== "string" || !(Date.parse(created) <= r.started) ||
      (d.createdAt !== undefined && d.createdAt !== created))) return false
  const count = (r.seenCount ?? 0) + 1, run = claim.runId
  return !!run && Number.isSafeInteger(count) && count > 0 && d.runCount === count &&
    run === "run:thread:" + encodeURIComponent(id) + ":ordinal:" + count && d.latestRunId === run &&
    ("latestRunId" in row && row.latestRunId === run) && row.updatedAt === d.updatedAt &&
    r.started <= Date.parse(d.updatedAt) && Date.parse(d.updatedAt) <= r.ended &&
    details.messages?.at(-1)?.runId === run && (!details.latestRun ||
      (details.latestRun.runId === run && details.latestRun.status === "failed"))
}

/** An incomplete or running candidate still needs normal reconciliation. */
export async function onlyEarlierWorkers(p: Project, x: Identity, list: Listed[],
  inspect: (id: string) => Promise<ThreadShown | undefined>, server?: string) {
  const rows = list.filter(row => row?.title === x.title)
  if (!rows.length || rows.length > 16) return false
  const q = questFor(p, x), project = rows[0]?.projectId
  if (!q || !Array.isArray(q.threads) || !project || typeof project !== "string" ||
      list.some(row => !row || row.projectId !== project || !row.threadId || typeof row.threadId !== "string" ||
        typeof row.title !== "string" || !row.status || typeof row.status !== "string" || typeof row.settled !== "boolean") ||
      new Set(list.map(row => row.threadId)).size !== list.length) return false
  for (const row of rows) {
    const failed = row.status === "failed" && x.phase === "lookup"
    if ((!failed && row.status !== "completed") || row.waitingForInput !== false ||
        row.blockedOnThreadWait !== false || !empty(row.pendingBackgroundTasks)) return false
    const details = await inspect(row.threadId), t = details?.thread
    if (!t || t.title !== x.title || t.threadId !== row.threadId || t.projectId !== project || t.settled !== row.settled ||
        t.status !== row.status || !("activeRunId" in t) || t.activeRunId !== null || t.pendingRequestCount !== 0 ||
        t.waitingForInput || t.blockedOnThreadWait || (t.pendingBackgroundTasks != null && !empty(t.pendingBackgroundTasks)) ||
        t.pendingApprovalCount || t.pendingApprovalRequestIds?.length || t.pendingQuestionRequestIds?.length || t.pendingRequests?.length ||
        ("branch" in row && row.branch !== t.branch) || !earlierBranch(q.n, x.branch, t.branch)) return false
    if (failed) {
      if (!failedPreflight(q, x, row, details, server)) return false
      continue
    }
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
