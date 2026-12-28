/** Exercise the shared capture listeners and real preference/UI store in isolation.
 * Browser checks supply native input. Here we control every gap and timeout. */
import assert from "node:assert/strict"

const listeners = new Map<string, ((event: object) => void)[]>()
const win = {
  addEventListener(type: string, fn: (event: object) => void, options?: AddEventListenerOptions) {
    if (/^(pointer|mouse|touch|key|click|scroll)/.test(type)) {
      assert.ok(options?.capture && options.passive, type)
    }
    const handlers = listeners.get(type) ?? []
    handlers.push(fn)
    listeners.set(type, handlers)
  },
}
function fire(type: string, fields = {}) {
  const handlers = listeners.get(type)
  assert.ok(handlers && handlers.length, type)
  for (const fn of handlers) fn({ type, isTrusted: true, ...fields })
}
let writing = false
const doc = Object.assign(new EventTarget(), {
  documentElement: { dataset: {} }, hidden: false, activeElement: { matches: () => writing },
})
let now = 0, id = 0
const timers = new Map<number, { at: number, run: () => void }>()
function advance(ms = 0) {
  now += ms
  for (const [key, timer] of timers) {
    if (timer.at > now) continue
    timers.delete(key)
    timer.run()
  }
}
const storage = new Map<string, string>()
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
} })
Object.assign(globalThis, {
  window: win, document: doc,
  setTimeout(run: () => void, ms: number) {
    timers.set(++id, { at: now + ms, run })
    return id
  },
  clearTimeout(key: number) { timers.delete(key) },
})
const { prefs, savePrefs, subscribePrefs } = await import("../../src/web/effects/prefs.ts")
const { offerSound, dismissOffer, feastUiSnapshot, subscribeFeastUi } = await import("../../src/web/effects/say.ts")
const visible = () => feastUiSnapshot().offer
function untouched() {
  assert.deepEqual([visible(), prefs().offered, prefs().sound], [false, false, false])
}
function freshDevice() {
  assert.equal(timers.size, 0)
  storage.clear()
  fire("storage", { key: "effects", newValue: null })
  untouched()
}
const finger = { pointerId: 8, pointerType: "touch" }
const enter = { code: "Enter", key: "Enter" }
const space = { code: "Space", key: " " }
const mouse = { button: 0 }
let shown = 0
const stop = subscribeFeastUi(() => { if (visible()) shown++ })
fire("pointerdown", finger)
fire("touchstart", { touches: [1] })
offerSound()
offerSound()
advance(20_000)
untouched()
fire("pointerup", finger)
fire("touchend", { touches: [] })
advance(5)
untouched()
fire("mousedown", mouse)
fire("mouseup", mouse)
advance(5)
untouched()
const again = subscribePrefs(offerSound)
fire("click", { detail: 1 })
offerSound()
untouched()
advance()
again()
assert.equal(shown, 1)
assert.ok(visible() && prefs().offered && !prefs().sound)
assert.equal(JSON.parse(storage.get("effects")!).offered, true)
dismissOffer(false)
dismissOffer(true)
offerSound()
assert.ok(!visible() && !prefs().sound && prefs().offered)
stop()
freshDevice()

fire("pointerdown", finger)
fire("pointerdown", { pointerId: 9 })
fire("pointerup", finger)
fire("pointerup", { pointerId: 9 })
offerSound()
fire("click", { detail: 1, pointerId: 9 })
advance()
untouched()
fire("click", { detail: 1, pointerId: finger.pointerId })
advance()
assert.ok(visible())
dismissOffer(false)
freshDevice()

fire("keydown", enter)
fire("keydown", { ...enter, repeat: true })
fire("keydown", space)
offerSound()
fire("click", { detail: 0 })
fire("keyup", enter)
advance(1000)
untouched()
fire("keyup", space)
untouched()
fire("click", { detail: 0 })
untouched()
advance()
assert.ok(visible())
dismissOffer(true)
assert.ok(prefs().sound && prefs().offered && !visible())
savePrefs({ sound: false })
offerSound()
assert.ok(!visible())
freshDevice()

fire("pointerdown", finger)
fire("pointerdown", { pointerId: 9 })
fire("touchstart", { touches: [1, 2] })
offerSound()
fire("pointercancel", finger)
fire("touchcancel", { touches: [2] })
advance(1000)
untouched()
fire("scroll")
fire("pointercancel", { pointerId: 9 })
fire("touchcancel", { touches: [] })
advance(100)
untouched()
advance(100)
assert.ok(visible())
advance(14_999)
assert.ok(visible())
advance(1)
dismissOffer(true)
assert.ok(!visible() && prefs().offered && !prefs().sound)
freshDevice()

fire("mousedown", mouse)
offerSound()
dismissOffer(true)
fire("mouseup", mouse)
advance(1000)
untouched()
fire("pointerdown", { pointerId: 1, pointerType: "mouse" })
fire("mousedown", mouse)
offerSound()
fire("pointermove", { pointerId: 1, pointerType: "mouse", buttons: 0 })
advance(1000) // Released outside the window, no click.
assert.ok(visible())
dismissOffer(false)
freshDevice()
fire("pointerdown", finger)
offerSound()
fire("pointerup", finger)
advance(1000) // No click after a drag.
assert.ok(visible())
fire("hashchange")
assert.ok(!visible())
freshDevice()

for (const event of ["hashchange", "popstate", "pagehide", "blur", "hidden"]) {
  fire("keydown", space)
  offerSound()
  if (event === "hidden") {
    doc.hidden = true
    doc.dispatchEvent(new Event("visibilitychange"))
    offerSound()
    doc.hidden = false
  } else fire(event)
  if (event === "hashchange" || event === "popstate") fire("keyup", space)
  advance()
  untouched()
  offerSound()
  assert.ok(visible(), event)
  dismissOffer(false)
  freshDevice()
}

writing = true
offerSound()
untouched()
writing = false
fire("mousedown", mouse)
offerSound()
writing = true
fire("mouseup", mouse)
fire("click", { detail: 1 })
advance()
untouched()
writing = false
fire("keydown", enter)
offerSound()
fire("storage", { key: "effects", newValue: JSON.stringify({ offered: true }) })
fire("keyup", enter)
advance()
assert.ok(!visible() && prefs().offered)
freshDevice()
fire("keydown", enter)
offerSound()
savePrefs({ sound: true })
fire("keyup", enter)
advance()
assert.ok(!visible() && prefs().sound)
freshDevice()
const unsubscribe = subscribeFeastUi(() => { if (visible()) dismissOffer(false) })
offerSound()
unsubscribe()
assert.ok(!visible() && prefs().offered && !prefs().sound)
freshDevice()
offerSound()
savePrefs({ sound: true })
assert.ok(!visible() && prefs().sound)
assert.equal(timers.size, 0)
console.log("Sound offer deferred through activation, coalesced, cancelled, expired and answered once.")
