/**
 * Spreads the work over the servers. `place` in servers.ts says which servers have room, this says which one of them is
 * best, why, and when a part leaves its server for another one.
 *
 * T3 Code cannot end a running turn from outside, so a part that is being written is never torn away: it would be written
 * twice. It moves before it begins, between two turns, or when its server is lost.
 */
import { AGENT_GB } from "./agent-memory.ts"
import { worker } from "./server-role.ts"
import { crowd, place, room, tight } from "./servers.ts"
import { all, get } from "./store.ts"
import type { Project, Server, Task } from "./types.ts"

/** Cores that a writing agent takes in the long run. */
const AGENT_CORES = 0.5
/** Between two turns a part leaves a server that works above the first number, for one that would stay below the second. */
const HOT = 1.25, CALM = 0.8
/** A new thread has to read everything again, for some minutes. So a part moves only so often to make things even. */
const MOST_MOVES = 2, MOST_FLIGHTS = 4
/** One bad number is no reason to move. */
export const spreadTiming = { shortMs: 60_000 }

type Pressure = { cpu: number; memory: number }
/** How hard a server would work with one more agent. 1 is all of it. */
export function pressure(s: Server, quest?: string, c = crowd(s.id, quest, s.load)): Pressure & { siblings: number; agents: number } {
  const l = s.load!
  // What has just begun is not in the numbers yet, and a writer that waits for its model needs its cores a moment later.
  // On paid capacity count each starting thread once. Keep the conservative startup weight for spreading owned work.
  const active = s.rented ? c.agents - c.fresh : c.agents
  const cpu = (Math.max(l.load1, active * AGENT_CORES) + (c.fresh + 1) * AGENT_CORES) / Math.max(1, l.cores)
  const memory = 1 - (l.freeGb - (c.memoryPending + 1) * AGENT_GB) / Math.max(1, l.totalGb)
  return { cpu, memory, siblings: c.siblings, agents: c.agents }
}

/** The same projected CPU and memory ceiling applies even to the last available rental. */
export function paidFits(s: Server, occupancy: ReturnType<typeof crowd>) {
  if (s.rented?.state !== "awake" || s.rented.drain) return false
  const p = pressure(s, undefined, occupancy)
  return Math.max(p.cpu, p.memory) <= CALM
}

/** Keep a paid worker busy while it has headroom. The normal score spreads work across owned servers. */
export function best<T extends { s: Server; r: number; occupancy?: ReturnType<typeof crowd>; waveFull?: boolean }>(list: T[], quest?: string): T | undefined {
  const free = list.filter(x => x.r > 0 && x.s.load && (!x.s.rented || (x.s.rented.state === "awake" && !x.s.rented.drain))).map(x => {
    const p = pressure(x.s, quest, x.occupancy)
    const load = Math.max(p.cpu, p.memory)
    return { x, load, agents: p.agents, score: 1 - load - p.siblings * 0.15 }
  }).sort((a, b) => b.score - a.score)
  // Keep pressure order within each group, including when every wave is full.
  const own = free.find(f => !f.x.s.rented && !f.x.waveFull) ?? free.find(f => !f.x.s.rented)
  if (own) return own.x
  // Pack overflow onto the busiest safe rental so the others can sleep.
  return free.filter(f => f.load <= CALM).sort((a, b) => b.agents - a.agents)[0]?.x
}

const whole = (n: number) => Math.max(0, Math.round(n))
/** Why work goes there, in one plain sentence for the page. */
export function whyHere(s: Server): string {
  const l = s.load
  if (!l) return ""
  const others = all("server").filter(o => o.id !== s.id && o.on && worker(o) && room(o) > 0).length
  const cores = whole(l.cores - l.load1)
  if (!cores) return others ? `All servers were busy. This one had the most room for its size, with ${whole(l.freeGb)} GB of memory free.` : `Only this server had room: it was busy, but ${whole(l.freeGb)} GB of memory were free.`
  const free = `${cores} of ${l.cores} cores and ${whole(l.freeGb)} GB were free`
  return others ? `It had the most room: ${free}.` : `Only this server had room: ${free}.`
}

const short = new Map<string, number>()
/** Whether memory or disk of a server have been short for a while. */
function full(s: Server, now = Date.now()): boolean {
  if (!tight(s)) { short.delete(s.id); return false }
  const since = short.get(s.id) ?? now
  short.set(s.id, since)
  return now - since >= spreadTiming.shortMs
}

export type Part = Pick<Task, "run"> & { moves?: number }
/** Why the next turn of this part should begin on another server, or nothing when it stays. The other server exists and has room. */
export function leaves(p: Project, t: Part, quest: string, can?: (s: Server) => boolean): string | undefined {
  const r = t.run, here = r && get("server", r.server)
  if (!r || !here?.load) return
  const other = place({ ...p, rule: "only", servers: all("server").filter(s => s.id !== here.id && (p.rule === "any" || p.servers.includes(s.id) === (p.rule === "only"))).map(s => s.id) }, quest, r.model, can, true)
  if ("full" in other) return
  const moves = t.moves ?? 0
  if (full(here) && moves < MOST_FLIGHTS) return `${here.id} was short of memory or disk.`
  if (moves >= MOST_MOVES || other.rented) return
  const a = pressure(here, quest), b = pressure(other, quest)
  if (a.cpu >= HOT && Math.max(b.cpu, b.memory) <= CALM) return `${here.id} was very busy, and ${other.id} had room.`
}
