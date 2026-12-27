import type { CollectionChangeEvent, DatabaseClient } from "@terrascale/sdk"
import { freshRead, missing } from "./write-queue.ts"

type Check = () => Promise<boolean>
export type Verify = (collection: string, id: string, current: () => boolean,
  take: (data: Record<string, unknown>) => void, forget: () => void) => void

/** Events without a revision need a fresh read. Keep the stream moving, bound
 * concurrent reads and remember at most one follow-up per in-flight key. */
function verification(db: DatabaseClient, refresh: () => void, removed: (key: string) => void): Verify {
  const waiting = new Map<string, Check>()
  const running = new Set<string>()
  function pump() {
    for (const [key, check] of waiting) {
      if (running.size >= 6) return
      if (running.has(key)) continue
      waiting.delete(key)
      running.add(key)
      void run(key, check).finally(() => {
        running.delete(key)
        pump()
      })
    }
  }
  async function run(key: string, check: Check) {
    if (await check().catch(() => false)) return
    await Bun.sleep(250)
    if (!waiting.has(key) && !await check().catch(() => false)) refresh()
  }
  return (collection, id, current, take, forget) => {
    if (waiting.size >= 512) return refresh()
    const key = collection + "/" + id
    waiting.set(key, async () => {
      if (!current()) return true
      const result = await db.collection(collection).get(id, freshRead)
      if (!current()) return true
      if (result.ok) {
        if (result.data?.id !== id || !result.data.data) return false
        take(result.data.data)
      } else if (missing(result.error)) {
        removed(key)
        forget()
      } else return false
      return true
    })
    pump()
  }
}

/** Start listening during setup. Only a snapshot begun after the connection
 * opens covers its gap. A late open or reconnect always requests another pass. */
export async function startSync(db: DatabaseClient, setup: () => Promise<void>, load: (removed: ReadonlySet<string>) => Promise<void>,
  receive: (event: CollectionChangeEvent<Record<string, unknown>>, verify: Verify) => void) {
  const controller = new AbortController()
  const ready = Promise.withResolvers<void>()
  let snapshotStarted = false, requested = false, refreshing = false
  // An old snapshot page must never restore a deletion confirmed mid-scan.
  let removed: Set<string> | undefined
  function refresh() {
    requested = true
    if (!refreshing) void catchUp()
  }
  async function catchUp() {
    refreshing = true
    await ready.promise
    let delay = 1000
    while (requested && !controller.signal.aborted) {
      requested = false
      try {
        removed = new Set()
        await load(removed)
        delay = 1000
      } catch (e) {
        console.error("TerraScale live refresh failed", e)
        requested = true
        await Bun.sleep(delay)
        delay = Math.min(30_000, delay * 2)
      } finally {
        removed = undefined
      }
    }
    refreshing = false
  }
  const verify = verification(db, refresh, key => removed?.add(key))
  async function follow() {
    while (!controller.signal.aborted) {
      try {
        const sub = db.subscribe({ signal: controller.signal, onOpen() { if (snapshotStarted) refresh() } })
        for await (const event of sub) {
          await ready.promise
          if (controller.signal.aborted) return
          receive(event, verify)
        }
        if (sub.error) console.error("The live connection to TerraScale ended:", sub.error.code)
      } catch (e) {
        console.error("TerraScale live subscription failed", e)
      }
      if (!controller.signal.aborted) await Bun.sleep(2000)
    }
  }
  void follow()
  try {
    await setup()
    snapshotStarted = true
    await load(new Set())
  } catch (error) {
    controller.abort()
    throw error
  } finally {
    ready.resolve()
  }
}
