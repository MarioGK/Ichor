/**
 * The workshop: installing, compiling, tests and browsers are what fills a server, not writing. So each server does one such job
 * at a time, over all quests and workspaces. Inside a job the independent commands may use all cores. Any server that is on may take a job.
 */
import { LEAST_DISK_GB, shopFits, takes } from "./servers.ts"
import { WAIT_SHOP } from "./status.ts"
import { all } from "./store.ts"
import type { Project, Server, WaitCause } from "./types.ts"

export type Job = { server: string; project: string; what: string; since: number }
export type Shop = { server: Server; leave: () => void }

const jobs = new Map<string, Job>()
const asked = new Map<string, { since: number; last: number }>()
/** Work that did not ask again for so long does not wait any more. */
const ASKS_MS = 15_000

/** What works now, one for each server at most. */
export const shopJobs = (): Job[] => [...jobs.values()]
/** Since when each workspace has work for a workshop and found all of them taken. A rented machine may be worth it then. */
export function shopWaiting(): { project: string; since: number }[] {
  for (const [project, a] of asked) if (Date.now() - a.last > ASKS_MS) asked.delete(project)
  return [...asked].map(([project, a]) => ({ project, since: a.since }))
}

const may = (p: Project) => all("server").filter(s => s.on && takes(p, s) && (!s.rented || (s.rented.state === "awake" && s.rented.shop)))

const idle = (s: Server) => (s.load?.cores ?? 0) - (s.load?.load1 ?? 0)
/** The servers that could take a job, best first, whether they have one or not. */
export const shopServers = (p: Project) => may(p).filter(shopFits).sort((a, b) => Number(!!a.rented) - Number(!!b.rented) || idle(b) - idle(a))

/** Takes a free workshop at once, or nothing. Own servers first, then the one whose cores have the least to do. */
export function takeShop(p: Project, what: string, own = false): Shop | undefined {
  const server = shopServers(p).find(s => !jobs.has(s.id) && !(own && s.rented))
  if (!server) {
    // A rented machine would not help here.
    if (own) return
    const now = Date.now(), a = asked.get(p.id)
    asked.set(p.id, { since: a && now - a.last <= ASKS_MS ? a.since : now, last: now })
    return
  }
  asked.delete(p.id)
  const job: Job = { server: server.id, project: p.id, what, since: Date.now() }
  jobs.set(server.id, job)
  return { server, leave: () => { if (jobs.get(server.id) === job) jobs.delete(server.id) } }
}

/** Whether a workshop could be taken right now. */
export const shopFree = (p: Project) => may(p).some(s => !jobs.has(s.id) && shopFits(s))

/** Why no workshop is free. */
export function shopWait(p: Project): { wait: string; cause: WaitCause; owner?: boolean } {
  const on = may(p)
  if (on.some(s => jobs.has(s.id))) return { wait: WAIT_SHOP, cause: "room" }
  if (on.some(s => !s.load)) return { wait: "The servers are being measured.", cause: "room" }
  if (!on.length) return { wait: "This project allows no server that is on.", cause: "owner", owner: true }
  if (!on.some(s => s.load?.online)) return { wait: "No server answers.", cause: "room" }
  if (on.every(s => !s.load?.online || (s.load.diskGb ?? Infinity) < LEAST_DISK_GB)) {
    return { wait: "The disk is full on every server. Free some space.", cause: "owner", owner: true }
  }
  return { wait: "The servers are short of memory or disk. It is tested as soon as some is free.", cause: "room" }
}
