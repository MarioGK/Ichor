/** Exercise rental probes without contacting a provider or starting a machine. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { wished } from "../../src/rent-models.ts"
import { get, save } from "../../src/store.ts"
import type { Server } from "../../src/types.ts"

let calls = 0, reply = "", guard: (() => void) | undefined
const exec: typeof import("../../src/agent37.ts").exec = async (_instance, _script, _env, _input, _ms, recheck) => {
  recheck?.()
  guard = recheck
  calls++
  return { ok: true, out: reply, err: "" }
}
mock.module("../../src/agent37.ts", () => ({ exec }))
const { ask, timing } = await import("../../src/rent-answers.ts")
const model = "codex/gpt-6.3-astra", start = Date.now()
wished.set("p", new Set([model]))
const machine = (state: NonNullable<Server["rented"]>["state"]) => save("server", {
  id: "far", ssh: null, on: state === "awake", rented: { instance: "one", made: start, state, project: "p" },
})
const answer = () => get("server", "far")!.rented!.answers?.[model]

// Simulate a restart with a saved answer and no in-memory probe history.
save("server", { id: "far", ssh: null, on: true, rented: {
  instance: "one", made: start - timing.freshMs, state: "awake", project: "p", answers: { [model]: start - timing.freshMs },
} })
await ask("far", start - 1)
assert.equal(calls, 0)
let now = start
for (const [code, delay] of [["missing", timing.permanentMs], ["429", timing.limitMs], ["429:1200", 1_200_000], ["502", timing.againMs]] as const) {
  reply = `@silent ${model} ${code}\n`
  const before: number = calls
  await ask("far", now)
  assert.equal(calls, before + 1, `${code} probe never ran`)
  assert.equal(answer(), 0)
  await ask("far", now + delay - 1)
  assert.equal(calls, before + 1, `${code} retried too early`)
  now += delay + 1
}
reply = `@answers ${model}\n`
await ask("far", now)
assert.equal(answer(), now)
await ask("far", now + timing.freshMs - 1)
assert.equal(calls, 5)
console.log("Saved answers, missing, 429, Retry-After, 502 and fresh-answer delays passed.")

// A retry of the exec request itself could wake a sleeper. A delayed success must
// not approve the next wake, which has the same instance and creation time.
const pending = ask("far", now + timing.freshMs)
assert.equal(calls, 6)
machine("asleep")
let stopped = false
try { guard?.() } catch { stopped = true }
machine("making")
machine("awake")
await pending
assert.deepEqual({ stopped, answer: answer() }, { stopped: true, answer: undefined })
const afterWake = now + timing.freshMs + 1
await ask("far", afterWake)
assert.equal(answer(), afterWake)

// If setup starts its own check first, the retired check cannot clear it.
const old = ask("far", afterWake + timing.freshMs)
machine("asleep")
machine("making")
const newStart = afterWake + timing.freshMs + 1
const current = ask("far", newStart)
machine("awake")
await Promise.all([old, current])
assert.equal(answer(), newStart)
console.log("Sleep cancels command retries, discards stale answers and allows a fresh check on wake.")

// A restart drops process-local timers. Import a separate copy of the
// probe module against the same store, as on a service upgrade.
const limitedAt = newStart + timing.freshMs
reply = `@silent ${model} 429:1200\n`
await ask("far", limitedAt)
assert.equal(answer(), 0)
const previousCalls: number = calls
const freshModule = "../../src/rent-answers.ts?after-restart"
const restarted: typeof import("../../src/rent-answers.ts") = await import(freshModule)
reply = `@answers ${model}\n`
await restarted.ask("far", limitedAt + 1_199_999)
assert.equal(calls, previousCalls, "restart must preserve the provider retry deadline")
await restarted.ask("far", limitedAt + 1_200_001)
assert.equal(calls, previousCalls + 1)
assert.equal(answer(), limitedAt + 1_200_001)
console.log("A restart kept the 429 deadline and retried once it expired.")

// One upstream quota applies to the same relay route on every rental.
// A long Retry-After must survive a service restart and a newly added host.
const longStart = limitedAt + 1_200_001 + timing.freshMs
reply = `@silent ${model} 429:66833\n`
await restarted.ask("far", longStart)
const limitedCalls: number = calls
await restarted.ask("far", longStart + timing.freshMs + 1)
assert.equal(calls, limitedCalls, "do not truncate a provider deadline at six hours")
save("server", { id: "other", ssh: null, on: true, rented: {
  instance: "two", made: longStart, state: "awake", project: "p",
} })
const coldModule = "../../src/rent-answers.ts?new-host"
const cold: typeof import("../../src/rent-answers.ts") = await import(coldModule)
await cold.ask("other", longStart + 66_832_000)
assert.equal(calls, limitedCalls, "a new host must respect the same upstream limit")
reply = `@answers ${model}\n`
await cold.ask("other", longStart + 66_833_001)
assert.equal(calls, limitedCalls + 1)
assert.ok(get("server", "other")!.rented!.answers?.[model])
console.log("Long provider cooldown survived 6 hours, restart and a new rental. One probe ran after reset.")

// Once the quota expires, two machines coming due together must not cause
// duplicate requests. A local relay slot limit still leaves the other usable.
const due = longStart + 66_833_001 + timing.freshMs
reply = `@silent ${model} relay-full\n`
await Promise.all([cold.ask("far", due), cold.ask("other", due)])
assert.equal(calls, limitedCalls + 2)
reply = `@answers ${model}\n`
await cold.ask("other", due + 1)
assert.equal(calls, limitedCalls + 3)
assert.equal(get("server", "other")!.rented!.answers?.[model], due + 1)
console.log("Concurrent rentals shared one probe and a full local relay left the other machine usable.")
