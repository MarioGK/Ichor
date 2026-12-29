/** Exercise the real hello, pending delivery and replay handlers with a controlled foreground. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { verifiedRelease } from "../effect-release-fixture.ts"
import type { Quest } from "../../src/types.ts"
import type { LiveHello } from "../../src/web/live.ts"
import type { MomentDetail } from "../../src/web/effects/types.ts"

const win = new EventTarget()
const doc = Object.assign(new EventTarget(), {
  hidden: true, hasFocus: (): boolean => !doc.hidden, documentElement: { dataset: {} },
  querySelector: (s: string) => s === ".app" ? {} : null,
})
Object.assign(globalThis, {
  window: win, document: doc, addEventListener: win.addEventListener.bind(win),
  matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
})
let now = 0
Object.defineProperty(performance, "now", { configurable: true, value: () => now })
const quests = new Map<string, Quest>()
const receipts: number[] = [], shown: MomentDetail[] = [], claimed: string[] = []
const site = "https://example.invalid"
let live = true, access = true
let hello: ((h: LiveHello) => void) | undefined
let moment!: (m: MomentDetail) => void
let feast!: (at: number) => void
mock.module("../../src/web/live.ts", () => ({
  liveSnapshot: () => ({}), currentFeast: () => undefined,
  projectHeard: (id: string) => access && id === "a",
  projectLiveHeard: (id: string) => access && live && id === "a" ? site : undefined,
  questHeard: (id: string) => quests.get(id), questsHeard: () => quests.values(),
  onHello: (f: typeof hello) => { hello ??= f; return () => {} },
  onMoment: (f: typeof moment) => { moment = f }, onFeastUpdate: (f: typeof feast) => { feast = f },
  order: (name: string, data: { at: number }) => { assert.equal(name, "feast"); receipts.push(data.at) },
}))
mock.module("../../src/web/where.ts", () => ({ where: () => "" }))
mock.module("../../src/web/routes.ts", () => ({ parseRoute: () => ({ at: "all" }) }))
mock.module("../../src/web/game/kit.tsx", () => ({ Button: () => null }))
mock.module("../../src/web/effects/back.ts", () => ({
  claimNews: (id: string, delivery: boolean) => { if (delivery) claimed.push(id) }, playWhenBack: () => {},
}))
mock.module("../../src/web/effects/caption-queue.ts", () => ({
  mountCaptions: () => {}, captionMoment: () => assert.fail("unexpected caption outside replay"),
  queueGodCaption: (m: MomentDetail) => m,
}))
mock.module("../../src/web/effects/stage.ts", () => ({
  takeWaiting: () => [], cancelActive: () => {},
  triggerMoment: () => assert.fail("unexpected foreground duplicate"),
  playReplay: (m: MomentDetail) => { assert.ok(m.silent); shown.push(m); return true },
}))
const effects = await import("../../src/web/effects.tsx")
await effects.loadStage()

function delivery(id: string, ended?: number, verified = live): Quest {
  const q: Quest = { id, ended, state: "delivered", project: "a", n: 7, title: id, goal: id, events: [], round: 1, at: 1 }
  if (ended !== undefined && verified) Object.assign(q, verifiedRelease(ended, site))
  quests.set(id, q)
  return q
}
function reconnect(q: Quest, known = true) {
  const previous = new Map(quests)
  if (known) previous.set(q.id, { ...q, state: "going", ended: undefined })
  hello!({ reconnect: true, feast: 10, delivered: [q], newlyDelivered: known ? [q] : [], previous })
}
function resume() {
  now += 700
  doc.hidden = false
  win.dispatchEvent(new Event("focus"))
  doc.hidden = true
  win.dispatchEvent(new Event("blur"))
}
function echo(q: Quest) {
  moment({ name: "delivered", delivery: true, questId: q.id, project: q.project, ended: q.ended })
}

hello!({ reconnect: false, feast: undefined, delivered: [delivery("history", 10)], newlyDelivered: [] })
reconnect(delivery("seen", 10))
reconnect(delivery("backfill", 11), false)
resume()
assert.equal(shown.length, 0)
assert.deepEqual(receipts, [10, 11])

const q = delivery("missed", 20)
reconnect(q)
reconnect(q, false)
echo(q)
quests.set(q.id, { ...q, title: "Current title" })
assert.deepEqual(receipts, [10, 11])
resume()
assert.deepEqual(shown[0]?.impact, { confirmedLive: true }, "reconnect must confirm Live without invented progress")
assert.equal(shown[0]?.questTitle, "Current title")
assert.equal(shown[0]?.questId, q.id)
assert.equal(shown[0]?.ended, 20)
assert.equal(shown[0]?.taskN, undefined)
assert.deepEqual(claimed, [q.id])
echo(q)
reconnect(q, false)
resume()
assert.equal(shown.length, 1)
assert.deepEqual(receipts, [10, 11, 20])

// A queued copy already exists. A matching reconnect must refresh it without a second launch.
const pending = delivery("pending", 30)
echo(pending)
reconnect(pending)
resume()
assert.deepEqual(shown[1]?.impact, { confirmedLive: true })
assert.equal(shown.length, 2)

reconnect(delivery("unknown end"))
resume()
const stale = delivery("stale", 40)
reconnect(stale)
quests.set(stale.id, { ...stale, ended: 41 })
resume()
reconnect(delivery("revoked", 42))
access = false
resume()
access = true
reconnect(delivery("remote", 43))
feast(43)
resume()
assert.equal(shown.length, 2)
assert.deepEqual(receipts, [10, 11, 20, 30])

for (const [id, change] of [
  ["report", { report: { short: "Report", text: "Details", suggests: [] } }],
  ["undo", { undo: { state: "taken", at: 1 } }],
  ["broken", { broke: { at: 1, saw: [] } }],
  ["unverified", { liveProof: undefined }],
  ["disabled", {}],
] as const) {
  const item = delivery(id, 50 + shown.length)
  reconnect(item)
  if (id === "disabled") live = false
  Object.assign(item, change)
  resume()
  live = true
  const result = shown.at(-1)!
  assert.equal(result.questId, id)
  assert.ok(!result.impact?.confirmedLive)
  if (id === "report") assert.equal(result.report, true)
  if (id === "broken") assert.equal(result.stateLabel, "Broken")
}
live = false
reconnect(delivery("push-only", 80))
live = true
resume()
assert.equal(shown.at(-1)?.questId, "push-only")
assert.equal(shown.at(-1)?.impact?.confirmedLive, false)
reconnect(delivery("unverified-reconnect", 81, false))
resume()
assert.equal(shown.at(-1)?.questId, "unverified-reconnect")
assert.equal(shown.at(-1)?.impact?.confirmedLive, false, "missing liveProof must stay unconfirmed even with live URL")
console.log("Silent reconnect results", shown.map(m => [m.questId, m.impact?.confirmedLive]), "receipts", receipts)
