import { privateTable } from "./private-store.ts"
import { running } from "./servers.ts"
import { get } from "./store.ts"
import { settle, stop } from "./t3.ts"
import type { Run } from "./types.ts"

const SWEEP_MS = 15_000
type BehindRow = { thread: string; server: string; run: string; at: number }
const behindTable = privateTable<BehindRow>("behind")
const KEEP_MS = 7 * 86_400_000

export function leftBehind(r: Run) {
  behindTable.set(r.thread, { thread: r.thread, server: r.server, run: JSON.stringify(r), at: Date.now() })
}
const forget = (thread: string) => behindTable.del(thread)

const ending = new Set<string>()
export function sweep(now = Date.now()) {
  behindTable.delWhere(x => x.at < now - KEEP_MS)
  for (const { thread, server, run } of behindTable.all().slice(0, 50)) {
    const s = get("server", server)
    if (!s?.load?.online || now - s.load.at > 60_000 || (s.rented && s.rented.state !== "awake") || ending.has(thread)) continue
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

export async function behind(signal?: AbortSignal): Promise<void> {
  while (!signal?.aborted) {
    try { sweep() } catch (e) { console.error("Left behind:", e) }
    await Bun.sleep(SWEEP_MS)
  }
}
