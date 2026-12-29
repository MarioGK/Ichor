/** Exercise the production router and effects with synchronous history and animation clocks. */
import assert from "node:assert/strict"
import { mock } from "bun:test"

const win = new EventTarget()
const doc = Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} } })
const media = Object.assign(new EventTarget(), { matches: false })
const url = new URL("https://example.org/inbox")
const entries: { href: string; state: Record<string, unknown> | null }[] = [{ href: url.href, state: { keep: 7 } }]
let index = 0, mutations = () => {}, observing = false
const historyStub = {
  get state() { return entries[index]!.state },
  replaceState(state: Record<string, unknown> | null, _: string, path = url.href) {
    url.href = new URL(path, url).href
    entries[index] = { href: url.href, state }
  },
  pushState(state: Record<string, unknown> | null, title: string, path: string) {
    entries.length = ++index
    this.replaceState(state, title, path)
  },
}
Object.assign(globalThis, {
  window: win, document: doc, location: url, history: historyStub, HashChangeEvent: Event,
  addEventListener: win.addEventListener.bind(win), dispatchEvent: win.dispatchEvent.bind(win),
  removeEventListener: win.removeEventListener.bind(win), matchMedia: () => media,
  MutationObserver: class {
    constructor(callback: () => void) { mutations = callback }
    observe() { observing = true }
    disconnect() { observing = false }
  },
})
mock.module("wouter", () => ({ Router: () => null }))
mock.module("../../src/web/live.ts", () => ({
  liveSnapshot: () => ({ project: [], quest: [], seen: true }), onLive: () => () => {},
}))
const sounds: string[] = []
mock.module("../../src/web/effects/feel.ts", () => ({ routeSound: (_: string, to: string) => sounds.push(to) }))
const { where, go, onWhere } = await import("../../src/web/where.ts")
const { moveView, cancelView, routeDirection } = await import("../../src/web/effects/view-motion.ts")
const { savePrefs } = await import("../../src/web/effects/prefs.ts")
const board = "w/p/board", quest = "w/p/quest/q"
assert.equal(routeDirection(board, quest), 1)
assert.equal(routeDirection("/" + quest + "?tab=proof", board), -1)
assert.equal(routeDirection(quest + "/agent/t", quest), -1)

let previous = where()
const directions: number[] = []
onWhere(() => {
  const next = where()
  directions.push(routeDirection(previous, next))
  previous = next
})
function visit(i: number) {
  index = i
  url.href = entries[i]!.href
  win.dispatchEvent(new Event("popstate"))
}
go("settings")
go("inbox")
go("inbox")
assert.equal(entries.length, 3)
assert.equal(entries[0]!.state?.keep, 7)
visit(1)
visit(0)
visit(1)
visit(2)
assert.deepEqual(directions, [1, 1, -1, -1, 1, 1])
historyStub.replaceState({ ...historyStub.state, keep: 8 }, "")
go("servers", true)
assert.equal(historyStub.state?.keep, 8)
assert.equal(entries.length, 3)
visit(1)
visit(2)
assert.deepEqual(directions.slice(-3), [1, -1, 1])
assert.deepEqual(sounds, ["settings", "inbox"])
historyStub.pushState({ ...historyStub.state, ichorAdd: true }, "", url.href)
visit(2)
assert.equal(directions.length, 9)
assert.equal(historyStub.state?.ichorAdd, undefined)

// With native positions the router needs no metadata at all.
Object.assign(win, { navigation: { get currentEntry() { return { index } } } })
go("inbox")
assert.equal(historyStub.state, null)
visit(2)
visit(3)
assert.deepEqual(directions.slice(-2), [-1, 1])
console.log("Push, replace, repeated addresses, overlay Back and forward traversal passed")

const { settingsReturn } = await import("../../src/web/settings/origin.ts")
for (const native of [true, false]) {
  if (!native) Reflect.deleteProperty(win, "navigation")
  go("settings/look")
  go("skills")
  const skills = index
  assert.equal(settingsReturn("skills"), "settings/look")
  assert.equal(entries[skills]!.state?.ichorPosition, native ? undefined : skills)
  visit(skills - 1)
  assert.equal(settingsReturn("skills"), undefined)
  visit(skills)
  assert.equal(settingsReturn("skills"), "settings/look")
  assert.deepEqual(directions.slice(-2), [-1, 1])
}

class Motion {
  cancelled = false
  onfinish?: () => void
  oncancel?: () => void
  constructor(readonly frames: Keyframe[], readonly options: KeyframeAnimationOptions) {}
  cancel() { this.cancelled = true }
}
const plays: Motion[] = []
function element(child?: HTMLElement) {
  return {
    isConnected: true,
    contains(other: HTMLElement) { return Object.is(other, this) || other === child },
    animate(frames: Keyframe[], options: KeyframeAnimationOptions) {
      const motion = new Motion(frames, options)
      plays.push(motion)
      return motion
    },
  } as unknown as HTMLElement
}
const content = element(), selected = element()
function move(key: string, direction: -1 | 1 = 1) {
  moveView({ scope: "pane", key, direction, content, selected })
}
savePrefs({ strength: "strong", anyway: false })
move("a")
move("a")
assert.deepEqual(plays.map(p => p.options.id), ["ichor-view-content", "ichor-view-selection"])
assert.equal(plays[0]!.frames[0]!.translate, "8px")
assert.equal(plays[0]!.options.duration, 140)
assert.ok(plays[0]!.frames.every(f => f.easing === "steps(1, end)"))
assert.equal(plays[1]!.frames[0]!.backgroundPosition, "left bottom")
move("b", -1)
assert.ok(plays[0]!.cancelled && plays[1]!.cancelled)
assert.equal(plays[2]!.frames[0]!.translate, "-8px")
assert.equal(plays[3]!.frames[0]!.backgroundPosition, "right bottom")
plays[0]!.oncancel?.()
assert.ok(observing)
moveView({ scope: "outer", key: "1", content: element(content), selected: null, direction: 1 })
assert.ok(plays[2]!.cancelled)
moveView({ scope: "inner", key: "1", content, selected: null, direction: 1 })
assert.equal(plays.length, 5)
cancelView("outer")
assert.ok(plays[4]!.cancelled)
Object.assign(selected, { isConnected: false })
mutations()
assert.ok(plays[3]!.cancelled && !observing)
Object.assign(selected, { isConnected: true })
savePrefs({ strength: "none" })
move("c")
media.matches = true
savePrefs({ strength: "calm" })
move("d")
assert.equal(plays.length, 5)
savePrefs({ anyway: true })
move("e")
assert.equal(plays[5]!.frames[0]!.translate, "2px")
assert.equal(plays[5]!.options.duration, 84)
savePrefs({ strength: "wild" })
assert.ok(plays[5]!.cancelled && plays[6]!.cancelled)
move("f")
assert.equal(plays[7]!.frames[0]!.translate, "16px")
assert.equal(plays[7]!.options.duration, 168)
doc.hidden = true
doc.dispatchEvent(new Event("visibilitychange"))
assert.ok(plays[7]!.cancelled && plays[8]!.cancelled)
move("g")
doc.hidden = false
move("g")
assert.equal(plays.length, 9)
media.matches = false
savePrefs({ anyway: false })
move("h")
media.matches = true
media.dispatchEvent(new Event("change"))
assert.ok(plays[9]!.cancelled && plays[10]!.cancelled)
media.matches = false
move("i")
plays[11]!.onfinish?.()
plays[12]!.onfinish?.()
move("i")
assert.equal(plays.length, 13)
assert.equal(observing, false)
console.log("Stepped motion, selection, reversal, nesting, preferences, removal and completion passed")
