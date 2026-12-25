/**
 * Threads that a lost server may still run when it comes back, although their work went on elsewhere. They are ended then,
 * so that nothing is done twice. Written down, because Ichor may start again meanwhile.
 */
import { Database } from "bun:sqlite"
import { chmodSync } from "node:fs"
import { running } from "./servers.ts"
import { get, home } from "./store.ts"
import { settle, stop } from "./t3.ts"
import type { Run } from "./types.ts"

const SWEEP_MS = 15_000
const db = new Database(`${home}/spread.db`, { create: true })
chmodSync(`${home}/spread.db`, 0o600)
db.run("PRAGMA journal_mode = WAL")
db.run("CREATE TABLE IF NOT EXISTS behind (thread TEXT PRIMARY KEY, server TEXT, run TEXT, at INTEGER)")
const KEEP_MS = 7 * 86_400_000

/** The work of this run goes on elsewhere, but its server could not be told to end it. */
export function leftBehind(r: Run) {
  db.run("INSERT OR REPLACE INTO behind VALUES (?, ?, ?, ?)", [r.thread, r.server, JSON.stringify(r), Date.now()])
}
const forget = (thread: string) => db.run("DELETE FROM behind WHERE thread = ?", [thread])

const ending = new Set<string>()
/** Ends what a server still does for parts that went on elsewhere, so that nothing is done twice. */
export function sweep(now = Date.now()) {
  db.run("DELETE FROM behind WHERE at < ?", [now - KEEP_MS])
  for (const { thread, server, run } of db.query<{ thread: string; server: string; run: string }, []>("SELECT thread, server, run FROM behind LIMIT 50").all()) {
    const s = get("server", server)
    if (!s?.load?.online || now - s.load.at > 60_000 || (s.rented && s.rented.state !== "awake") || ending.has(thread)) continue
    // Somebody wrote into it again meanwhile, so it is at work for good reason.
    if (running(server).some(r => r.thread === thread)) { forget(thread); continue }
    ending.add(thread)
    const r = JSON.parse(run) as Run
    void (async () => {
      let ended = (await settle(r)).ok
      if (!ended) { ended = true; await stop(r, x => { if (!x.ok) ended = false }) }
      if (ended) forget(thread)
    })().catch(e => console.warn("A thread that was left behind could not be ended:", e instanceof Error ? e.message : e))
      .finally(() => ending.delete(thread))
  }
}

export async function behind(): Promise<never> {
  for (;;) {
    try { sweep() } catch (e) { console.error("Left behind:", e) }
    await Bun.sleep(SWEEP_MS)
  }
}
