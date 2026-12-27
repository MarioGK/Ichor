/**
 * Regression test for deploy/atlas-proof.ts: verifies import safety and that the proof result
 * validator rejects zero-exit skips, incomplete output, and failed processes while accepting
 * real completed Atlas results.
 */
import assert from "node:assert/strict"
import { validateAtlasProofResult, verifyChromiumExecutable } from "../atlas-proof.ts"

const COMPLETED_SUMMARY =
  "All atlas-perf checks passed (layouts=48, minText=12.0px, minBtn=44px, minCard=44px, citadel spill counter-test=PASS (12), interactions=[touch=ok, mouse=ok, wheel=ok, buttons=ok, keyboard=ok], 20c/150q@4xCPU=59.4fps avg=16.8ms max=23.1ms, reduced-motion=ok, maxCityDrift=0.00px)."

// 1. Completed output succeeds.
{
  const res = validateAtlasProofResult({
    exitCode: 0,
    stdout: `${COMPLETED_SUMMARY}\n`,
    stderr: "",
  })
  assert.equal(res.ok, true, "Expected complete Atlas proof output to pass")
  if (res.ok) assert.equal(res.summaryLine, COMPLETED_SUMMARY)
}

{
  const res = validateAtlasProofResult({
    exitCode: 0,
    stdout: `booting atlas harness\n${COMPLETED_SUMMARY.replace("12.0px", "11.9px").replace("0.00px", "2.00px")}\n`,
    stderr: "non-fatal chromium warning\n",
  })
  assert.equal(res.ok, true, "Expected complete Atlas proof output with leading logs to pass")
}

// 2. Zero-exit skip is rejected.
{
  const res = validateAtlasProofResult({
    exitCode: 0,
    stdout: "atlas-perf: skipped (no headless Chromium found).\n",
    stderr: "",
  })
  assert.equal(res.ok, false, "Expected zero-exit no-browser skip to be rejected")
  if (!res.ok) assert.match(res.reason, /skip/i)
}

{
  const res = validateAtlasProofResult({
    exitCode: 0,
    stdout: `${COMPLETED_SUMMARY}\n`,
    stderr: "atlas-perf: skipped (no headless Chromium found).\n",
  })
  assert.equal(res.ok, false, "Expected skip message on stderr to be rejected even with a summary line")
}

// 3. Incomplete output is rejected.
const incompleteCases: Array<{ name: string; stdout: string }> = [
  { name: "empty stdout", stdout: "" },
  { name: "missing summary line", stdout: "atlas harness finished\n" },
  { name: "partial viewport matrix", stdout: COMPLETED_SUMMARY.replace("layouts=48", "layouts=1") },
  { name: "partial spill checks", stdout: COMPLETED_SUMMARY.replace("PASS (12)", "PASS (1)") },
  { name: "uncounted spill checks", stdout: COMPLETED_SUMMARY.replace("PASS (12)", "PASS") },
  { name: "missing text size", stdout: COMPLETED_SUMMARY.replace("minText=12.0px, ", "") },
  { name: "missing button size", stdout: COMPLETED_SUMMARY.replace("minBtn=44px, ", "") },
  { name: "missing card size", stdout: COMPLETED_SUMMARY.replace("minCard=44px, ", "") },
  { name: "small text", stdout: COMPLETED_SUMMARY.replace("12.0px", "11.8px") },
  { name: "small buttons", stdout: COMPLETED_SUMMARY.replace("minBtn=44px", "minBtn=43.9px") },
  { name: "small cards", stdout: COMPLETED_SUMMARY.replace("minCard=44px", "minCard=43px") },
  { name: "slow frames", stdout: COMPLETED_SUMMARY.replace("59.4fps", "29.9fps") },
  { name: "excessive city drift", stdout: COMPLETED_SUMMARY.replace("0.00px", "2.01px") },
  {
    name: "missing interaction checks",
    stdout:
      "All atlas-perf checks passed (layouts=48, minText=12.0px, minBtn=44px, minCard=44px, citadel spill counter-test=PASS (12), 20c/150q@4xCPU=59.4fps avg=16.8ms max=23.1ms, reduced-motion=ok, maxCityDrift=0.00px).\n",
  },
  {
    name: "failed keyboard interaction",
    stdout: COMPLETED_SUMMARY.replace("keyboard=ok", "keyboard=fail") + "\n",
  },
  {
    name: "missing wheel interaction",
    stdout: COMPLETED_SUMMARY.replace("wheel=ok, ", "") + "\n",
  },
  {
    name: "zero layouts",
    stdout: COMPLETED_SUMMARY.replace("layouts=48", "layouts=0") + "\n",
  },
  {
    name: "missing measured FPS",
    stdout: COMPLETED_SUMMARY.replace("20c/150q@4xCPU=59.4fps ", "") + "\n",
  },
  {
    name: "missing frame timings",
    stdout: COMPLETED_SUMMARY.replace("avg=16.8ms max=23.1ms, ", "") + "\n",
  },
  {
    name: "missing citadel check",
    stdout: COMPLETED_SUMMARY.replace("citadel spill counter-test=PASS (12), ", "") + "\n",
  },
  {
    name: "missing reduced-motion check",
    stdout: COMPLETED_SUMMARY.replace("reduced-motion=ok, ", "") + "\n",
  },
  {
    name: "missing city drift",
    stdout: COMPLETED_SUMMARY.replace(", maxCityDrift=0.00px", "") + "\n",
  },
]

for (const tc of incompleteCases) {
  const res = validateAtlasProofResult({ exitCode: 0, stdout: tc.stdout, stderr: "" })
  assert.equal(res.ok, false, `Expected incomplete case '${tc.name}' to be rejected`)
}

// 4. Failed process is rejected even if stdout contains a completed summary line.
{
  const res = validateAtlasProofResult({
    exitCode: 1,
    stdout: "",
    stderr: "Error: 20c/150q @ 4x CPU while moving/zooming is not smooth\n",
  })
  assert.equal(res.ok, false, "Expected nonzero exit to be rejected")
  if (!res.ok) assert.match(res.reason, /code 1/)
}

{
  const res = validateAtlasProofResult({
    exitCode: 1,
    stdout: `${COMPLETED_SUMMARY}\n`,
    stderr: "",
  })
  assert.equal(res.ok, false, "Expected nonzero exit with completed stdout to be rejected")
}

// 5. Missing or unusable executable fails clearly.
assert.throws(() => verifyChromiumExecutable(undefined), /no verified Chromium executable/i)
assert.throws(() => verifyChromiumExecutable("   "), /no verified Chromium executable/i)
assert.throws(
  () => verifyChromiumExecutable("/nonexistent/ichor-atlas-proof-missing-chrome"),
  /failed to run|failed --version/i,
)

console.log("atlas-proof validator regression passed (completed, zero-exit skip, incomplete, failed process, missing executable).")
