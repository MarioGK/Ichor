/**
 * What a restart must not lose while threads are cleared: the thread about to be settled is written down first
 * (`pendingThread`), and counted as cleared only once its server says so.
 */
import { all, get, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Routine } from "./types.ts"

type Item = NonNullable<Routine["threads"]>[number]

const record = (id: string) => {
  const r = get("routine", id)
  return r?.kind === "threads" ? r : undefined
}
const host = (server: string) => {
  const s = get("server", server)
  return s ? s.ssh ?? "@local" : `gone:${server}`
}
const same = (a: Item | undefined, b: Item) => !!a && a.thread === b.thread && host(a.server) === host(b.server)

/** Drops the intent of `item` from a record, if that is the one it still holds. */
function forget(id: string, item: Item) {
  const r = record(id)
  if (!r || !same(r.pendingThread, item)) return
  const { pendingThread: _, ...rest } = r
  save("routine", rest)
}

/** Counts `item` as cleared by this record, once, and drops its intent in the same write. */
function confirm(id: string, item: Item) {
  const r = record(id)
  if (!r) return
  const { pendingThread, ...rest } = r
  const threads = r.threads ?? []
  save("routine", {
    ...rest,
    threads: threads.some(x => same(x, item)) ? threads : [...threads, item],
    ...(pendingThread && !same(pendingThread, item) ? { pendingThread } : {}),
  })
}

/** Asks the server of a thread. A thread that is gone cannot be brought back, so it counts as not cleared. */
async function ask(item: Item): Promise<"settled" | "open" | "unknown"> {
  const s = get("server", item.server)
  if (!s) return "unknown"
  try {
    const info = await t3.threadInfo(s, item.thread)
    if (info.ok) return info.thread.settled ? "settled" : "open"
    return info.gone ? "open" : "unknown"
  } catch {
    return "unknown"
  }
}

/** Finds out what became of the thread a record was settling. Without an answer the record stays as it is. */
export async function reconcile(id: string): Promise<void> {
  const item = record(id)?.pendingThread
  if (!item) return
  const state = await ask(item)
  if (!same(record(id)?.pendingThread, item)) return
  if (state === "settled") confirm(id, item)
  else if (state === "open") forget(id, item)
}

export async function reconcileAll(): Promise<void> {
  for (const r of all("routine")) if (r.kind === "threads" && r.pendingThread) await reconcile(r.id)
}

/**
 * Settles one thread for the run `id`. The caller has just seen it unsettled, so an older intent for it never
 * took effect. `unsure` means that nobody knows whether it was cleared: the record keeps the intent, and as it
 * holds only one, the run must settle nothing more.
 */
export async function settleKept(id: string, item: Item): Promise<{ ok: true } | { ok: false; why?: string; unsure: boolean }> {
  for (const r of all("routine")) if (r.id !== id && r.kind === "threads") forget(r.id, item)
  const before = record(id)
  if (before) save("routine", { ...before, pendingThread: item })
  const res = await t3.settle({ server: item.server, thread: item.thread })
  const state = res.ok ? "settled" : await ask(item)
  if (state === "settled") {
    confirm(id, item)
    return { ok: true }
  }
  if (state === "open") forget(id, item)
  return { ok: false, why: res.ok ? undefined : res.why, unsure: state === "unknown" }
}
