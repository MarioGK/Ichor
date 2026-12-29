/** Exercise rental probes without contacting a provider or starting a machine. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { wished } from "../../src/rent-models.ts"
import { get, save } from "../../src/store.ts"
import type { Server } from "../../src/types.ts"

let calls = 0, reply = "", guard: (() => void) | undefined
let commandError = ""
const exec: typeof import("../../src/agent37.ts").exec = async (_instance, _script, _env, _input, _ms, recheck) => {
  recheck?.()
  guard = recheck
  calls++
  return { ok: !commandError, out: reply, err: commandError }
}
mock.module("../../src/agent37.ts", () => ({ exec }))
const { ask, ASK, timing } = await import("../../src/rent-answers.ts")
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
for (const [code, delay] of [["missing", timing.permanentMs], ["429", timing.limitMs], ["429:1200", 1_200_000]] as const) {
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
assert.equal(calls, 4)
console.log("Saved answers, missing, 429, Retry-After and fresh-answer delays passed.")

// A sleep/wake cycle retains the instance id. Retire the old check before a new wake can reuse it.
const pending = ask("far", now + timing.freshMs)
assert.equal(calls, 5)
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
// Manual retry must respect an active upstream 429 cooldown unless explicitly forced.
await assert.rejects(() => restarted.ask("far", longStart + 20_000, true), /rate-limit cooldown/i)
assert.equal(calls, limitedCalls, "manual retry bypassed upstream 429 cooldown")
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

// Cap absurd Retry-After values at 7 days so a header cannot lock out a model indefinitely.
const capAt = due + 1 + timing.freshMs
reply = `@silent ${model} 429:99999999\n`
await cold.ask("other", capAt)
assert.equal(get("server", "other")!.rented!.modelRetryAt?.[model], capAt + 7 * 86_400_000)
// Explicit force bypasses the 429 cooldown when the owner insists.
reply = `@answers ${model}\n`
await cold.ask("other", capAt + 1_000, true, true)
assert.equal(get("server", "other")!.rented!.answers?.[model], capAt + 1_000)
console.log("Retry-After capped at 7 days and force retry bypassed cooldown.")

// All-502 outage logs one concise relay warning, preserves answers, backs off briefly (15s), and dedupes.
const warnings: string[] = [], origWarn = console.warn
console.warn = (...x: unknown[]) => { warnings.push(x.join(" ")) }
try {
  const m2 = "claudeAgent/claude-opus-5-6"
  wished.set("p", new Set([model, m2]))
  save("server", { id: "outage", ssh: null, on: true, rented: { instance: "three", made: capAt, state: "awake", project: "p" } })
  const outageAt = capAt + 2_000
  const callsBeforeOutage: number = calls
  reply = `@silent ${model} 502\n@silent ${m2} 502\n`
  await cold.ask("outage", outageAt)
  assert.equal(calls, callsBeforeOutage + 1)
  assert.equal(get("server", "outage")!.rented!.answers, undefined, "all-502 outage must not mark every model dead")
  assert.equal(get("server", "outage")!.rented!.modelRetryAt?.[model], outageAt + timing.outageMs)
  assert.equal(get("server", "outage")!.rented!.modelRetryAt?.[m2], outageAt + timing.outageMs)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /relay\/proxy outage \(502\) across 2 models/)
  // Must not retry before outageMs and must preserve modelRetryAt even when answers is undefined on wake.
  await cold.ask("outage", outageAt + timing.outageMs - 1)
  assert.equal(calls, callsBeforeOutage + 1)
  await cold.ask("outage", outageAt + timing.outageMs + 1)
  assert.equal(calls, callsBeforeOutage + 2)
  assert.equal(warnings.length, 1, "repeated all-502 outage should be deduplicated")

  // Partial 502 (one answered, one 502) marks only the 502 model dead with normal againMs backoff.
  const partialAt = outageAt + timing.outageMs * 2 + 2
  reply = `@answers ${model}\n@silent ${m2} 502\n`
  await cold.ask("outage", partialAt)
  assert.equal(get("server", "outage")!.rented!.answers?.[model], partialAt)
  assert.equal(get("server", "outage")!.rented!.answers?.[m2], 0)
  assert.equal(get("server", "outage")!.rented!.modelRetryAt?.[m2], partialAt + timing.againMs)
  // Partial check warning dedupe: re-probing the same failing model does not re-warn.
  const warnCount = warnings.length
  const m2RetryAt = partialAt + timing.againMs + 1
  reply = `@silent ${m2} 502\n`
  // With only m2 due, simulate a fresh check on another model failing with missing then re-checking m2.
  const m3 = "claudeAgent/claude-haiku-5-5"
  wished.set("p", new Set([model, m2, m3]))
  reply = `@silent ${m3} missing\n`
  // Probe m3 only by keeping m2 in backoff.
  await cold.ask("outage", partialAt + 10)
  const afterM3Warn = warnings.length
  assert.equal(afterM3Warn, warnCount + 1)
  // Preserve m2's modelRetryAt across a wake clearing answers!
  save("server", { ...get("server", "outage")!, rented: { ...get("server", "outage")!.rented!, answers: undefined } })
  reply = `@answers ${model}\n`
  await cold.ask("outage", partialAt + 20)
  assert.equal(get("server", "outage")!.rented!.modelRetryAt?.[m2], partialAt + timing.againMs, "wake must not wipe non-expired modelRetryAt")
  assert.equal(get("server", "outage")!.rented!.modelRetryAt?.[m3], partialAt + 10 + timing.permanentMs, "partial check must preserve other modelRetryAt")
  // Re-checking m2 with same 502 code after another model failed must NOT re-warn!
  save("server", { id: "dedupe", ssh: null, on: true, rented: { instance: "four", made: capAt, state: "awake", project: "p" } })
  wished.set("p", new Set([model, m2]))
  reply = `@answers ${model}\n@silent ${m2} missing\n`
  await cold.ask("dedupe", partialAt + 30)
  const d1 = warnings.length
  reply = `@silent ${m2} missing\n`
  await cold.ask("dedupe", partialAt + 30 + timing.permanentMs + 1)
  assert.equal(warnings.length, d1, "same failing model/code must not re-warn")
  void m2RetryAt
} finally { console.warn = origWarn }
console.log("All-502 outage, partial 502, wake deadline preservation and partial warning dedupe passed.")

const realNow = Date.now
try {
  const second = "claudeAgent/claude-opus-5-6", late = capAt + 8 * 86_400_000
  wished.set("p", new Set([model, second]))
  save("server", { id: "late", ssh: null, on: true, rented: { instance: "five", made: late, state: "awake", project: "p" } })
  const rental = () => get("server", "late")!.rented!
  Date.now = () => late + 55_000
  console.warn = (...x: unknown[]) => { warnings.push(x.join(" ")) }
  reply = `@silent ${model} timeout\n@silent ${second} 502\n`
  await cold.ask("late", late)
  assert.equal(rental().answers, undefined)
  assert.equal(rental().modelRetryAt?.[model], Date.now() + timing.outageMs)
  assert(cold.failing("another-project", model, "other-image", Date.now() + timing.outageMs))
  const next = Date.now() + timing.outageMs + 1
  reply = `@answers ${model}\n@answers ${second}\n@silent ${second} 429:1200\n`
  commandError = "private diagnostic"
  await cold.ask("late", next)
  assert.equal(rental().answers?.[model], 0)
  assert.equal(rental().answers?.[second], 0)
  assert(cold.coolingDown(second, next + 1_199_999))
  commandError = ""
  reply = `@answers ${model}\n@answers ${model}\n@silent ${second} private-diagnostic\n`
  await cold.ask("late", next + 1_200_001)
  assert.equal(rental().answers?.[model], 0)
  assert(!warnings.join("\n").includes("private"))
  commandError = "It took too long."
  reply = `@answers ${model}\n`
  const timed = next + 1_200_001 + timing.againMs + 1
  await cold.ask("late", timed)
  assert.equal(rental().modelRetryAt?.[second], timed + timing.outageMs)
  assert.equal(rental().answers?.[model], 0)
  console.log("A 55 s timeout/502 kept a full 15 s backoff. Failed, partial and conflicting receipts admitted nobody. Quota kept, diagnostics private.")
} finally { commandError = ""; Date.now = realNow; console.warn = origWarn }

// Verify the embedded ASK probe script retries once on 502 and on network failure, and caps Retry-After.
const { probeModel } = await import("../../src/rent-probe.ts")
assert(ASK.includes(probeModel.toString()))
let fetchCalls = 0, mode: "502-then-ok" | "net-then-ok" | "cap-429" = "502-then-ok"
const okBody = { output: [{ type: "function_call", name: "sum", arguments: '{"a":73,"b":29}' }] }
const runProbe = async (m: typeof mode) => {
  fetchCalls = 0; mode = m
  const out = await probeModel("codex", "gpt-6.3-astra",
    { ANTHROPIC_BASE_URL: "http://relay.invalid", ICHOR_MODEL_KEY: "k", ICHOR_PROBE_RETRY_MS: "0" },
    (async () => {
      fetchCalls++
      if (mode === "502-then-ok") return fetchCalls === 1 ? new Response("", { status: 502 }) : Response.json(okBody)
      if (mode === "net-then-ok") { if (fetchCalls === 1) throw new TypeError("socket hang up"); return Response.json(okBody) }
      return new Response("", { status: 429, headers: { "retry-after": "99999999" } })
    }))
  return { out, fetchCalls }
}
assert.deepEqual(await runProbe("502-then-ok"), { out: "ok", fetchCalls: 2 })
assert.deepEqual(await runProbe("net-then-ok"), { out: "ok", fetchCalls: 2 })
assert.deepEqual(await runProbe("cap-429"), { out: `429:${7 * 86_400}`, fetchCalls: 1 })
console.log("Embedded ASK probe retried once on 502 and network error and capped Retry-After at 7 days.")
let elapsed = 0
const timeout = AbortSignal.timeout, limits: number[] = []
try {
  AbortSignal.timeout = ms => { limits.push(ms); return timeout(ms) }
  const status = await probeModel("codex", "m", { ICHOR_PROBE_RETRY_MS: "0" },
    (async () => { elapsed += 45_000; throw new Error("no response") }), () => elapsed)
  assert.equal(status, "timeout")
  assert.deepEqual(limits, [45_000, 10_000])
} finally { AbortSignal.timeout = timeout }
console.log("A 45 s first attempt left at most 10 s for the second request inside the 60 s exec.")

const fullAt = capAt + 16 * 86_400_000
wished.set("busy", new Set([model]))
for (const id of ["first", "spare"]) save("server", { id, ssh: null, on: true, rented: { instance: id, made: fullAt, state: "awake", project: "busy" } })
const blocks = (project: string, at: number) => cold.failing(project, model, "ichor-tools@2", at)
reply = `@silent ${model} relay-full\n`
await cold.ask("first", fullAt)
assert.equal(blocks("busy", fullAt + 1), false)
await cold.ask("first", fullAt + timing.outageMs + 1)
assert.equal(blocks("busy", fullAt + timing.outageMs + 2), false)
await cold.ask("spare", fullAt + timing.outageMs + 2)
assert.equal(blocks("busy", fullAt + timing.outageMs + 3), true)
assert.equal(blocks("elsewhere", fullAt + timing.outageMs + 3), false)
assert.equal(cold.coolingDown(model, fullAt + timing.outageMs + 3), false)
reply = `@answers ${model}\n`
const free = fullAt + timing.outageMs * 2 + 3
await cold.ask("first", free)
assert.equal(get("server", "first")!.rented!.answers?.[model], free)
assert.equal(blocks("busy", free), false)
console.log("One full relay allowed a spare. Two distinct full relays stopped extra orders in that workspace, an answer cleared the hold.")
