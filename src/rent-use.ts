/**
 * How well each rented machine was used while it was awake, day by day: how full its cores were, the tests that ran there,
 * and what that cost. It is kept after a machine is ended, so that one can see whether renting was worth its money.
 */
import { privateTable } from "./private-store.ts"

/** The days of Agent 37, which counts by UTC. */
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10)

export type Used = { server: string; day: string; project: string; kind: string; made: number; last: number; awake_ms: number; work_ms: number; tests: number; test_ms: number; usd: number }
const used = privateTable<Used>("rent_use")
const keyOf = (server: string, day: string) => `${server}\0${day}`

/** The last minutes of each machine, to see whether it is hardly used right now. */
const lately = new Map<string, { at: number; part: number }[]>()
/** Trials may shorten it. */
export const timing = { latelyMs: 3 * 60_000 }

type Look = { server: string; project: string; kind: string; made: number; ms: number; /** Cores at work, as a part of all it has. */ part: number; usd: number }
const waiting = new Map<string, Look>()
let written = 0
function flush(now: number) {
  written = now
  const day = dayOf(now)
  for (const x of waiting.values()) {
    const id = keyOf(x.server, day)
    const cur = used.get(id) ?? {
      server: x.server,
      day,
      project: x.project,
      kind: x.kind,
      made: x.made,
      last: now,
      awake_ms: 0,
      work_ms: 0,
      tests: 0,
      test_ms: 0,
      usd: 0,
    }
    used.set(id, {
      ...cur,
      last: now,
      awake_ms: cur.awake_ms + Math.round(x.ms),
      work_ms: cur.work_ms + x.ms * x.part,
      usd: cur.usd + x.usd,
    })
  }
  waiting.clear()
}
/** Counts the time since the last look. Written down once a minute, because it is only for people. */
export function count(looks: Look[], now = Date.now()) {
  for (const x of looks) {
    const part = Math.min(1, Math.max(0, x.part)), w = waiting.get(x.server)
    waiting.set(x.server, w ? { ...x, ms: w.ms + x.ms, part: (w.part * w.ms + part * x.ms) / Math.max(1, w.ms + x.ms), usd: w.usd + x.usd } : { ...x, part })
    lately.set(x.server, [...(lately.get(x.server) ?? []).filter(y => now - y.at < timing.latelyMs), { at: now, part }])
  }
  if (now - written > 60_000) flush(now)
}

/** A test ran there for so long. */
export function tested(server: string, ms: number, now = Date.now()) {
  flush(now)
  const id = keyOf(server, dayOf(now))
  const cur = used.get(id)
  if (!cur) return
  used.set(id, { ...cur, tests: cur.tests + 1, test_ms: cur.test_ms + Math.round(ms) })
}

/** How full its cores were in the last minutes, or nothing while that is not known for `long` enough. */
export function full(server: string, now = Date.now(), long = timing.latelyMs * 0.7): number | undefined {
  const l = (lately.get(server) ?? []).filter(y => now - y.at < timing.latelyMs)
  if (!l.length || now - l[0]!.at < long) return undefined
  return l.reduce((n, y) => n + y.part, 0) / l.length
}
/** It slept, so what was before says nothing. */
export const forget = (server: string) => void lately.delete(server)

/** What this machine did today. */
export const usedOf = (server: string, now = Date.now()) => used.get(keyOf(server, dayOf(now)))
export const usedSince = (at: number) => used.all().filter(r => r.last > at).sort((a, b) => a.made - b.made)
