/**
 * The workshop: installing, compiling, tests and browsers are what fills a server, not writing. So each server does one such job
 * at a time, over all quests and workspaces. Inside a job the independent commands may use all cores. Any server that is on may take a job.
 */
import { shopFits, takes } from "./servers.ts"
import { WAIT_SHOP } from "./status.ts"
import { all, get } from "./store.ts"
import type { Project, Server, WaitCause } from "./types.ts"

export type Job = { server: string; project: string; what: string; since: number; /** Work that nobody waits for: it is ended as soon as a quest wants its place. */ yields?: () => void }
export type Shop = { server: Server; leave: () => void }

const jobs = new Map<string, Job>()
const asked = new Map<string, { since: number; last: number }>()
/** Work that did not ask again for so long does not wait any more. */
const ASKS_MS = 15_000

/** What works now, one for each server at most. */
export const shopJobs = (): Job[] => [...jobs.values()]
/** The same for people: who holds which workshop, and since when. */
export const shopList = () => shopJobs().map(({ yields: _, ...j }) => j)
let questAsked = 0
/** Whether a quest found no free workshop just now. */
export const questsWait = () => Date.now() - questAsked < ASKS_MS
/** Since when each workspace has work for a workshop and found all of them taken. A rented machine may be worth it then. */
export function shopWaiting(): { project: string; since: number }[] {
  for (const [project, a] of asked) if (Date.now() - a.last > ASKS_MS) asked.delete(project)
  return [...asked].map(([project, a]) => ({ project, since: a.since }))
}

const may = (p: Project) => all("server").filter(s => s.on && takes(p, s) && (!s.rented || (s.rented.state === "awake" && s.rented.shop)))

const idle = (s: Server) => (s.load?.cores ?? 0) - (s.load?.load1 ?? 0)
/**
 * The servers that could take a job, best first, whether they have one or not. A rented machine that is awake costs money each
 * minute, so it gets the job before own servers do: on 25 December it stood at 0 of 8 cores while gamma was full.
 */
export const shopServers = (p: Project) => may(p).filter(shopFits).sort((a, b) => Number(!!b.rented) - Number(!!a.rented) || idle(b) - idle(a))

/**
 * Takes a free workshop at once, or nothing. A rented one that is awake first, then the one whose cores have the least to do. `where` asks for an own
 * server only, or for a rented one only: there nothing else runs, so a long check is quick and nothing fails for want of time.
 */
export function takeShop(p: Project, what: string, where?: "own" | "rented", again?: string, yields?: () => void): Shop | undefined {
  const own = where === "own"
  const free = shopServers(p).filter(s => !jobs.has(s.id) && !(own && s.rented) && !(where === "rented" && !s.rented))
  // After a restart of Ichor its commands still run on the server where they began. There they are waited for, elsewhere they would begin again.
  const server = free.find(s => s.id === again) ?? free[0]
  if (!server) {
    if (!yields) {
      if (!where) questAsked = Date.now()
      // One that nobody waits for makes room. Its place is free a moment later.
      const soft = shopServers(p).map(s => jobs.get(s.id)).find(j => j?.yields && !(own && get("server", j.server)?.rented))
      if (soft) { const end = soft.yields!; soft.yields = undefined; end() }
    }
    // A rented machine would not help here.
    if (own) return
    const now = Date.now(), a = asked.get(p.id)
    asked.set(p.id, { since: a && now - a.last <= ASKS_MS ? a.since : now, last: now })
    return
  }
  asked.delete(p.id)
  const job: Job = { server: server.id, project: p.id, what, since: Date.now(), ...(yields && { yields }) }
  jobs.set(server.id, job)
  return { server, leave: () => { if (jobs.get(server.id) === job) jobs.delete(server.id) } }
}

/** So many commands that failed on a rented machine are tried once more on one own server at the same time, beside its job. */
const AGAIN_MOST = 2
const agains = new Map<string, number>()
/**
 * A place on an own server for one command after the other, to see whether what failed on a rented machine really is wrong. It has places
 * of its own: when it waited for the workshop of an own server, the rented machine stood locked and idle for up to 20 minutes, and on
 * 25 December 2026 all five did while 13 quests waited.
 */
export function takeAgain(p: Project): Shop | undefined {
  const n = (s: Server) => agains.get(s.id) ?? 0
  const server = shopServers(p).filter(s => !s.rented && n(s) < AGAIN_MOST).sort((a, b) => n(a) - n(b) || idle(b) - idle(a))[0]
  if (!server) return
  agains.set(server.id, n(server) + 1)
  let left = false
  return { server, leave: () => { if (!left) { left = true; agains.set(server.id, n(server) - 1) } } }
}

/** Whether a workshop could be taken right now. */
export const shopFree = (p: Project) => may(p).some(s => !jobs.has(s.id) && shopFits(s))

/** Why no workshop is free. */
export function shopWait(p: Project): { wait: string; cause: WaitCause } {
  const on = may(p)
  if (on.some(s => jobs.has(s.id))) return { wait: WAIT_SHOP, cause: "room" }
  if (on.some(s => !s.load)) return { wait: "The servers are being measured.", cause: "room" }
  if (!on.length) return { wait: "This project allows no server that is on.", cause: "room" }
  if (!on.some(s => s.load?.online)) return { wait: "No server answers.", cause: "room" }
  return { wait: "The servers are short of memory or disk. It is tested as soon as some is free.", cause: "room" }
}
