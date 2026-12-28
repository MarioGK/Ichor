import assert from "node:assert/strict"
import { captionQueue, type CaptionClock } from "../../src/web/effects/caption-clock.ts"
import { captionMs } from "../../src/web/effects/captions.ts"
import {
  dismissGodCaption, expandGodCaption, godPresenter, subscribeGodCaption, type GodCaption,
} from "../../src/web/effects/god-caption.ts"

let now = 0
const timers = new Map<() => void, number>()
const clock: CaptionClock = {
  now: () => now,
  after(ms, wake) {
    assert.ok(ms > 0)
    timers.set(wake, now + ms)
    return () => timers.delete(wake)
  },
}
function advance(ms: number) {
  const end = now + ms
  while (timers.size) {
    assert.equal(timers.size, 1)
    const [wake, at] = [...timers][0]!
    if (at > end) break
    timers.delete(wake)
    now = at
    wake()
  }
  now = end
}

const project = "lantern"
const text = 'Working: The Angel found two problems and sent quest #7 "Light" back for repairs.'
const duration = captionMs(text)
assert.ok(duration > 4000)
const removed = new Set<string>()
const snapshots: (GodCaption | null)[] = []
let passive: readonly string[] = []
const queue = captionQueue<string>((rows, header) => {
  assert.ok(rows.length + Number(!!header) <= 1)
  passive = rows
  godPresenter.show(header ? {
    ...header, project, questId: header.value, questN: 7, title: "Light", state: "Working", moment: "back", text,
  } : null)
}, clock, () => godPresenter.accepts(project), quest => !removed.has(quest))
const disconnect = godPresenter.connect(queue)
const listen = (value: GodCaption | null) => snapshots.push(value)
function current() {
  const value = snapshots.at(-1)
  assert.ok(value)
  return value
}

queue.capacity(1)
const off = subscribeGodCaption(project, listen)
assert.deepEqual(snapshots, [null])
queue.push("a", duration)
const first = current().id
assert.equal(current().text, text)
advance(700)
queue.push("a", duration)
advance(700)
queue.push("b", duration)
assert.equal(snapshots.length, 2)
queue.capacity(0)
assert.equal(current().elapsedMs, 1400)
assert.equal(current().paused, true)
assert.equal(timers.size, 0)
advance(60_000)
queue.capacity(1)
assert.equal(current().paused, false)
advance(2599)
assert.equal(current().folded, false)
advance(1)
assert.equal(current().folded, true)
assert.equal(current().elapsedMs, 4000)
expandGodCaption(first, true)
assert.equal(current().expanded, true)
assert.equal(timers.size, 0)
advance(60_000)
expandGodCaption(first, false)
advance(duration - 4001)
assert.equal(current().id, first)
advance(1)
const second = current().id
assert.notEqual(second, first)
assert.equal(current().questId, "a")
assert.equal(current().elapsedMs, 0)
dismissGodCaption(first)
expandGodCaption(first, true)
assert.equal(current().id, second)
assert.equal(current().expanded, false)
advance(500)
expandGodCaption(second, true)
advance(10_000)
expandGodCaption(second, false)
assert.equal(current().elapsedMs, 500)
dismissGodCaption(second)
assert.equal(current().questId, "b")
advance(90_000)
assert.equal(current().folded, true)
assert.equal(timers.size, 0)
queue.push("c", duration)
assert.equal(current().questId, "c")
queue.push("d", duration)
queue.push("e", duration)
queue.capacity(0)
removed.add("c")
removed.add("d")
queue.retain(id => !removed.has(id))
assert.equal(current().questId, "e")
assert.equal(current().paused, true)
removed.add("e")
queue.capacity(1)
assert.equal(snapshots.at(-1), null)
assert.equal(timers.size, 0)

queue.push("f", duration)
const last = current().id
advance(1200)
off()
assert.deepEqual(passive, ["f"])
const other = subscribeGodCaption("other", listen)
assert.equal(snapshots.at(-1), null)
advance(800)
other()
const stop = subscribeGodCaption(project, listen)
assert.deepEqual(passive, [])
assert.equal(current().id, last)
assert.equal(current().elapsedMs, 2000)
advance(2000)
assert.equal(current().folded, true)
dismissGodCaption(last)
assert.equal(snapshots.at(-1), null)
queue.push("g", duration)
queue.clear()
assert.equal(snapshots.at(-1), null)
assert.equal(timers.size, 0)
stop()
disconnect()
console.log("God caption foreground fold, reading holds, ordered bursts, dismissal, removal and handoff passed")
