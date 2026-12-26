/**
 * How well each rented machine was used while it was awake, day by day: how full its cores were, the tests that ran there,
 * and what that cost. It is kept after a machine is ended, so that one can see whether renting was worth its money.
 */
import { Database } from "bun:sqlite"
import { chmodSync } from "node:fs"
import { home } from "./store.ts"

const path = `${home}/rent-use.db`
const db = new Database(path, { create: true })
chmodSync(path, 0o600)
db.run("PRAGMA journal_mode = WAL")
// Enough with a WAL, and a slow disk does not hold up everything else.
db.run(`PRAGMA synchronous = ${process.env.ICHOR_TEST ? "OFF" : "NORMAL"}`)
db.run("CREATE TABLE IF NOT EXISTS used (server TEXT, day TEXT, project TEXT, kind TEXT, made INTEGER, last INTEGER, awake_ms INTEGER DEFAULT 0, work_ms REAL DEFAULT 0, tests INTEGER DEFAULT 0, test_ms INTEGER DEFAULT 0, usd REAL DEFAULT 0, PRIMARY KEY (server, day))")
/** The days of Agent 37, which counts by UTC. */
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10)

export type Used = { server: string; day: string; project: string; kind: string; made: number; last: number; awake_ms: number; work_ms: number; tests: number; test_ms: number; usd: number }
const one = db.query<Used, [string, string]>("SELECT * FROM used WHERE server = ? AND day = ?")
const every = db.query<Used, [number]>("SELECT * FROM used WHERE last > ? ORDER BY made")

/** The last minutes of each machine, to see whether it is hardly used right now. */
const lately = new Map<string, { at: number; part: number }[]>()
/** Trials may shorten it. */
export const timing = { latelyMs: 3 * 60_000 }

type Look = { server: string; project: string; kind: string; made: number; ms: number; /** Cores at work, as a part of all it has. */ part: number; usd: number }
const waiting = new Map<string, Look>()
let written = 0
function flush(now: number) {
  written = now
  for (const x of waiting.values()) {
    db.run("INSERT OR IGNORE INTO used (server, day, project, kind, made, last) VALUES (?, ?, ?, ?, ?, ?)", [x.server, dayOf(now), x.project, x.kind, x.made, now])
    db.run("UPDATE used SET last = ?, awake_ms = awake_ms + ?, work_ms = work_ms + ?, usd = usd + ? WHERE server = ? AND day = ?", [now, Math.round(x.ms), x.ms * x.part, x.usd, x.server, dayOf(now)])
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
  db.run("UPDATE used SET tests = tests + 1, test_ms = test_ms + ? WHERE server = ? AND day = ?", [Math.round(ms), server, dayOf(now)])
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
export const usedOf = (server: string, now = Date.now()) => one.get(server, dayOf(now)) ?? undefined
export const usedSince = (at: number) => every.all(at)
