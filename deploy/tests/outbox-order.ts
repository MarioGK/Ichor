import assert from "node:assert/strict"

let saved: string | null = null, full = false
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: () => saved,
  setItem: (_: string, value: string) => {
    if (full) throw new Error("Storage full")
    saved = value
  },
  removeItem: () => { saved = null },
} })
const out = await import("../../src/web/outbox.ts")
const person = "river"
const send = (text: string) => out.enqueue({ person, chat: "north", target: () => ({ project: "north" }), text, files: [] }).ok
const sent: { id: string; text: string }[] = []
out.attach(payload => { sent.push(payload as typeof sent[number]); return true }, () => {})
const words = () => sent.map(item => item.text)
const now = Date.now
try {
  let clock = now()
  Date.now = () => clock
  assert.ok(send("First"))
  clock -= 60_000
  assert.ok(send("Second"))
  full = true
  assert.equal(send("Keep in composer"), false)
  assert.equal(sent.length, 0)
  out.onHello(person)
  assert.deepEqual(words(), ["First"], "Clock correction cannot reverse offline submissions")
  const first = sent[0]!.id
  out.onClose()
  out.onHello(person)
  assert.equal(sent[1]?.id, first)
  out.onGot(first)
  out.onGot(first)
  out.onRefused(first, "late", false)
  assert.deepEqual(words(), ["First", "First", "Second"])
  assert.ok(out.hasVolatile(), "Keep the receipt when storage is full")
  clock += 60_000
  assert.ok(send("Third"))
  assert.equal(sent.length, 3, "A forward clock jump cannot trigger an early resend")
  full = false
  clock -= 120_000
  assert.ok(send("Fourth"))
  assert.equal(sent.length, 3, "A clock change cannot displace an in-flight wish")
  out.onGot(sent[2]!.id)
  out.onGot(sent[3]!.id)
  out.onGot(sent[4]!.id)
  assert.deepEqual(words(), ["First", "First", "Second", "Third", "Fourth"])
  assert.equal(out.hasVolatile(), false)
  assert.equal(saved, null)
} finally {
  Date.now = now
  out.onClose()
}
console.log("Clock corrections preserved offline order, reconnect identity and in-flight sends across storage recovery.")
