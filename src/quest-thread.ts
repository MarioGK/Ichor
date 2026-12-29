/** Open quests only release a thread. The checkout remains available for repairs. */
import { readQuestInventory } from "./quest-thread-inventory.ts"
import { questSnapshot } from "./quest-thread-snapshot.ts"
import { isMultiRepo, projectRepos, repoTarget, type WorkspaceRepo } from "./repos.ts"
import { hide } from "./secret.ts"
import { automationPaused, get, manualOnly } from "./store.ts"
import * as t3 from "./t3.ts"
import { settleQuestThread, withQuestThread } from "./thread-pending.ts"
import {
  checkQuiet, chooseIchorThread, hasLiveDescendant, mergeListAndShow,
  poolLimit, protectedGodIds, type StoreThreads,
} from "./threads.ts"
import type { Project, Server } from "./types.ts"

function enabled() {
  return !automationPaused && !manualOnly && get("schedule", "threads")?.on
}

function allowsFailedStatus(receipt?: string) {
  return !!receipt && (receipt.startsWith('["superseded","failed",') || receipt.startsWith('["superseded","stopped",'))
}

function statusOk(status: string, allowFailed: boolean) {
  return allowFailed || status === "completed" || status === "idle"
}

function indexRows(rows: readonly t3.Listed[]) {
  const byId = new Map<string, t3.Listed>()
  let workspace: string | undefined
  for (const row of rows) {
    if (!row || typeof row.threadId !== "string" || !row.threadId.trim() || byId.has(row.threadId) ||
        typeof row.title !== "string" || !row.projectId || (workspace && workspace !== row.projectId)) return
    workspace = row.projectId
    byId.set(row.threadId, row)
  }
  return byId
}

function sameBranchConflict(rows: readonly t3.Listed[], id: string, branch: string) {
  return rows.some(other => other.threadId !== id && "branch" in other && other.branch === branch &&
    (!other.settled || other.pinned || other.snoozed || !t3.endedWorker(other) || t3.pendingTurn(other) ||
      ("activeRunId" in other && other.activeRunId != null)))
}

async function inspect(s: Server, p: Project, id: string, branch: string, listed?: t3.Listed[], repo?: string, allowFailed = false, onSettled?: () => void) {
  const rows = listed ?? await readQuestInventory(s, p, "fresh", repo)
  if (!rows) return
  const byId = indexRows(rows)
  if (!byId) return
  const row = byId.get(id)
  if (!row || row.parentThreadId || row.readOnly || row.movedTo != null) return
  if (row.settled) { onSettled?.(); return }
  if (("branch" in row && row.branch !== branch) || sameBranchConflict(rows, id, branch)) return
  const rowReady = statusOk(row.status, allowFailed) && t3.endedWorker(row) && !t3.pendingTurn(row) &&
    !("activeRunId" in row && row.activeRunId != null)
  if (!rowReady) {
    // Only allow a stale preliminary list to proceed to live threadInfo when the solely
    // stale signal is an in-progress run status/activeRunId (never pinned/snoozed/waiting/subagents).
    const staleRunningOnly = !!listed && !row.pinned && !row.snoozed && !row.waitingForInput &&
      !row.blockedOnThreadWait && !t3.pendingTurn(row) &&
      (row.pendingBackgroundTasks == null || row.pendingBackgroundTasks === 0 ||
        (Array.isArray(row.pendingBackgroundTasks) && !row.pendingBackgroundTasks.length)) &&
      (!statusOk(row.status, allowFailed) || ("activeRunId" in row && row.activeRunId != null))
    if (!staleRunningOnly) return
  }
  const info = await t3.threadInfo(s, id, true)
  if (!info.ok) return
  const shown = info.thread
  if (shown.threadId !== id || shown.parentThreadId || shown.projectId !== row.projectId || shown.title !== row.title ||
      shown.branch !== branch || shown.readOnly || shown.movedTo != null) return
  if (shown.settled) { onSettled?.(); return }
  if (!statusOk(shown.status, allowFailed) ||
      shown.activeRunId !== null || !t3.endedWorker(shown) || t3.pendingTurn(shown) ||
      (shown.createdAt && row.createdAt && shown.createdAt !== row.createdAt)) return
  const matchesShown = (r: t3.Listed) =>
    r.projectId === shown.projectId && r.title === shown.title &&
    (!("branch" in r) || r.branch === branch) &&
    r.status === shown.status && r.updatedAt === shown.updatedAt &&
    (!("latestRunId" in r) || r.latestRunId === shown.latestRunId) &&
    (!("runCount" in r) || r.runCount === shown.runCount) &&
    (!("worktreePath" in r) || r.worktreePath === shown.worktreePath) &&
    (!shown.createdAt || !r.createdAt || shown.createdAt === r.createdAt) &&
    !r.parentThreadId && !r.settled && statusOk(r.status, allowFailed) &&
    t3.endedWorker(r) && !t3.pendingTurn(r) && !("activeRunId" in r && r.activeRunId != null) &&
    checkQuiet(mergeListAndShow(r, shown), {
      now: Date.now(), minAgeMs: 0, minUpdatedMs: 0, checkSnoozed: true,
    }).ok
  if (matchesShown(row)) return { row, rows, byId }
  // A preliminary or coalesced initial inventory can lag a just-completed turn.
  // Refresh once when live threadInfo itself is completely quiet and eligible.
  if (!listed || !checkQuiet(shown, {
    now: Date.now(), minAgeMs: 0, minUpdatedMs: 0, checkSnoozed: true,
  }).ok) return
  const freshRows = await readQuestInventory(s, p, "fresh", repo)
  if (!freshRows) return
  const freshById = indexRows(freshRows)
  const freshRow = freshById?.get(id)
  if (!freshById || !freshRow || sameBranchConflict(freshRows, id, branch) || !matchesShown(freshRow)) return
  return { row: freshRow, rows: freshRows, byId: freshById }
}

async function release(questId: string, id: string, initial: StoreThreads, snapshotNow: () => StoreThreads, p: Project, s: Server, listed?: t3.Listed[], repo?: string, onAlreadySettled?: (server: string, thread: string, ended: number) => void) {
  const lifecycle = { questId }
  const proof = initial.completions.get(id)!
  const claim = initial.claims.get(id)!
  const resolvedRepo = repo ?? proof.repo ?? claim.repo
  const beforeTarget = repoTarget(p, resolvedRepo)
  const current = (snap: StoreThreads) => {
    const project = get("project", p.id), server = get("server", s.id)
    const nowTarget = project && repoTarget(project, resolvedRepo)
    return enabled() && project && !project.archived && project.url === p.url && project.branch === p.branch &&
      nowTarget?.id === beforeTarget.id && nowTarget.url === beforeTarget.url && nowTarget.branch === beforeTarget.branch &&
      server?.on && !server.rented && !server.agent?.revoked && server.agent?.joined === s.agent?.joined &&
      server.load?.online !== false && server.ssh === s.ssh &&
      !get("schedule", "threads")?.keep?.includes(id) &&
      !snap.blocked.has(id) && !snap.activeRunIds.has(id) && !snap.unknownActiveBranchProjects.has(p.id) &&
      JSON.stringify(snap.claims.get(id)) === JSON.stringify(claim) &&
      JSON.stringify(snap.completions.get(id)) === JSON.stringify(proof)
  }
  await withQuestThread(s.id, id, async () => {
    if (!current(snapshotNow())) return
    const before = await inspect(s, p, id, proof.branch, listed, resolvedRepo, allowsFailedStatus(proof.receipt), () => onAlreadySettled?.(s.id, id, proof.ended))
    if (!before) return
    const valid = (view: NonNullable<typeof before>) => {
      const snapshot = snapshotNow()
      const now = Date.now()
      if (!current(snapshot) || hasLiveDescendant(id, view.rows, snapshot, now, lifecycle)) return false
      const decision = chooseIchorThread(view.row, {
        lifecycle, now, project: p, snapshot, byId: view.byId, branches: new Map([[id, proof.branch]]),
        godProtected: protectedGodIds(p, view.rows), keepIds: new Set(get("schedule", "threads")?.keep),
      })
      return decision.action === "settle" && decision.category === "open-quest"
    }
    if (!valid(before)) return
    await settleQuestThread({ server: s.id, thread: id, title: hide(before.row.title).slice(0, 120) }, () => valid(before))
  })
}

export async function settleFinishedQuestThreads(
  questId: string,
  snapshotNow = questSnapshot(questId),
  onAlreadySettled?: (server: string, thread: string, ended: number) => void,
): Promise<void> {
  const q = get("quest", questId)
  const p = q && get("project", q.project)
  if (!enabled() || !p || p.archived) return
  const initial = snapshotNow()
  const keep = new Set(get("schedule", "threads")?.keep ?? [])
  // Group by physical host so sibling threads share one preliminary inventory
  // per server before settling concurrently.
  const hosts = new Map<string, { id: string; server: Server; repo?: string }[]>()
  for (const [id, proof] of initial.completions) {
    const claim = initial.claims.get(id)
    if (claim?.quest !== questId || claim.project !== p.id || !claim.server || claim.branch !== proof.branch ||
        initial.blocked.has(id) || initial.activeRunIds.has(id) || keep.has(id)) continue
    const server = get("server", claim.server)
    if (!server?.on || server.rented || server.agent?.revoked || server.load?.online === false) continue
    const key = server.ssh ?? "@local"
    const members = hosts.get(key) ?? []
    const repo = proof.repo ?? claim.repo ?? q.agents?.find(a => a.thread === id)?.repo
    members.push({ id, server, repo })
    hosts.set(key, members)
  }
  await poolLimit([...hosts.values()], 4, async members => {
    const inventories = new Map<string, t3.Listed[] | undefined>()
    const loadInventory = async (server: Server, repo?: string | WorkspaceRepo) => {
      const invKey = `${server.id}\0${repo ? repoTarget(p, repo).id : p.id}`
      if (!inventories.has(invKey)) {
        try { inventories.set(invKey, await readQuestInventory(server, p, "initial", repo)) }
        catch { inventories.set(invKey, undefined) }
      }
      return inventories.get(invKey)
    }
    const uniqueTargets = new Map<string, { server: Server; repo?: string }>()
    for (const { server, repo } of members) {
      const invKey = `${server.id}\0${repo ? repoTarget(p, repo).id : p.id}`
      if (!uniqueTargets.has(invKey)) uniqueTargets.set(invKey, { server, repo })
    }
    await poolLimit([...uniqueTargets.values()], 4, async ({ server, repo }) => {
      if (!enabled()) return
      await loadInventory(server, repo)
    })
    await poolLimit(members, 4, async ({ id, server, repo }) => {
      try {
        if (!enabled()) return
        let resolvedRepo = repo
        let listed = inventories.get(`${server.id}\0${repo ? repoTarget(p, repo).id : p.id}`)
        if (listed && !listed.some(row => row?.threadId === id) && !resolvedRepo && isMultiRepo(p)) {
          for (const extra of projectRepos(p)) {
            if (extra.primary || !enabled()) continue
            const extraList = await loadInventory(server, extra)
            if (extraList?.some(row => row?.threadId === id)) {
              listed = extraList
              resolvedRepo = extra.id
              break
            }
          }
        }
        const match = listed?.find(row => row?.threadId === id)
        if (!match) return
        if (match.settled) {
          if (!match.parentThreadId && !match.readOnly && match.movedTo == null) {
            onAlreadySettled?.(server.id, id, initial.completions.get(id)!.ended)
          }
          return
        }
        await release(questId, id, initial, snapshotNow, p, server, listed, resolvedRepo, onAlreadySettled)
      } catch (e) { console.warn("Could not verify finished quest thread", questId, server.id, id, hide(String(e)).slice(0, 200)) }
    })
  })
}
