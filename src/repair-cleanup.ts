import { readQuestInventory } from "./quest-thread-inventory.ts"
import { repoTarget } from "./repos.ts"
import { hide } from "./secret.ts"
import { all, get } from "./store.ts"
import * as t3 from "./t3.ts"
import { settleQuestThread } from "./thread-pending.ts"
import { checkSavedThread } from "./thread-safety.ts"
import { checkQuiet, hasLiveDescendant, type StoreThreads } from "./threads.ts"
import type { Project, Quest, Server } from "./types.ts"
import { retainedWork } from "./worker-backup.ts"

export type Repair = NonNullable<ReturnType<StoreThreads["repairReuses"]["get"]>>

async function inspect(s: Server, rows: t3.Listed[], proof: Repair, n: number) {
  const { thread, branch } = proof
  const row = rows.find(t => t?.threadId === thread)
  const original = branch.split("-")[1]
  if (!row?.projectId?.trim() || row.parentThreadId ||
      (!row.title.startsWith(`[Q${n}][T${original}][BUILDER]`) && !row.title.startsWith(`[Q${n}][T${original}][REPAIR]`)) ||
      new Set(rows.map(t => t?.threadId)).size !== rows.length ||
      rows.some(t => !t?.threadId?.trim() || t.projectId !== row.projectId || typeof t.title !== "string" ||
        (t !== row && "branch" in t && t.branch === branch))) return
  const info = await t3.threadInfo(s, thread, true).catch(() => undefined)
  if (!info) return null
  if (!info.ok) return info.unavailable ? null : undefined
  const shown = info.thread, path = shown.worktreePath
  if (shown.threadId !== thread || shown.projectId !== row.projectId || shown.title !== row.title ||
      shown.branch !== branch || !path?.startsWith("/") || shown.status !== row.status ||
      typeof shown.settled !== "boolean" || shown.settled !== row.settled || shown.updatedAt !== row.updatedAt ||
      (shown.createdAt && shown.createdAt !== row.createdAt) || ("branch" in row && row.branch !== branch) ||
      ("runCount" in row && row.runCount !== shown.runCount) || ("parentThreadId" in shown && shown.parentThreadId) ||
      ("worktreePath" in row && row.worktreePath !== path) || ("latestRunId" in row && row.latestRunId !== shown.latestRunId) ||
      rows.some(t => t !== row && "worktreePath" in t && t.worktreePath === path)) return
  for (const t of [row, shown]) {
    if (!["completed", "idle"].includes(t.status) || !t3.endedWorker(t) || t3.pendingTurn(t) ||
        ("activeRunId" in t && t.activeRunId != null) ||
        !checkQuiet({ ...t, createdAt: t.createdAt ?? row.createdAt, settled: false }, { now: Date.now(), minAgeMs: 0, minUpdatedMs: 0, checkSnoozed: true }).ok) return
  }
  const identity = JSON.stringify([row.projectId, row.title, row.createdAt, row.updatedAt, row.status,
    row.settled, path, shown.latestRunId, shown.runCount])
  return { identity, path, row, rows }
}

export type RepairOutcome = { kind: "cleared"; path: string } | { kind: "held" } | { kind: "deferred" }
const held = { kind: "held" } as const
const deferred = { kind: "deferred" } as const

/** Caller holds the physical thread guard until the exact checkout has been handled. */
export async function cleanRepair(s: Server, p: Project, q: Quest, proof: Repair, rows: t3.Listed[],
  snapshot: () => StoreThreads, current: () => boolean, clean: (path: string, valid: () => boolean) => Promise<boolean | undefined>): Promise<RepairOutcome> {
  const { thread, branch } = proof
  const valid = (view: Awaited<ReturnType<typeof inspect>>, ownIntent?: object) => {
    const project = get("project", p.id), worker = get("server", s.id), quest = get("quest", q.id)
    if (!project || project.archived || project.url !== p.url || project.branch !== p.branch ||
        !worker?.on || worker.rented || worker.ssh !== s.ssh || worker.agent?.joined !== s.agent?.joined ||
        worker.agent?.revoked || worker.load?.online === false || (quest?.state !== "delivered" && quest?.state !== "stopped") ||
        quest.project !== p.id || quest.n !== q.n || quest.ended !== q.ended ||
        quest.undo?.state === "taking" || quest.undo?.state === "bringing" ||
        !view || !current() || proof.server !== s.id || proof.quest !== q.id || proof.project !== p.id ||
        !get("schedule", "threads")?.on || get("schedule", "threads")?.keep?.includes(thread)) return false
    const snap = snapshot(), claim = snap.claims.get(thread), held = retainedWork(quest)
    return snap.repairReuses.get(thread)?.receipt === proof.receipt &&
      claim?.server === s.id && claim.branch === branch && claim.project === p.id && claim.quest === q.id &&
      !snap.activeRunIds.has(thread) && !snap.blocked.has(thread) && !snap.godPresentIds.has(thread) &&
      !snap.unknownActiveBranchProjects.has(p.id) && !snap.activeBranchesByProject.get(p.id)?.has(branch) &&
      !held.threads.has(thread) && !held.branches.has(branch) && !held.titles.has(view.row.title) &&
      !snap.pendingTitles.get(p.id)?.has(view.row.title) &&
      !all("routine").some(r => r.pendingThread?.thread === thread ||
        r.lifecyclePending?.some(item => item.thread === thread && item !== ownIntent)) &&
      !hasLiveDescendant(thread, view.rows, snap, Date.now(), { questId: q.id })
  }
  if (!current()) return deferred
  const before = await inspect(s, rows, proof, q.n)
  if (before === null) return deferred
  if (!before || !valid(before) || !proof.commits.length) return held
  const gitId = proof.repo ? repoTarget(p, proof.repo).id : p.id
  for (const commit of new Set(proof.commits)) {
    const saved = await checkSavedThread(s, gitId, branch, before.path, commit)
    if (!saved.ok) return saved.deferred ? deferred : held
    if (!valid(before)) return held
  }
  const fresh = await readQuestInventory(s, p, "fresh", proof.repo)
  if (!fresh) return deferred
  const after = await inspect(s, fresh, proof, q.n)
  if (after === null) return deferred
  if (!after || after.identity !== before.identity || !valid(after)) return held
  // An uncertain mutation spends the attempt. A confirmed settlement has
  // its own receipt, so folder contention can defer without settling twice.
  if (!after.row.settled) {
    const item = { server: s.id, thread, title: hide(after.row.title).slice(0, 120) }
    if (!(await settleQuestThread(item, () => valid(after, item))).ok) return held
  }
  if (!valid(after)) return held
  const removed = await clean(after.path, () => valid(after))
  if (removed === undefined) return deferred
  return removed ? { kind: "cleared", path: after.path } : held
}
