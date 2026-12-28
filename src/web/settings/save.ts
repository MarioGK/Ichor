/** Honest saving. One keeper for each setting, which lives on when its tab is closed, so that a change made without a connection still arrives. */
import { useEffect, useSyncExternalStore } from "react"
import { change, holds, onHello, useLiveStore, useMe, type Answer } from "../live.ts"

/** `here`: kept on this device only. `lost`: the device keeps nothing, so it holds until the page is closed. */
export type Kept = Answer | { ok: true; here: true; lost?: boolean }
export type Now<T> = {
  /** What the field shows. */
  shown: T
  state: "still" | "typing" | "saving" | "saved" | "here" | "lost" | "waiting" | "wrong" | "others"
  why?: string
  /** What it was before the last change. */
  before?: { value: T }
}

/** The same content, whatever the order of the fields. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every(k => same(x[k], y[k]))
}

export class Keeper<T> {
  now: Now<T>
  /** What Ichor has, as far as this page knows. */
  has: T
  /** It also changes with another setting beside it, so a new value is no news from somebody else. */
  follows = false
  private seq = 0
  private disposed = false
  private base: { value: T } | undefined
  private heardNew = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private forget: ReturnType<typeof setTimeout> | undefined
  private listeners = new Set<() => void>()
  constructor(
    value: T,
    public send: (v: T) => Kept | Promise<Kept>,
    private readonly ms = { saved: 2_500, others: 6_000, undo: 12_000 },
    private readonly onWait?: (value: T | undefined, waiting: boolean) => void,
    initialWaiting?: { value: T },
  ) {
    this.has = value
    this.now = initialWaiting && !same(initialWaiting.value, value)
      ? { shown: initialWaiting.value, state: "waiting", why: "Waiting to save." }
      : { shown: value, state: "still" }
    if (initialWaiting && same(initialWaiting.value, value)) this.onWait?.(undefined, false)
  }
  watch = (f: () => void) => { this.listeners.add(f); return () => { this.listeners.delete(f) } }
  look = () => this.now
  /** Whether it stands on a page right now. */
  get watched() { return this.listeners.size > 0 }
  private set(now: Now<T>, still?: number) {
    clearTimeout(this.timer)
    this.now = now
    this.onWait?.(now.state === "waiting" ? now.shown : undefined, now.state === "waiting")
    if (still) this.timer = setTimeout(() => { this.now = { ...this.now, state: "still", why: undefined }; this.tell() }, still)
    this.tell()
  }
  private tell() { for (const f of this.listeners) f() }

  /** Somebody writes. Nothing is sent yet. */
  type(value: T) { if (this.disposed) return; this.set({ ...this.now, shown: value, state: "typing", why: undefined }) }
  /** Back to what Ichor has. */
  drop() { if (this.disposed) return; this.seq++; this.base = undefined; this.set({ shown: this.has, state: "still" }) }

  /** Stops timers and ignores any late replies after an account switch or revocation. */
  dispose() {
    this.disposed = true
    this.seq++
    this.base = undefined
    clearTimeout(this.timer)
    clearTimeout(this.forget)
    this.listeners.clear()
  }

  /** Sends a value. The newest wins, and an old answer never says "Saved" for a newer value. */
  async keep(value = this.now.shown) {
    if (this.disposed) return
    const { state } = this.now
    if (same(value, this.has) && (state === "still" || state === "typing" || state === "saved" || state === "here" || state === "others")) {
      if (state === "typing" || !same(value, this.now.shown)) this.set({ ...this.now, shown: value, state: "still", why: undefined })
      return
    }
    const n = ++this.seq
    this.base ??= { value: this.has }
    this.heardNew = false
    this.set({ shown: value, state: "saving" })
    let a: Kept
    try { a = await this.send(value) } catch { a = { ok: false, why: "That did not work." } }
    if (this.disposed || n !== this.seq) return
    if (a.ok) {
      // Ichor may have written it in its own way, such as without spaces at the end. That came before this answer.
      if (!this.heardNew) this.has = value
      const before = this.base
      this.base = undefined
      const here = "here" in a, lost = here && "lost" in a && a.lost
      this.set({ shown: this.has, state: lost ? "lost" : here ? "here" : "saved", before }, lost ? undefined : this.ms.saved)
      clearTimeout(this.forget)
      kept++; for (const f of lists) f()
      this.forget = setTimeout(() => { this.now = { ...this.now, before: undefined }; this.tell() }, this.ms.undo)
    } else if ("offline" in a && a.offline) this.set({ shown: value, state: "waiting", why: a.why })
    else { this.base = undefined; this.set({ shown: value, state: "wrong", why: a.why }) }
  }
  again() { return this.keep(this.now.shown) }
  /** What it was before the last change. Once more brings the change back. */
  undo() { if (this.now.before) return this.keep(this.now.before.value) }

  /** What Ichor says it is now, from whoever changed it. */
  heard(value: T) {
    if (this.disposed || same(value, this.has)) return
    this.has = value
    const { state, shown } = this.now
    if (state === "saving") { this.heardNew = true; return }
    if (same(value, shown)) { if (state === "waiting" || state === "wrong") { this.seq++; this.base = undefined; this.set({ shown: value, state: "saved" }, this.ms.saved) } return }
    if (state === "typing") return this.set({ ...this.now, why: "Somebody else just changed this. Yours takes its place when you leave the field." })
    // Theirs is newer than what waits here, so it is not written over without asking.
    if (state === "waiting") { this.seq++; this.base = undefined; return this.set({ shown, state: "wrong", why: "Somebody else changed this while you had no connection." }) }
    if (state === "wrong") return
    if (this.follows) return this.set({ shown: value, state: "still" })
    this.set({ shown: value, state: "others" }, this.ms.others)
  }
  /** The tab opens: what happened while nobody looked is no news. */
  open(value: T) {
    if (this.disposed) return
    const { state } = this.now
    if (state === "still" || state === "saved" || state === "here" || state === "others") { if (!same(value, this.has)) { this.has = value; this.set({ shown: value, state: "still" }) } }
    else this.heard(value)
  }
  back() { if (!this.disposed && this.now.state === "waiting") void this.keep(this.now.shown) }
}

const WAIT_PREFIX = "ichor.setting.wait:"
const waitStorageKey = (account: string, key: string) => WAIT_PREFIX + JSON.stringify([account, key])

function readWaitingValue<T>(account: string, key: string): { value: T } | undefined {
  if (!account) return undefined
  try {
    if (typeof localStorage === "undefined") return undefined
    const raw = localStorage.getItem(waitStorageKey(account, key))
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as { value?: T }
    if (!parsed || typeof parsed !== "object" || !("value" in parsed)) return undefined
    return { value: parsed.value as T }
  } catch {
    return undefined
  }
}

function writeWaitingValue<T>(account: string, key: string, value: T | undefined, waiting: boolean) {
  if (!account) return
  try {
    if (typeof localStorage === "undefined") return
    const sk = waitStorageKey(account, key)
    if (waiting && value !== undefined) localStorage.setItem(sk, JSON.stringify({ value }))
    else localStorage.removeItem(sk)
  } catch {}
}

function clearStoredWaitingExcept(account?: string) {
  try {
    if (typeof localStorage === "undefined") return
    const drop: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k || !k.startsWith(WAIT_PREFIX)) continue
      try {
        const parsed = JSON.parse(k.slice(WAIT_PREFIX.length)) as unknown
        const owner = Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : ""
        if (account === undefined || !account || owner !== account) drop.push(k)
      } catch {
        drop.push(k)
      }
    }
    for (const k of drop) localStorage.removeItem(k)
  } catch {}
}

type KeeperEntry = { account: string; keeper: Keeper<any> }
const keepers = new Map<string, KeeperEntry>()
// The list shows values too, also those that only this device keeps.
let kept = 0
const lists = new Set<() => void>()
export const useKept = () => useSyncExternalStore(f => { lists.add(f); return () => { lists.delete(f) } }, () => kept, () => kept)
function clearKeepersExcept(account?: string) {
  clearStoredWaitingExcept(account)
  for (const [id, entry] of keepers) {
    if (account !== undefined && entry.account === account) continue
    entry.keeper.dispose()
    keepers.delete(id)
  }
}
onHello(({ userId }) => {
  const account = userId ?? ""
  clearKeepersExcept(account)
  for (const entry of keepers.values()) entry.keeper.back()
})
useLiveStore.subscribe((s, prev) => {
  if ((s.state === "locked" || s.state === "nogod") || (prev.me?.id && prev.me.id !== s.me?.id)) {
    clearKeepersExcept(s.me?.id)
  }
})
/** Whether loading a new version would lose something. Words that were left behind in a closed tab do not count, or the page would never be renewed. */
export const busy = (k: Keeper<any>) => k.now.state === "waiting" || k.now.state === "saving" || (k.now.state === "typing" && k.watched)
// A new version does not load itself over a change that has not arrived.
holds.add(() => [...keepers.values()].some(e => busy(e.keeper)))
/** What has not arrived yet. */
export const waiting = () => [...keepers.values()].filter(e => e.keeper.now.state === "waiting").length

export function useKeeper<T>(key: string, value: T, send: (v: T) => Kept | Promise<Kept>, follows = false): Keeper<T> {
  const account = useMe()?.id ?? ""
  const scopedKey = `${account}\0${key}`
  let entry = keepers.get(scopedKey)
  if (!entry) {
    const saved = readWaitingValue<T>(account, key)
    const keeper = new Keeper(
      value,
      send,
      undefined,
      (v, isWaiting) => writeWaitingValue(account, key, v, isWaiting),
      saved,
    )
    keepers.set(scopedKey, entry = { account, keeper })
  }
  const k = entry.keeper as Keeper<T>
  k.send = send
  k.follows = follows
  useSyncExternalStore(k.watch, k.look, k.look)
  const text = JSON.stringify(value)
  useEffect(() => { k.open(value) }, [k])
  useEffect(() => { k.heard(value) }, [k, text])
  return k
}

/** Keeps something on this device, and says whether it is really there afterwards. */
export function onDevice(write: () => void, there: () => boolean): Kept {
  try { write(); return there() ? { ok: true, here: true } : { ok: true, here: true, lost: true } } catch { return { ok: true, here: true, lost: true } }
}
export { change }
