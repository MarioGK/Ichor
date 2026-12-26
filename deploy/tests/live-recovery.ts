/** A proxy may accept a socket yet never deliver Ichor's first snapshot. */
import assert from "node:assert/strict"

const sockets: Fake[] = []
class Fake {
  readyState = 1
  onopen?: () => void
  onclose?: () => void
  onmessage?: (e: { data: string }) => void
  constructor(readonly url: string) { sockets.push(this) }
  send() {}
  close() { this.readyState = 3; this.onclose?.() }
  hello(name: string) {
    this.onmessage?.({ data: JSON.stringify({ hello: "v", mark: "m1", me: { id: "u", role: "owner" }, docs: { project: [{ id: "p", name }] } }) })
  }
}
const events = new EventTarget()
let status = 502
Object.assign(globalThis, {
  window: globalThis, document: Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} } }),
  WebSocket: Fake, location: { protocol: "https:", host: "ichor.invalid", hash: "" },
  addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
  fetch: async () => new Response("", { status }),
})
const { liveSnapshot, order } = await import("../../src/web/live.ts")
const first = sockets[0]!
first.hello("TerraScale")
await Bun.sleep(20)
first.close()
await Bun.sleep(650)
const second = sockets[1]!
second.onopen?.()
assert.equal(order("quest", { what: "push" }), false, "approval escaped before the fresh snapshot")
assert.equal(liveSnapshot().outage?.status, 502)
assert.ok(liveSnapshot().outage?.last)
assert.ok(second.url.includes("since=m1"))
first.hello("obsolete")
await Bun.sleep(20)
assert.equal(liveSnapshot().state, "closed")
assert.equal(liveSnapshot().project[0]?.name, "TerraScale")
for (const end = Date.now() + 18_000; sockets.length < 3 && Date.now() < end;) await Bun.sleep(50)
assert.equal(second.readyState, 3, "socket without a snapshot was never retired")
const last = sockets[2]!
last.hello("Current")
second.hello("obsolete")
await Bun.sleep(20)
assert.equal(liveSnapshot().project[0]?.name, "Current")
assert.equal(liveSnapshot().outage, undefined)
assert.equal(liveSnapshot().state, "open")
console.log("502 reported, stale approvals blocked, silent socket replaced, late snapshots ignored.")
status = 401
last.close()
await Bun.sleep(650)
assert.equal(liveSnapshot().state, "locked")
assert.equal(sockets.length, 3, "signed-out sessions must stop retrying")
status = 403
events.dispatchEvent(new Event("pageshow"))
await Bun.sleep(50)
assert.equal(liveSnapshot().state, "nogod")
assert.equal(sockets.length, 3, "access denied must stop retrying")
status = 400
events.dispatchEvent(new Event("pageshow"))
await Bun.sleep(50)
sockets[3]!.hello("After sign-in")
await Bun.sleep(20)
assert.equal(liveSnapshot().state, "open")
console.log("401 and 403 suspend retries until access returns.")
process.exit(0)
