import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { GodCaption } from "../../src/web/effects/god-caption.ts"
import type { MomentDetail } from "../../src/web/effects/types.ts"
import type { Quest } from "../../src/types.ts"

const quest: Quest = { id: "q", project: "a", n: 7, title: "Lamp", goal: "Repair", state: "posted", events: [], at: 1, round: 1 }
const leaders = new Map([["liv", { id: "liv", project: "a", name: "Liv" }], ["other", { id: "other", project: "b", name: "Else" }]])
let member = true, view = "chat", strength = "strong"
let refresh!: () => void
mock.module("../../src/web/live.ts", () => ({
  onLive(f: () => void) { refresh = f; return () => {} },
  projectHeard: (id: string) => member && id === "a",
  questHeard: (id: string) => id === quest.id ? quest : undefined,
  leaderHeard: (id: string) => leaders.get(id),
}))
mock.module("../../src/web/where.ts", () => ({ where: () => "w/a" }))
mock.module("../../src/web/routes.ts", () => ({ parseRoute: () => ({ at: "w", id: "a", view }) }))
mock.module("../../src/web/effects/prefs.ts", () => ({
  prefs: () => ({ strength }), subscribePrefs: () => () => {},
}))

// Exercise the real queue, presenter, reading clock and live log with no browser dependency.
class NodeStub {
  dataset = {}
  children: NodeStub[] = []
  get childElementCount() { return this.children.length }
  get firstElementChild() { return this.children[0] }
  matches() { return false }
  append(...items: NodeStub[]) { this.children.push(...items) }
  parent?: NodeStub
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this)
  }
  replaceChildren(...items: NodeStub[]) {
    this.children = items
    for (const child of items) child.parent = this
  }
}
class Observer { observe() {} disconnect() {} }
const host = new NodeStub()
Object.assign(globalThis, {
  window: new EventTarget(), ResizeObserver: Observer, MutationObserver: Observer,
  document: Object.assign(new EventTarget(), {
    hidden: false, hasFocus: () => true, querySelector: () => null, createElement: () => new NodeStub(),
  }),
})
const { queueGodCaption, captionMoment, captionNews, mountCaptions } = await import("../../src/web/effects/caption-queue.ts")
const { subscribeGodCaption, dismissGodCaption } = await import("../../src/web/effects/god-caption.ts")
const { replayResult } = await import("../../src/web/effects/replay-result.ts")
const unmount = mountCaptions(host as unknown as HTMLElement)
let current: GodCaption | null = null
const off = subscribeGodCaption("a", value => { current = value })
function read(): GodCaption {
  assert.ok(current)
  return current
}
function dismiss() { dismissGodCaption(read().id) }
function empty() {
  assert.equal(current, null)
  assert.equal(host.childElementCount, 0)
}
const post: MomentDetail = { name: "posted", questId: "q", project: "a" }
const level: MomentDetail = { name: "level", leaderId: "liv", level: 4, project: "a" }
try {
  for (const stateLabel of ["Planning", "Working"]) {
    const accepted = queueGodCaption(post)
    assert.equal(accepted.captionQueued, true)
    const log = host.firstElementChild
    assert.ok(log)
    captionMoment({ ...post, name: "taken", stateLabel, captionOnly: stateLabel === "Working" })
    assert.equal(read().moment, "posted")
    assert.equal(read().title, "Lamp")
    assert.equal(read().questN, 7)
    assert.equal(host.firstElementChild, log)
    dismiss()
    assert.equal(read().state, stateLabel)
    dismiss()
    assert.equal(captionMoment({ ...accepted, silent: true }), true)
    assert.equal(replayResult(accepted, { ...quest, state: "working" }, true), undefined)
    empty()
  }
  assert.equal(queueGodCaption(level).captionQueued, true)
  assert.equal(read().questId, undefined)
  assert.equal(read().leaderName, "Liv")
  assert.equal(read().level, 4)
  assert.match(read().text, /Liv reached level 4/)
  dismiss()
  assert.ok(captionMoment({ ...level, project: undefined, level: undefined }))
  assert.equal(read().project, "a")
  dismiss()
  for (const invalid of [
    { ...level, leaderId: undefined }, { ...level, leaderId: "missing" }, { ...level, leaderId: "other" },
    { ...level, project: "b" }, { ...level, questId: "gone" }, { ...post, leaderId: "missing" },
    { ...post, questId: undefined }, { ...post, project: "b" },
  ]) {
    assert.equal(queueGodCaption(invalid).captionQueued, undefined)
    assert.equal(captionMoment(invalid), false)
  }
  empty()
  queueGodCaption(post)
  queueGodCaption(level)
  leaders.delete("liv")
  refresh()
  dismiss()
  empty()
  queueGodCaption(post)
  member = false
  refresh()
  assert.equal(captionMoment(post), false)
  empty()
  member = true

  quest.events = [{ what: "taken", at: 10 }]
  queueGodCaption(post)
  for (let i = 0; i < 2; i++) queueGodCaption({ ...post, name: "taken", silent: true, missed: false })
  captionNews({ quest: "q", project: "a", kind: "part", at: 10 })
  assert.equal(read().moment, "posted")
  dismiss()
  const first = read().id
  dismiss()
  assert.notEqual(read().id, first)
  dismiss()
  empty()
  queueGodCaption(post)
  for (const name of ["judge", "back"] as const) queueGodCaption({ ...post, name, missed: true, silent: true })
  dismiss()
  assert.equal(read().moment, "back")
  dismiss()
  empty()
  queueGodCaption({ ...post, name: "back", repairCount: 2 })
  queueGodCaption({ ...post, name: "wound", repairCount: 2 })
  assert.match(read().text, /2 problems/)
  dismiss()
  empty()
  queueGodCaption({ ...post, name: "asks", decision: "release" })
  assert.equal(read().decision, "release")
  dismiss()
  queueGodCaption({ ...post, name: "delivered", ended: 20, report: false, impact: { confirmedLive: true } })
  assert.equal(read().confirmedLive, true)
  assert.equal(read().report, false)
  dismiss()
  captionNews({ quest: "q", project: "a", kind: "live", at: 20 })
  captionMoment({ ...post, name: "delivered", ended: 19 })
  empty()
  strength = "none"
  assert.equal(queueGodCaption(post).captionQueued, undefined)
  strength = "strong"
  assert.equal(queueGodCaption({ ...post, sample: document.createElement("div") }).captionQueued, undefined)
  view = "board"
  assert.equal(queueGodCaption(post).captionQueued, undefined)
  empty()
} finally {
  off()
  unmount()
}
console.log("God chat owns each accepted caption once, including authorized Leader levels and ordered arrivals")
