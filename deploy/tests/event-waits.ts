import assert from "node:assert/strict"
import { started, waitForEvent } from "../pace.ts"

const running = new Promise<number>(() => {})
const quick = { maxMs: 5_000, pollMs: 2 }
const short = { maxMs: 40, pollMs: 2 }

// Each launch needs its own health response and process lifetime, even on the same port.
let requests = 0
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch: () => new Response(null, { status: ++requests < 3 ? 503 : 200 }),
})
const url = `http://127.0.0.1:${server.port}/health`
let exit!: (code: number) => void
let app = { exited: new Promise<number>(resolve => { exit = resolve }) }
const ready = () => started(url, app.exited, quick)
try {
  await ready()
  assert.equal(requests, 3)
  exit(7)
  await assert.rejects(ready(), /exited.*code 7/)
  const received = ["queued"]
  await assert.rejects(waitForEvent("Push missing.", app.exited, () => received.shift(), quick), /Push missing.*code 7/)
  assert.deepEqual(received, ["queued"])
  app = { exited: new Promise<number>(resolve => { exit = resolve }) }
  requests = 0
  await ready()
  assert.equal(requests, 3)
} finally {
  server.stop(true)
}

// Add unrelated messages first. Wait for the matching document, including its archive flag.
const told = [{ id: "elsewhere", archived: true }]
let polls = 0
const archived = await waitForEvent("Room was not archived.", app.exited, () => {
  if (++polls === 2) told.push({ id: "room", archived: false })
  if (polls === 3) told.push({ id: "room", archived: true })
  return told.find(m => m.id === "room" && m.archived)
}, quick)
assert.deepEqual(archived, { id: "room", archived: true })
assert.equal(polls, 3)

let messages = 0
assert.equal(await waitForEvent("Message missing.", app.exited, () =>
  ++messages === 3 ? "hello" : undefined, quick), "hello")
const deliveries: string[] = []
let attempts = 0
assert.equal(await waitForEvent("Push missing.", app.exited, async () => {
  if (++attempts === 2) deliveries.push("delivered")
  return deliveries.shift()
}, quick), "delivered")
assert.equal(await waitForEvent("Still subscribed.", app.exited, async () => false, quick), false)

await assert.rejects(waitForEvent("Push missing.", running, () => deliveries.shift(), short), /Push missing.*40 ms/)
let aborted = false
await assert.rejects(waitForEvent("Device not removed.", running, signal => {
  signal.addEventListener("abort", () => { aborted = true })
  return new Promise<never>(() => {})
}, short), /Device not removed.*40 ms/)
assert.equal(aborted, true)

// Exit during a probe must win even if the probe never settles or checks the signal.
let cancelled = false
await assert.rejects(waitForEvent("Restart delivery missing.", app.exited, signal => {
  signal.addEventListener("abort", () => { cancelled = true })
  exit(19)
  return new Promise<never>(() => {})
}, quick), /Restart delivery missing.*code 19/)
assert.equal(cancelled, true)
console.log("Delayed startup, restart, archive, message, delivery, missing events, stalled probes and process exit passed.")
