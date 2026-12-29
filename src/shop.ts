/**
 * The workshop: installing, compiling, tests and browsers are what fills a server, not writing. So each own server does one such job
 * at a time, over all quests and workspaces, and a rented machine as many as fill its cores, because it costs money each minute. Inside a job the independent commands may use all cores. Any server that is on may take a job.
 */
import { rentOf } from "./rent-money.ts"
import { tested } from "./rent-use.ts"

import { LEAST_DISK_GB, shopFits, takes } from "./servers.ts"
import { usable } from "./startup-memory.ts"
import { pressured, PRESSURE_WAIT } from "./proof-pressure.ts"
import { WAIT_RELEASE_SHOP, WAIT_SHOP } from "./status/shared.ts"
import { matchWorkshops } from "./workshop-reservations.ts"
import { all, get } from "./store.ts"
import type { Project, Server, WaitCause } from "./types.ts"

export type Job = { server: string; project: string; what: string; since: number; /** Work that nobody waits for: it is ended as soon as a quest wants its place. */ yields?: () => void }
export type Shop = { server: Server; leave: () => void }

const jobs = new Map<string, Job[]>()
const at = (id: string) => jobs.get(id) ?? []
/** Jobs that hold a place but wait for something elsewhere, for each server. Their place is free for others meanwhile. */
const away = new Map<string, number>()
/** While `f` waits for something on another server, a job here takes nobody's place. */
export async function elsewhere<T>(server: string, f: () => Promise<T>): Promise<T> {
  away.set(server, (away.get(server) ?? 0) + 1)
  try { return await f() } finally { away.set(server, (away.get(server) ?? 1) - 1) }
}
/** Whether a test really works there. One that only waits for another server keeps no rented machine awake. */
export const shopBusy = (id: string) => at(id).length > (away.get(id) ?? 0)
/** A server above this part of its cores is busy: then a rented machine goes first. */
export const BUSY = 0.85
export const hot = (s: Server) => (s.load?.load1 ?? 0) >= (s.load?.cores ?? 1) * BUSY
/** What has just begun is not in the numbers yet. High-core owned builds reserve up to 8 cores each; rentals stay at 2. */
const NEW_MS = 45_000, NEW_CORES = 2, OWN_NEW_CORES = 8
/** An own server does one job at a time. A rented one is paid by the hour, so it takes jobs until its cores are busy. */
/** How many commands wait for a place on each server. `proving.ts` counts them. */
export const queued = new Map<string, number>()
/** High-core owned workers (32+ cores, 24+ GB) can run up to three workshops concurrently when cores and memory are free. */
const ownSlots = (s: Server) => {
  const cores = s.load?.cores ?? 0, totalGb = s.load?.totalGb ?? 0
  if (cores < 32 || totalGb < 24) return 1
  return Math.min(3, Math.floor(cores / 16))
}
const open = (s: Server) => {
  const here = at(s.id)
  if (!s.rented) {
    const cap = ownSlots(s)
    if (cap <= 1) return !here.length
    const active = here.length - (away.get(s.id) ?? 0)
    if (active <= 0) return true
    if (active >= cap || (queued.get(s.id) ?? 0) > 0) return false
    const cores = s.load?.cores ?? 1, load1 = s.load?.load1 ?? 0, freeGb = s.load?.freeGb ?? 0
    const young = here.filter(j => Date.now() - j.since < NEW_MS).length
    return freeGb >= 12 && load1 + young * OWN_NEW_CORES < cores * BUSY
  }
  // Commands stand in line there already. Another server, or a new machine, begins at once.
  if (s.rented.drain || (queued.get(s.id) ?? 0) > 0) return false
  const active = here.length - (away.get(s.id) ?? 0)
  const cores = s.load?.cores ?? 1
  const totalGb = s.load?.totalGb ?? 0
  const freeGb = s.load?.freeGb ?? 0
  const load1 = s.load?.load1 ?? 0
  const small = cores <= 4 || (totalGb > 0 && totalGb <= 10)
  if (small) {
    if (active >= Math.max(1, Math.floor(cores / 2))) return false
    if (active >= 1 && (load1 >= cores * 0.5 || freeGb < 4.5)) return false
  }
  const young = here.filter(j => Date.now() - j.since < NEW_MS).length
  return active < Math.max(1, cores * 2) && load1 + young * NEW_CORES < cores * BUSY
}
/** What waits in each workspace, by its name: since when, and when it asked last. */
const asked = new Map<string, Map<string, { since: number; last: number }>>()
/** Once a workshop reopened, only another failed claim can request another machine. */
export function forgetShopWaiting(project: string) { asked.delete(project) }
/** Work that did not ask again for so long does not wait any more. */
const ASKS_MS = 5_000

/** What works now, one for each server at most. */
export const shopJobs = (): Job[] => [...jobs.values()].flat()
/** The same for people: who holds which workshop, and since when. */
export const shopList = () => shopJobs().map(({ yields: _, ...j }) => j)
let questAsked = 0
/** Whether a quest found no free workshop just now. */
export const questsWait = () => Date.now() - questAsked < ASKS_MS
/** Says that this work waits for a workshop. Each test says it for itself, also one that is not the next: how many wait decides how soon a machine comes. */
export function waits(p: Project, what: string) {
  const now = Date.now(), all = asked.get(p.id) ?? new Map<string, { since: number; last: number }>(), a = all.get(what)
  asked.set(p.id, all.set(what, { since: a && now - a.last <= ASKS_MS ? a.since : now, last: now }))
}
/** Since when each workspace has work for a workshop and found all of them taken. A rented machine may be worth it then. */
export function shopWaiting(): { project: string; since: number; /** How many different ones wait. */ many: number }[] {
  const now = Date.now()
  return [...asked].flatMap(([project, all]) => {
    for (const [what, a] of all) if (now - a.last > ASKS_MS) all.delete(what)
    return all.size ? [{ project, since: Math.min(...[...all.values()].map(a => a.since)), many: all.size }] : []
  })
}

const may = (p: Project) => all("server").filter(s => s.on && takes(p, s) && (!s.rented || (s.rented.state === "awake" && s.rented.shop && rentOf(p.id).use !== "write")))

const idle = (s: Server) => (s.load?.cores ?? 0) - (s.load?.load1 ?? 0)
/** Use spare owned cores first. A hot owned server remains a fallback after awake rentals. */
const order = (s: Server) => s.rented ? 1 : hot(s) ? 2 : 0
/**
 * The servers that could take a job, best first, whether they have one or not. Of the rented ones the fullest that still has room: a test of a
 * page mostly waits for its browser and fills a fifth of a core, so spread thinly over five machines none would be used and none would sleep.
 */
export const shopServers = (p: Project) => may(p).filter(shopFits).sort((a, b) => order(a) - order(b) || (a.rented && b.rented ? at(b.id).length - at(a.id).length || idle(a) - idle(b) : idle(b) - idle(a)))
/** Whether a rented machine could take one more job now. */
export const shopOpen = (s: Server) => open(s) && shopFits(s)
/** The first time a release asked. A failed retry keeps its place. */
export const landWaits = new Map<string, number>()
const joining = new Set<string>()
const none = new Map<string, string>()

/** Cover the interval from scheduling the Git join until it requests a
 * workshop. An early return or failed join gives the place back. */
export function expectRelease(id: string) {
  if (!landWaits.has(id)) landWaits.set(id, Date.now())
  joining.add(id)
  return () => {
    if (joining.delete(id)) landWaits.delete(id)
  }
}

/** Recompute after every change in availability. A busy or ineligible
 * machine cannot reserve an unrelated project's free workshop. */
function reserved(): ReadonlyMap<string, string> {
  if (!landWaits.size) return none
  const candidates = new Map<string, string[]>()
  for (const [id] of [...landWaits].sort((a, b) => a[1] - b[1])) {
    const p = get("project", id)
    if (p && !p.archived) candidates.set(id, shopServers(p).filter(open).map(s => s.id))
  }
  return matchWorkshops(candidates)
}

export function freeForTest(p: Project, fits?: (s: Server) => boolean) {
  const held = reserved()
  return shopServers(p).some(s => !held.has(s.id) && open(s) && (!fits || fits(s)))
}

/** Whether the workshops that are free cover what waits. A place held for the release of another workspace does not, and
 * one held for its own release covers only that one. */
export function shopCovers(p: Project, many: number) {
  if (freeForTest(p)) return true
  return landWaits.has(p.id) && many <= 1 && [...reserved().values()].includes(p.id)
}

/** The fullest rented machine that still has room. An Angel goes there too: alone on an empty one it would keep that awake for almost nothing. */
export const shopFullest = (p: Project) => shopServers(p).find(s => s.rented && shopOpen(s))
/** Whether a rented machine is awake with cores left: then it gets what is useful anyway. */
export const shopSpare = (p: Project) => may(p).some(s => s.rented && shopOpen(s))

/** When Ichor began, and how long a job waits for the server where it ran before that. */
export const began = { from: Date.now(), ms: 40_000 }
/**
 * Take the first open workshop in placement order, unless resuming on the previous server.
 * `where` restricts the search to owned or rented workshops.
 */
export function takeShop(p: Project, what: string, where?: "own" | "rented", again?: string, yields?: () => void): Shop | undefined {
  return acquire(p, what, false, where, again, yields)
}

/** A recent lock report belongs only to this rental. If it became
 * ineligible, leave the decision to the scheduler on its next tick. */
export function resumeShop(p: Project, what: string, again: string) {
  return acquire(p, what, false, "rented", again, undefined, true)
}

export function takeReleaseShop(p: Project, what: string): Shop | undefined {
  const current = get("project", p.id)
  if (!current || current.archived) return
  if (!landWaits.has(p.id)) landWaits.set(p.id, Date.now())
  const shop = acquire(current, what, true)
  joining.delete(p.id)
  if (shop) landWaits.delete(p.id)
  return shop
}

function acquire(p: Project, what: string, release: boolean, where?: "own" | "rented", again?: string, yields?: () => void, locked = false): Shop | undefined {
  const own = where === "own"
  const held = reserved()
  const options = shopServers(p).filter(s =>
    (!held.has(s.id) || (release && held.get(s.id) === p.id)) && !(own && s.rented) && !(where === "rented" && !s.rented))
  const free = options.filter(open)
  // After a restart of Ichor its commands still run on the server where they began. There they are waited for, elsewhere they would begin again.
  // What fills a rented machine then is this very test, so it is never too full for it.
  const early = Date.now() - began.from < began.ms
  const before = free.find(s => s.id === again) ?? ((early || locked) && again ? options.find(s => s.id === again && s.rented && !s.rented.drain) : undefined)
  if (locked && !before) return
  // In the first seconds the servers are not measured yet, and the first one that was took every test: each release moved them all, and those
  // of four quests began anew eleven times within an hour (25 December 2026).
  if (again && !before && early && all("server").some(s => s.id === again && s.on && takes(p, s) && (!s.rented || s.rented.state === "awake"))) { questAsked = Date.now(); return }
  const server = release ? free.find(s => held.get(s.id) === p.id) : before ?? free[0]
  if (!server) {
    if (!yields) {
      if (!where) questAsked = Date.now()
      // One that nobody waits for makes room. Its place is free a moment later.
      const soft = options.flatMap(s => at(s.id)).find(j => j.yields)
      if (soft) { const end = soft.yields!; soft.yields = undefined; end() }
    }
    // A rented machine would not help here.
    if (own) return
    waits(p, what)
    return
  }
  asked.get(p.id)?.delete(what)
  const job: Job = { server: server.id, project: p.id, what, since: Date.now(), ...(yields && { yields }) }
  jobs.set(server.id, [...at(server.id), job])
  return { server, leave: () => {
    if (!at(server.id).includes(job)) return
    jobs.set(server.id, at(server.id).filter(j => j !== job))
    if (server.rented) tested(server.id, Date.now() - job.since)
  } }
}

/** Find a free own workshop without holding it during a runtime probe. */
export function ownShopCandidate(p: Project, skip?: ReadonlySet<string>) {
  const held = reserved()
  const server = shopServers(p).find(s => !s.rented && !skip?.has(s.id) && !held.has(s.id) && open(s))
  if (!server) {
    const soft = shopServers(p).flatMap(s => at(s.id)).find(j => j.yields && !skip?.has(j.server) && !held.has(j.server) && !get("server", j.server)?.rented)
    if (soft) { const end = soft.yields!; soft.yields = undefined; end() }
  }
  return server
}

/** After a probe, reserve only the server that passed it. */
export function takeOwnShop(p: Project, what: string, skip?: ReadonlySet<string>, checked?: string): Shop | undefined {
  const server = checked === undefined ? ownShopCandidate(p, skip)
    : shopServers(p).find(s => s.id === checked && !s.rented && !skip?.has(s.id) && open(s) && !reserved().has(s.id))
  if (!server) return
  asked.get(p.id)?.delete(what)
  const job: Job = { server: server.id, project: p.id, what, since: Date.now() }
  jobs.set(server.id, [...at(server.id), job])
  return { server, leave: () => {
    if (!at(server.id).includes(job)) return
    jobs.set(server.id, at(server.id).filter(j => j !== job))
  } }
}

/** So many commands that failed on a rented machine are tried once more on one own server at the same time, beside its job. */
const AGAIN_MOST = 2
const agains = new Map<string, number>()
/**
 * A place on an own server for one command after the other, to see whether what failed on a rented machine really is wrong. It has places
 * of its own: when it waited for the workshop of an own server, the rented machine stood locked and idle for up to 20 minutes, and on
 * 25 December 2026 all five did while 13 quests waited.
 */
export function takeAgain(p: Project, spare?: (s: Server) => boolean): Shop | undefined {
  const held = spare && reserved()
  const n = (s: Server) => agains.get(s.id) ?? 0
  const server = shopServers(p).filter(s => !s.rented && n(s) < AGAIN_MOST
    && (!spare || (!held?.has(s.id) && open(s) && !hot(s) && spare(s)))).sort((a, b) => n(a) - n(b) || idle(b) - idle(a))[0]
  if (!server) return
  agains.set(server.id, n(server) + 1)
  let left = false
  return { server, leave: () => { if (!left) { left = true; agains.set(server.id, n(server) - 1) } } }
}

/** A release already in line only retries its join when it owns a free place. */
export const shopFree = (p: Project) => landWaits.has(p.id)
  ? [...reserved().values()].includes(p.id) : freeForTest(p)

/** When all remaining eligible workshops are reserved, a release is
 * the reason for the wait, including on an owned-only runtime probe. */
export function releaseWait(eligible: readonly Server[]) {
  if (!landWaits.size) return
  const free = eligible.filter(shopOpen)
  if (!free.length) return
  const held = reserved()
  if (free.every(s => held.has(s.id))) return { wait: WAIT_RELEASE_SHOP, cause: "room" as const }
}

/** Why no workshop is free. */
export function shopWait(p: Project): { wait: string; cause: WaitCause; owner?: boolean } {
  const on = may(p)
  const now = Date.now()
  const priority = releaseWait(on)
  if (priority) return priority
  if (on.some(s => at(s.id).length)) return { wait: WAIT_SHOP, cause: "room" }
  const active = on.filter(s => !s.rented?.drain)
  if (!active.length && on.length) return { wait: "Waiting for a free workshop server.", cause: "room" }
  if (active.some(s => !s.load || (s.load.online && !usable(s.load, now)))) return { wait: "The servers are being measured.", cause: "room" }
  if (!on.length) return { wait: "This project allows no server that is on.", cause: "owner", owner: true }
  if (!active.some(s => s.load?.online)) return { wait: "No server answers.", cause: "room" }
  if (active.every(s => !s.load?.online || (s.load.diskGb ?? Infinity) < LEAST_DISK_GB)) {
    return { wait: "The disk is full on every server. Free some space.", cause: "owner", owner: true }
  }
  if (active.some(s => s.load?.online && pressured(s.load))) return { wait: PRESSURE_WAIT, cause: "room" }
  return { wait: "The servers are short of memory or disk. It is tested as soon as some is free.", cause: "room" }
}
