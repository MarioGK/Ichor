import * as t3 from "./t3.ts"
import { isMultiRepo, projectRepos, repoTarget, type WorkspaceRepo } from "./repos.ts"
import { fastProjectThreads } from "./thread-inventory-fast.ts"
import type { Project, Server } from "./types.ts"

const budget = 30_000
const fastBudget = 5_000
const fastConcurrency = 4
const fallbackQueueCap = 16
type Inventory = Promise<t3.Listed[] | undefined>
const initial = new Map<string, Inventory>()
const sharedFast = new Map<string, Inventory>()
const hosts = new Map<string, Set<() => void>>()
const fastHosts = new Map<string, { active: number; waiting: Set<() => void> }>()

function hostOf(server: Server) {
  return server.ssh ?? "@local"
}

function requestKey(server: Server, project: Project, repo?: string | WorkspaceRepo, extra?: unknown) {
  const target = repoTarget(project, repo)
  return JSON.stringify([server.id, server.ssh, server.on, server.only, server.proxied,
    server.rented?.instance, server.agent?.joined, server.agent?.connected, server.agent?.only, server.agent?.revoked,
    project.id, target.id, target.url, target.branch, extra])
}

// Up to 4 concurrent read-only SQLite snapshots per physical host.
async function fastRead(server: Server, project: Project, ms = fastBudget, repo?: string | WorkspaceRepo): Inventory {
  const limit = Math.min(fastBudget, ms)
  if (!(limit > 0)) return undefined
  const host = hostOf(server)
  let slot = fastHosts.get(host)
  if (!slot) {
    slot = { active: 0, waiting: new Set() }
    fastHosts.set(host, slot)
  }
  if (slot.active >= fastConcurrency) {
    if (slot.waiting.size >= fallbackQueueCap) return undefined
    const state = slot
    const admitted = await new Promise<boolean>(resolve => {
      const enter = () => { clearTimeout(timer); resolve(true) }
      const timer = setTimeout(() => { state.waiting.delete(enter); resolve(false) }, limit)
      state.waiting.add(enter)
    })
    if (!admitted) return undefined
  } else {
    slot.active++
  }

  const deadline = performance.now() + limit
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), limit) })
    const rows = await Promise.race([expired, fastProjectThreads(server, project, limit, repo)])
    if (performance.now() < deadline) return rows
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    const next = slot.waiting.values().next().value
    if (next) {
      slot.waiting.delete(next)
      next()
    } else {
      slot.active--
      if (slot.active === 0 && slot.waiting.size === 0) fastHosts.delete(host)
    }
  }
}

// One CLI list per physical host when the fast SQLite snapshot is unavailable.
// Queue up to 16 callers without spending their command budget in the queue.
async function cliList(
  server: Server,
  project: Project,
  ms = budget,
  strict: boolean | "cleanup" = true,
  repo?: string | WorkspaceRepo,
): Inventory {
  if (!(ms > 0)) return undefined
  const host = hostOf(server)
  let queue = hosts.get(host)
  if (!queue) hosts.set(host, queue = new Set())
  else {
    if (queue.size >= fallbackQueueCap) return
    const waiting = queue
    const admitted = await new Promise<boolean>(resolve => {
      const enter = () => { clearTimeout(timer); resolve(true) }
      const timer = setTimeout(() => { waiting.delete(enter); resolve(false) }, ms)
      waiting.add(enter)
    })
    if (!admitted) return
  }

  // The transport can outlive its own timeout (e.g. a lost connection).
  // Only the winner may supply rows or release this slot.
  const deadline = performance.now() + ms
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms) })
    const rows = await Promise.race([expired, t3.listThreads(server, project, ms, strict, repo)])
    if (performance.now() < deadline) return rows
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    const next = queue.values().next().value
    if (next) {
      queue.delete(next)
      next()
    } else hosts.delete(host)
  }
}

export function fastListThreads(
  server: Server,
  project: Project,
  ms = budget,
  strict: boolean | "cleanup" = false,
  repo?: string | WorkspaceRepo,
): Inventory {
  const key = requestKey(server, project, repo, [strict, ms])
  const current = sharedFast.get(key)
  if (current) return current
  const read = (async () => {
    const fast = await fastRead(server, project, ms, repo)
    if (fast !== undefined) return fast
    return cliList(server, project, ms, strict, repo)
  })().finally(() => {
    if (sharedFast.get(key) === read) sharedFast.delete(key)
  })
  sharedFast.set(key, read)
  return read
}

export async function fastListAllRepos(
  server: Server,
  project: Project,
  ms = budget,
  strict: boolean | "cleanup" = false,
): Inventory {
  if (!isMultiRepo(project)) return fastListThreads(server, project, ms, strict)
  const lists = await Promise.all(projectRepos(project).map(r => fastListThreads(server, project, ms, strict, r)))
  if (lists.some(l => !l)) return undefined
  const seen = new Map<string, t3.Listed>()
  for (const l of lists) for (const row of l!) {
    if (!row?.threadId) return
    // Aliases can list the same checkout. A conflicting copy can be live.
    const prior = seen.get(row.threadId)
    if (prior && JSON.stringify(prior) !== JSON.stringify(row)) return
    seen.set(row.threadId, row)
  }
  return [...seen.values()]
}

async function list(server: Server, project: Project, repo?: string | WorkspaceRepo): Inventory {
  const fast = await fastRead(server, project, fastBudget, repo)
  if (fast !== undefined) return fast
  return cliList(server, project, budget, true, repo)
}

export function readQuestInventory(server: Server, project: Project, phase: "initial" | "fresh", repo?: string | WorkspaceRepo): Inventory {
  if (phase === "fresh") return list(server, project, repo)
  const key = requestKey(server, project, repo)
  const current = initial.get(key)
  if (current) return current
  const read = list(server, project, repo).finally(() => {
    if (initial.get(key) === read) initial.delete(key)
  })
  initial.set(key, read)
  return read
}
