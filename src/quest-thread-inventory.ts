import * as t3 from "./t3.ts"
import type { Project, Server } from "./types.ts"

const budget = 30_000
type Inventory = Promise<t3.Listed[] | undefined>
const initial = new Map<string, Inventory>()
const hosts = new Map<string, Set<() => void>>()

// One list per physical host. Allow the other three open quest passes to
// wait for admission, without spending their command budget in the queue.
async function list(server: Server, project: Project): Inventory {
  const host = server.ssh ?? "@local"
  let queue = hosts.get(host)
  if (!queue) hosts.set(host, queue = new Set())
  else {
    if (queue.size >= 3) return
    const waiting = queue
    const admitted = await new Promise<boolean>(resolve => {
      const enter = () => { clearTimeout(timer); resolve(true) }
      const timer = setTimeout(() => { waiting.delete(enter); resolve(false) }, budget)
      waiting.add(enter)
    })
    if (!admitted) return
  }

  // The transport can outlive its own timeout (e.g. a lost connection).
  // Only the winner may supply rows or release this slot.
  const deadline = performance.now() + budget
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), budget) })
    const rows = await Promise.race([expired, t3.listThreads(server, project, budget, true)])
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

export function readQuestInventory(server: Server, project: Project, phase: "initial" | "fresh"): Inventory {
  if (phase === "fresh") return list(server, project)
  const key = JSON.stringify([server.id, server.ssh, server.on, server.only, server.proxied,
    server.rented?.instance, server.agent?.joined, server.agent?.connected, server.agent?.only, server.agent?.revoked,
    project.id, project.url, project.branch])
  const current = initial.get(key)
  if (current) return current
  const read = list(server, project).finally(() => {
    if (initial.get(key) === read) initial.delete(key)
  })
  initial.set(key, read)
  return read
}
