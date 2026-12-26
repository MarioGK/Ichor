import assert from "node:assert/strict"
import { runPhoneCheck } from "../phone.ts"

// Use the real shared route. Generic page counts also passed before Servers had any work or live meter assertions.
const result = await runPhoneCheck({ page: "servers", writeSheet: false })
assert.ok(result.chromiumRan, "Servers requires Chromium")
for (const fault of result.faults.filter(f => f.kind === "budget")) console.log("Separate phone budget:", fault.detail)
assert.ok(result.serverChecks?.length, "Shared phone audit did not measure Servers cases")
for (const check of result.serverChecks) console.log("Servers", JSON.stringify(check))
assert.deepEqual(result.faults.filter(f => f.kind !== "budget"), [])
assert.deepEqual(result.serverChecks.map(c => c.width).sort((a, b) => a - b), [360, 390, 1440])
for (const check of result.serverChecks) {
  const long = check.width === 1440 ? 1 : 2
  assert.equal(check.engine, "chromium")
  assert.equal(check.safeArea, check.width === 390)
  assert.deepEqual(check.lines, { test: long, sentence: long, word: long, save: 1 })
  assert.match(check.beta, /CPU.*0\.0 \/ 4.*Memory.*1\.9 GB of 2 GB.*93%/)
  assert.deepEqual(check.failures, [])
}
