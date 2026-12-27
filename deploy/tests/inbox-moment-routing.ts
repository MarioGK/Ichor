/** Exercise both stage entry points. Record the handoff to the Inbox
 * renderer against a controlled route and live snapshot without a canvas. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { captionFor, captionMs } from "../../src/web/effects/captions.ts"
import { createReplay } from "../../src/web/effects/replay.ts"
import { MOMENT_INFO, type MomentDetail } from "../../src/web/effects/types.ts"

let route = "inbox", focused = true, mounted = true
const app = { matches: () => false, hasAttribute: () => false }
const page = { closest: () => null }
const win = new EventTarget()
Object.assign(globalThis, {
  window: win,
  document: Object.assign(new EventTarget(), {
    hidden: false, hasFocus: () => focused, documentElement: { dataset: {} },
    querySelectorAll: () => [],
    querySelector: (s: string) => s === ".app" ? app : s === ".ib-page" && mounted ? page : null,
  }),
  cancelAnimationFrame: () => {},
  addEventListener: win.addEventListener.bind(win),
})
const project = { id: "p", projectOwner: true }
const live = {
  me: { id: "me", role: "member" }, project: [project],
  quest: [1, 2, 3].map(n => ({ id: "q" + n, n, project: "p", title: "Renamed after the event" })),
}
mock.module("../../src/web/live.ts", () => ({
  liveSnapshot: () => live,
  questHeard: (id: string) => live.quest.find(q => q.id === id),
  projectHeard: (id: string) => live.project.some(p => p.id === id),
  leaderHeard: () => undefined,
  onLive: () => () => {},
}))
mock.module("../../src/web/where.ts", () => ({ where: () => route }))
const events: { d: MomentDetail; state: string; text: string; ms: number; at: number }[] = []
let visible = 0
mock.module("../../src/web/effects/inbox-moment.ts", () => ({
  illustrateInbox() { assert.fail("An offscreen update used the visible-card illustration") },
  showInboxMoment(d: MomentDetail, state: string, text: string, ms: number) {
    events.push({ d, state, text, ms, at: performance.now() })
    visible++
  },
  clearInboxMoments() { visible = 0 },
}))
const { triggerMoment, playReplay, cancelActive, engineStatus, takeWaiting } = await import("../../src/web/effects/stage.ts")
const { savePrefs } = await import("../../src/web/effects/prefs.ts")
const { feastUiSnapshot } = await import("../../src/web/effects/say.ts")
savePrefs({ strength: "strong", sound: false })
const detail = (name: MomentDetail["name"], n: number): MomentDetail => ({
  name, questId: "q" + n, questN: n, project: "p", questTitle: "Original " + n,
})
const first = detail("wound", 1)
triggerMoment(first)
first.questTitle = "Changed"
triggerMoment(detail("wound", 2))
triggerMoment(detail("back", 2))
triggerMoment({ ...detail("stuck", 3), why: "private diagnostics 1234" })
assert.deepEqual(events.map(e => [e.d.name, e.d.questId]), [
  ["wound", "q1"], ["wound", "q2"], ["back", "q2"], ["stuck", "q3"],
])
assert.equal(engineStatus().queued, 0)
assert.equal(feastUiSnapshot().status, undefined)
assert.equal(events[0]!.d.questTitle, "Original 1")
assert.match(events[0]!.text, /problem/i)
assert.match(events[2]!.text, /Angel/)
assert.doesNotMatch(events[3]!.text, /private diagnostics/)
focused = false
assert.deepEqual(takeWaiting(), [])
cancelActive("foreground-pause")
assert.equal(visible, 4, "blur must preserve the current Inbox caption and all waiting occurrences")
cancelActive()
assert.equal(visible, 0)

assert.equal(playReplay(first), false)
focused = true
route = "inbox/entry"
const replay = createReplay(playReplay, () => true)
for (const [i, name] of (["back", "wound", "stuck"] as const).entries()) {
  const d = detail(name, i + 1)
  if (!i) d.questTitle += " with a long explanation that needs more than four seconds to read"
  replay.push({ ...d, silent: true })
}
replay.resume()
assert.equal(events.length, 5)
const end = performance.now() + 4000
while (replay.pending() && performance.now() < end) await Bun.sleep(25)
assert.deepEqual(events.slice(4).map(e => e.d.name), ["back", "wound", "stuck"])
assert.ok(events[4]!.ms > 4000)
for (const [i, e] of events.entries()) {
  assert.equal(e.state, e.d.name === "back" ? "Working" : MOMENT_INFO[e.d.name].label)
  assert.equal(e.text, captionFor(e.d))
  assert.equal(e.ms, captionMs(e.state + " " + e.text))
  assert.ok(e.text.includes("#" + e.d.questN) && e.text.includes("Original " + e.d.questN))
  const words = (e.state + " " + e.text).trim().split(/\s+/).length
  assert.ok(e.ms >= Math.max(4000, 1000 + words * 1000 / 3))
  if (i >= 4) assert.ok(e.d.silent)
  if (i > 4) assert.ok(e.at - events[i - 1]!.at >= 690)
}
assert.equal(feastUiSnapshot().status, undefined)
cancelActive("foreground-pause")
assert.equal(visible, 3)
route = "menu"
win.dispatchEvent(new Event("hashchange"))
assert.equal(visible, 0)
triggerMoment(first)
assert.deepEqual(takeWaiting(), [first])
route = "inbox"
mounted = false
triggerMoment(first)
assert.deepEqual(takeWaiting(), [first])
mounted = true
project.projectOwner = false
triggerMoment(first)
assert.ok(playReplay(first))
project.projectOwner = true
live.quest.shift()
assert.ok(playReplay(first))
assert.equal(events.length, 7)
const waiting = { ...detail("stuck", 2), stateLabel: "Waiting", stateExplanation: "Recovery will resume automatically." }
triggerMoment(waiting)
assert.equal(visible, 1)
assert.equal(events.at(-1)?.state, waiting.stateLabel)
assert.equal(events.at(-1)?.text, 'Quest #2 "Original 2" — Recovery will resume automatically.')
assert.ok(playReplay({ ...waiting, silent: true, stateExplanation: "Waiting: Recovery will resume automatically." }))
assert.equal(events.at(-1)?.state, "Waiting")
assert.equal(events.at(-1)?.text, events.at(-2)?.text, "replay must not repeat the heading in the body")
assert.equal(events.at(-1)?.ms, events.at(-2)?.ms)
assert.doesNotMatch(events.at(-1)!.text, /is stuck/i)
win.dispatchEvent(new Event("pagehide"))
assert.equal(visible, 0)
triggerMoment(waiting)
assert.equal(visible, 1)
savePrefs({ strength: "none" })
assert.equal(visible, 0)
triggerMoment(detail("wound", 2))
assert.ok(playReplay(detail("stuck", 3)))
assert.equal(feastUiSnapshot().status?.text, "Quest 3 is stuck")
assert.equal(events.length, 10)
assert.equal(visible, 0)
cancelActive()
console.log("Inbox routing: foreground identities, silent replay cadence, reading time, cancellation, access, None and other routes")
