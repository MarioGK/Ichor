/**
 * What a restart must not lose while threads are cleared: the thread about to be settled is written down first
 * (`pendingThread` for schedules, `lifecyclePending` for concurrent quest work), and counted as cleared only once its server says so.
 */
import { all, automationPaused, confirmWrite, get, manualOnly, newId, remove, save } from "./store.ts"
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
async function ask(item: Item, strict = false): Promise<"settled" | "open" | "unknown"> {
  const s = get("server", item.server)
  if (!s?.on || s.rented || s.agent?.revoked || (strict && s.load?.online === false)) return "unknown"
  try {
    const info = await t3.threadInfo(s, item.thread)
    const now = get("server", item.server)
    if (!now?.on || now.rented || now.agent?.revoked || now.agent?.joined !== s.agent?.joined || now.ssh !== s.ssh) return "unknown"
    if (info.ok) {
      if (info.thread.readOnly || info.thread.movedTo != null) return "unknown"
      if (strict && (info.thread.threadId !== item.thread || typeof info.thread.settled !== "boolean")) return "unknown"
      if (info.thread.threadId && info.thread.threadId !== item.thread) return "unknown"
      return info.thread.settled ? "settled" : "open"
    }
    return info.gone ? "open" : "unknown"
  } catch {
    return "unknown"
  }
}

const queues = new Map<string, Promise<void>>()

async function acquire(server: string, thread: string) {
  const machine = host(server)
  const key = JSON.stringify([machine, thread])
  const previous = queues.get(key)
  let release!: () => void
  const next = new Promise<void>(resolve => { release = resolve })
  queues.set(key, next)
  await previous
  const unlock = () => {
    if (queues.get(key) === next) queues.delete(key)
    release()
  }
  if (host(server) !== machine) {
    unlock()
    throw new Error("The thread server changed while waiting.")
  }
  return unlock
}

export async function withQuestThread<T>(server: string, thread: string, work: () => Promise<T>): Promise<T> {
  const unlock = await acquire(server, thread)
  try { return await work() } finally { unlock() }
}

const intents = (r?: Routine) => r?.lifecyclePending ?? (r?.pendingThread ? [r.pendingThread] : [])
const pendingFor = (item: Item) => all("routine").find(r => intents(r).some(x => same(x, item)))

// One durable document per burst. Removing an intent and adding its receipt is one write,
// even when several servers answer out of order.
function finishQuest(id: string, item: Item, settled: boolean) {
  const r = record(id)
  if (!r?.lifecyclePending?.includes(item)) return
  const lifecyclePending = r.lifecyclePending.filter(x => x !== item)
  const threads = [...(r.threads ?? [])]
  if (settled && !threads.some(x => same(x, item))) threads.push(item)
  if (!threads.length && !lifecyclePending.length) return remove("routine", id)
  save("routine", { ...r, lifecyclePending, threads, ended: Date.now(),
    changes: threads.length ? [`Settled ${threads.length} finished quest thread${threads.length === 1 ? "" : "s"}.`] : [],
    why: lifecyclePending.length ? "Waiting for confirmation from the thread server." : undefined })
  const history = all("routine").filter(x => x.lifecyclePending?.length === 0).sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at))
  for (const old of history.slice(40)) remove("routine", old.id)
}

async function resolveIntent(id: string, item: Item) {
  const current = () => intents(record(id)).includes(item)
  if (!current()) return
  const state = await ask(item, !!record(id)?.lifecyclePending)
  if (!current() || state === "unknown") return
  if (record(id)?.lifecyclePending) finishQuest(id, item, state === "settled")
  else if (state === "settled") confirm(id, item)
  else forget(id, item)
  await confirmWrite("routine", id)
  return state
}

export async function reconcile(id: string): Promise<void> {
  const r = record(id)
  if (!r) return
  for (const item of intents(r)) await withQuestThread(item.server, item.thread, () => resolveIntent(id, item))
}

export async function recoverQuestThreads(reopened?: (thread: string) => void, enabled: () => boolean = () => true) {
  const jobs = all("routine").flatMap(r => (r.lifecyclePending ?? []).map(item => ({ id: r.id, item })))
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
    for (let job; (job = jobs.pop());) {
      const { id, item } = job
      if (!enabled()) return
      try {
        const state = await withQuestThread(item.server, item.thread, async () => enabled() ? resolveIntent(id, item) : undefined)
        if (state === "open") reopened?.(item.thread)
      } catch (e) {
        console.warn("Could not recover quest thread intent", item.server, item.thread, e instanceof Error ? e.message : String(e))
      }
    }
  }))
}

export async function reconcileAll(): Promise<void> {
  for (const r of all("routine")) if (r.kind === "threads" && r.pendingThread) await reconcile(r.id)
  await recoverQuestThreads()
}

/** Caller holds the physical thread guard through inspection and submission. */
export async function settleQuestThread(item: Item, valid: () => boolean): Promise<{ ok: boolean; why?: string; unsure?: boolean }> {
  const machine = host(item.server)
  const joined = get("server", item.server)?.agent?.joined
  const allowed = () => {
    const s = get("schedule", "threads")
    const worker = get("server", item.server)
    return !automationPaused && !manualOnly && s?.on && !s.keep?.includes(item.thread) && !item.own
      && worker?.on && !worker.rented && !worker.agent?.revoked && worker.agent?.joined === joined
      && worker.load?.online !== false && host(item.server) === machine
  }
  if (!allowed()) return { ok: false, why: "Thread cleanup is paused or protected." }
  const pending = pendingFor(item)
  if (pending) {
    const prior = intents(pending).find(x => same(x, item))!
    const state = await resolveIntent(pending.id, prior)
    if (pendingFor(item)) return { ok: false, unsure: true }
    if (state === "settled") return { ok: true }
    // Do not act on a view captured before the outcome of an older write
    // was known. The next normal pass must recheck activity and ownership.
    return { ok: false, why: "Thread needs a fresh inspection." }
  }
  const history = () => all("routine").filter(r => r.kind === "threads" && r.state !== "undone")
  const receipt = history().find(r => r.threads?.some(x => same(x, item)))
  if (receipt) {
    const state = await ask(item, true)
    if (state === "settled") return { ok: true }
    if (state === "unknown") return { ok: false, unsure: true }
  }
  const at = Date.now()
  const batch = history().find(r => r.lifecyclePending && !r.undoneAt &&
    at - r.at < 60_000 && r.lifecyclePending.length + (r.threads?.length ?? 0) < 100)
  const r = batch ?? { id: newId(), project: "", kind: "threads" as const, state: "done" as const, at, lifecyclePending: [] }
  save("routine", { ...r, lifecyclePending: [...(r.lifecyclePending ?? []), item],
    why: "Waiting for confirmation from the thread server." })
  let submitted = false
  try {
    await confirmWrite("routine", r.id)
    if (!record(r.id)?.lifecyclePending?.includes(item) || !allowed() || !valid()) {
      return { ok: false, why: "Thread cleanup changed during inspection." }
    }
    submitted = true
    const res = await t3.settle(item)
    if (res.ok && !res.gone) {
      finishQuest(r.id, item, true)
      await confirmWrite("routine", r.id)
      return { ok: true }
    }
    // Even a missing thread counts as success to settle(), but cannot be restored.
    const state = await ask(item, true)
    if (state === "unknown") return { ok: false, unsure: true, why: res.why }
    finishQuest(r.id, item, state === "settled")
    await confirmWrite("routine", r.id)
    return state === "settled" ? { ok: true } : { ok: false, why: res.why ?? "Thread is still open." }
  } finally {
    if (!submitted) finishQuest(r.id, item, false)
  }
}

/**
 * Record the intent before the final safety checks. A skipped candidate releases
 * only its own intent. Once submitted, only a server answer can release it.
 */
export async function prepareSettlement(id: string, item: Item) {
  const unlock = await acquire(item.server, item.thread)
  try {
    const other = pendingFor(item)
    if (other) await resolveIntent(other.id, intents(other).find(x => same(x, item))!)
    const recorded = all("routine").some(r => r.lifecyclePending && r.state !== "undone" && r.threads?.some(x => same(x, item)))
    const blocked = !!pendingFor(item) || (recorded && await ask(item, true) !== "open")
    // Never persist a second intent for an already claimed identity, even briefly.
    if (blocked) return {
      item,
      [Symbol.dispose]: unlock,
      settle: () => ({ ok: false as const, unsure: false, why: "A quest settlement already covers this thread." }),
    }
    return await prepareLocked(id, item, unlock)
  } catch (error) {
    unlock()
    throw error
  }
}

async function prepareLocked(id: string, item: Item, unlock: () => void) {
  const before = record(id)
  if (before?.state !== "running" || before.pendingThread) throw new Error("Thread cleanup is no longer ready.")
  const check = () => {
    const current = record(id)
    if (current?.state !== "running" || current.pendingThread !== item) throw new Error("Thread cleanup changed during inspection.")
  }
  let submitted = false
  const cancel = () => {
    if (!submitted && record(id)?.pendingThread === item) forget(id, item)
  }
  save("routine", { ...before, pendingThread: item })
  try {
    await confirmWrite("routine", id)
    check()
  } catch (error) {
    cancel()
    throw error
  }
  return {
    item,
    [Symbol.dispose]() { try { cancel() } finally { unlock() } },
    settle() {
      check()
      if (get("schedule", "threads")?.keep?.includes(item.thread)) {
        return { ok: false as const, unsure: false, why: "The thread is already settled or protected." }
      }
      submitted = true
      return settleKept(id, item)
    },
  }
}

async function settleKept(id: string, item: Item): Promise<{ ok: true } | { ok: false; why?: string; unsure: boolean }> {
  const res = await t3.settle({ server: item.server, thread: item.thread })
  const state = res.ok && !res.gone ? "settled" : await ask(item)
  if (state === "settled") {
    confirm(id, item)
    await confirmWrite("routine", id)
    return { ok: true }
  }
  if (state === "open") {
    forget(id, item)
    await confirmWrite("routine", id)
  }
  return { ok: false, why: res.ok ? undefined : res.why, unsure: state === "unknown" }
}
