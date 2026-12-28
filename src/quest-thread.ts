/** Open quests only release a thread. The checkout remains available for repairs. */
import { readQuestInventory } from "./quest-thread-inventory.ts"
import { questSnapshot } from "./quest-thread-snapshot.ts"
import { repoTarget } from "./repos.ts"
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

async function inspect(s: Server, p: Project, id: string, branch: string, listed?: t3.Listed[], repo?: string) {
  const rows = listed ?? await readQuestInventory(s, p, "fresh", repo)
  if (!rows) return
  const byId = new Map<string, t3.Listed>()
  let workspace: string | undefined
  for (const row of rows) {
    if (!row || typeof row.threadId !== "string" || !row.threadId.trim() || byId.has(row.threadId) ||
        typeof row.title !== "string" || !row.projectId || (workspace && workspace !== row.projectId)) return
    workspace = row.projectId
    byId.set(row.threadId, row)
  }
  const row = byId.get(id)
  if (!row || row.parentThreadId || row.settled || !["completed", "idle"].includes(row.status) ||
      !t3.endedWorker(row) || t3.pendingTurn(row) || ("activeRunId" in row && row.activeRunId != null) ||
      rows.some(other => other.threadId !== id && "branch" in other && other.branch === branch) ||
      ("branch" in row && row.branch !== branch)) return
  const info = await t3.threadInfo(s, id, true)
  if (!info.ok) return
  const shown = info.thread
  if (shown.threadId !== id || shown.projectId !== row.projectId || shown.title !== row.title ||
      shown.branch !== branch || shown.status !== row.status || shown.updatedAt !== row.updatedAt ||
      ("latestRunId" in row && row.latestRunId !== shown.latestRunId) ||
      ("worktreePath" in row && row.worktreePath !== shown.worktreePath) ||
      (shown.createdAt && shown.createdAt !== row.createdAt) || shown.activeRunId != null || !t3.endedWorker(shown) || t3.pendingTurn(shown) ||
      !checkQuiet(mergeListAndShow(row, shown), {
        now: Date.now(), minAgeMs: 0, minUpdatedMs: 0, checkSnoozed: true,
      }).ok) return
  return { row, rows, byId }
}

async function release(questId: string, id: string, initial: StoreThreads, snapshotNow: () => StoreThreads, p: Project, s: Server, listed?: t3.Listed[]) {
  const lifecycle = { questId }
  const proof = initial.completions.get(id)!
  const claim = initial.claims.get(id)!
  const current = (snap: StoreThreads) => {
    const project = get("project", p.id), server = get("server", s.id)
    return enabled() && project && !project.archived && project.url === p.url && project.branch === p.branch &&
      server?.on && !server.rented && server.ssh === s.ssh && !get("schedule", "threads")?.keep?.includes(id) &&
      !snap.blocked.has(id) && !snap.activeRunIds.has(id) && !snap.unknownActiveBranchProjects.has(p.id) &&
      JSON.stringify(snap.claims.get(id)) === JSON.stringify(claim) &&
      JSON.stringify(snap.completions.get(id)) === JSON.stringify(proof)
  }
  await withQuestThread(s.id, id, async () => {
    if (!current(snapshotNow())) return
    const before = await inspect(s, p, id, proof.branch, listed, proof.repo ?? claim.repo)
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

export async function settleFinishedQuestThreads(questId: string, snapshotNow = questSnapshot(questId)): Promise<void> {
  const q = get("quest", questId)
  const p = q && get("project", q.project)
  if (!enabled() || !p || p.archived) return
  const initial = snapshotNow()
  // Group by physical host so sibling threads share one preliminary inventory
  // per server before settling concurrently.
  const hosts = new Map<string, { id: string; server: Server; repo?: string }[]>()
  for (const [id, proof] of initial.completions) {
    const claim = initial.claims.get(id)
    if (claim?.quest !== questId || claim.project !== p.id || !claim.server || claim.branch !== proof.branch ||
        initial.blocked.has(id) || initial.activeRunIds.has(id)) continue
    const server = get("server", claim.server)
    if (!server?.on || server.rented) continue
    const key = server.ssh ?? "@local"
    const members = hosts.get(key) ?? []
    members.push({ id, server, repo: proof.repo ?? claim.repo })
    hosts.set(key, members)
  }
  await poolLimit([...hosts.values()], 4, async members => {
    const inventories = new Map<string, t3.Listed[] | undefined>()
    for (const { server, repo } of members) {
      if (!enabled()) return
      const invKey = `${server.id}\0${repo ? repoTarget(p, repo).id : p.id}`
      if (!inventories.has(invKey)) {
        try { inventories.set(invKey, await readQuestInventory(server, p, "initial", repo)) }
        catch { inventories.set(invKey, undefined) }
      }
    }
    await poolLimit(members, 4, async ({ id, server, repo }) => {
      try {
        if (!enabled()) return
        const invKey = `${server.id}\0${repo ? repoTarget(p, repo).id : p.id}`
        const listed = inventories.get(invKey)
        if (!listed?.some(row => row?.threadId === id && !row.settled)) return
        await release(questId, id, initial, snapshotNow, p, server, listed)
      } catch (e) { console.warn("Could not verify finished quest thread", questId, server.id, id, hide(String(e)).slice(0, 200)) }
    })
  })
}
