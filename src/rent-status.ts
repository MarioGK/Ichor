/** Short, read-only snapshots for routine rental polling. Only busy can take the fast path. */
import { readFileSync } from "node:fs"
import { run } from "./servers.ts"
import { get, listen } from "./store.ts"
import type { Look } from "./t3.ts"
import type { Run, Server } from "./types.ts"

type Dependencies = {
  read: (s: Server, threads: string[]) => Promise<unknown>
  now: () => number
  current: (s: Server) => boolean
}
type Row = { thread: string; state: "busy"; runs: number; updatedAt: string }
type Turn = {
  key: string
  started: number
  used: number
  checked?: number
  runs: number
  activity: number
  pending?: Promise<Look>
}
type Request = { thread: string; valid: () => boolean; resolve: (row?: Row) => void }
type Worker = { identity: string; turns: Map<string, Turn>; collecting: Request[] }

const CHECK = 300_000
const MAX_WAIT = 30_000
const SNAPSHOT = 5_000
const BATCH = 32

function identity(s: Server) {
  const r = s.rented
  return JSON.stringify([s.id, s.ssh, r?.instance, r?.key, r?.made, r?.project, s.agent?.joined])
}

function awake(s: Server) {
  return !!(s.on && s.rented?.instance && s.rented.state === "awake")
}

// Round-robin by instance, FIFO within each worker. Blocked work holds no global slot.
function limit(perInstance: number, now: () => number) {
  const active = new Map<string, number>()
  const waiting = new Map<string, Set<() => void>>()
  let running = 0
  function drain() {
    for (const [instance, queue] of waiting) {
      if (running >= 8) break
      const count = active.get(instance) ?? 0
      if (count >= perInstance) continue
      const start = queue.values().next().value!
      queue.delete(start)
      waiting.delete(instance)
      if (queue.size) waiting.set(instance, queue)
      active.set(instance, count + 1)
      running++
      start()
    }
  }
  return <T>(instance: string, until: number, work: () => Promise<T>) =>
    new Promise<T | undefined>(resolve => {
      const queue = waiting.get(instance) ?? new Set<() => void>()
      const start = async () => {
        clearTimeout(timer)
        try { resolve(now() < until ? await work() : undefined) }
        catch { resolve(undefined) }
        finally {
          running--
          const left = active.get(instance)! - 1
          if (left) active.set(instance, left)
          else active.delete(instance)
          queueMicrotask(drain)
        }
      }
      const timer = setTimeout(() => {
        queue.delete(start)
        if (!queue.size) waiting.delete(instance)
        resolve(undefined)
      }, Math.max(0, until - now()))
      queue.add(start)
      waiting.set(instance, queue)
      drain()
    })
}

function rowsOf(raw: unknown, threads: string[]) {
  const rows = new Map<string, Row>()
  const value = raw as { rows?: Row[]; elapsedMs?: number } | null
  if (!value || typeof value.elapsedMs !== "number" || !(value.elapsedMs >= 0 && value.elapsedMs <= SNAPSHOT)
    || !Array.isArray(value.rows) || value.rows.length > threads.length) return
  for (const row of value.rows) {
    if (!row || Object.keys(row).length !== 4 || !threads.includes(row.thread) || rows.has(row.thread) || row.state !== "busy"
      || !Number.isSafeInteger(row.runs) || row.runs < 1 || typeof row.updatedAt !== "string"
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(row.updatedAt)
      || !Number.isFinite(Date.parse(row.updatedAt))) return
    rows.set(row.thread, row)
  }
  return rows
}

export function createRentalPoller({ read, now, current }: Dependencies) {
  const workers = new Map<string, Worker>()
  const batch = limit(1, now)
  const fallback = limit(2, now)

  function collect(s: Server, worker: Worker, thread: string, valid: () => boolean) {
    return new Promise<Row | undefined>(resolve => {
      const group = worker.collecting
      group.push({ thread, valid, resolve })
      if (group.length === BATCH) worker.collecting = []
      if (group.length !== 1) return
      const instance = s.rented!.instance
      const deadline = now() + SNAPSHOT
      setTimeout(async () => {
        if (worker.collecting === group) worker.collecting = []
        const rows = await batch(instance, deadline, async () => {
          if (!awake(s) || identity(s) !== worker.identity || !current(s)) return
          const threads = group.filter(x => x.valid()).map(x => x.thread)
          if (!threads.length) return
          const raw = await read(s, threads)
          if (now() <= deadline) return rowsOf(raw, threads)
        })
        for (const x of group) x.resolve(rows?.get(x.thread))
      }, 10)
    })
  }

  async function poll(s: Server, r: Run, direct: () => Promise<Look>): Promise<Look> {
    const unknown: Look = { state: "unknown", text: "", link: r.link }
    if (r.server !== s.id || !r.thread) return unknown
    if (!awake(s) || !current(s)) {
      if (workers.get(s.id)?.identity === identity(s)) workers.delete(s.id)
      return unknown
    }
    const instance = s.rented!.instance
    const id = identity(s)
    let worker = workers.get(s.id)
    if (!worker || worker.identity !== id) {
      worker = { identity: id, turns: new Map(), collecting: [] }
      workers.set(s.id, worker)
    }
    const turns = worker.turns
    const start = now()
    for (const [name, old] of turns) if (!old.pending && start - old.used > CHECK * 2) turns.delete(name)
    const key = JSON.stringify([r.started, r.seenCount, r.model, r.link, r.branch, r.ended, r.toolAsking, r.asked])
    let turn = turns.get(r.thread)
    if (turn && turn.started > r.started) return unknown
    if (!turn || turn.key !== key) {
      turn = { key, started: r.started, used: start, runs: turn?.runs ?? 0, activity: turn?.activity ?? 0 }
      turns.set(r.thread, turn)
    }
    turn.used = start
    if (turn.pending) return turn.pending
    const valid = () => workers.get(s.id) === worker && turns.get(r.thread) === turn &&
      awake(s) && identity(s) === id && current(s)
    async function check(t: Turn, w: Worker): Promise<Look> {
      const row = s.rented?.project && r.link && !r.ended && !r.toolAsking && !r.asked
        ? await collect(s, w, r.thread, valid) : undefined
      if (!valid()) return unknown
      const at = now()
      const activity = row ? Date.parse(row.updatedAt) : NaN
      const usable = row && row.runs > (r.seenCount ?? 0) && row.runs >= t.runs &&
        activity >= t.activity && activity >= r.started - SNAPSHOT && activity >= at - CHECK && activity <= at &&
        at >= start && at - start <= SNAPSHOT
      if (row && usable && t.checked !== undefined && at >= t.checked && at - t.checked < CHECK && row.runs === t.runs) {
        t.activity = activity
        return { state: "busy", text: "", link: r.link, updatedAt: row.updatedAt, runCount: row.runs }
      }
      t.checked = undefined
      const real = await fallback(instance, start + MAX_WAIT, async () => valid() ? direct() : undefined)
      if (!real || !valid()) return unknown
      const stamp = Date.parse(real.updatedAt ?? "")
      if (row && usable && real.state === "busy" && real.runCount === row.runs && stamp === activity &&
        real.link === r.link && now() - start <= MAX_WAIT) t.checked = now()
      if (Number.isSafeInteger(real.runCount)) t.runs = Math.max(t.runs, real.runCount!)
      if (Number.isFinite(stamp) && stamp <= now()) t.activity = Math.max(t.activity, stamp)
      return real
    }
    const entry = turn
    entry.pending = check(entry, worker).finally(() => { entry.pending = undefined })
    return entry.pending
  }

  return Object.assign(poll, {
    changed(s: Server) {
      if (!awake(s) || workers.get(s.id)?.identity !== identity(s)) workers.delete(s.id)
    },
    invalidate(server: string, thread?: string) {
      if (thread === undefined) workers.delete(server)
      else workers.get(server)?.turns.delete(thread)
    },
  })
}

let script: string | undefined
export const pollRental = createRentalPoller({
  now: () => Date.now(),
  current(s) {
    const live = get("server", s.id)
    return !!live && awake(live) && identity(live) === identity(s)
  },
  async read(s, threads) {
    script ??= readFileSync(new URL("./rent-status.py", import.meta.url), "utf8")
    const input = JSON.stringify({ project: s.rented!.project, threads })
    const result = await run(s, 'python3 -I -c "$READER"', { READER: script }, input, SNAPSHOT)
    if (result.ok && !result.lost) return JSON.parse(result.out)
  },
})

// Sleep and wake can retain both the instance and its original creation time.
listen(c => {
  if (c.kind !== "server") return
  if ("gone" in c) pollRental.invalidate(c.gone)
  else pollRental.changed(c.doc)
})
