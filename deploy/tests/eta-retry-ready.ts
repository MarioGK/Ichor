import assert from "node:assert/strict"
import { retryWorkload } from "./eta-retry-fixture.ts"

for (const seed of [54, 217, 319]) {
  const corrected = await retryWorkload("corrected", seed)
  console.log("Production retry", seed, corrected)
  assert.equal(corrected.starts, 2)
  assert.ok(corrected.delivered)
  assert.equal(corrected.idleMs, 20, "Eligible retry waited for the next scheduler poll")
  const baseline = await retryWorkload("baseline", seed)
  console.log("Same workload without the retry wake", seed, baseline)
  assert.equal(baseline.starts, 2)
  assert.ok(baseline.delivered)
  assert.equal(baseline.idleMs, 1_520)
  assert.equal(baseline.completionMs - corrected.completionMs, baseline.idleMs - corrected.idleMs)
}
