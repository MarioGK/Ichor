import assert from "node:assert/strict"
import "../../src/quests.ts"
import { flashAnswered, flashFindings, flashObservation } from "../../src/engine/flash-verdict.ts"

const empty = [
  "/tmp/a.png /tmp/b.png",
  '1. "/tmp/first shot.png"\n2. "/tmp/second shot.png"',
  "`/tmp/phone.webp`, '/tmp/desktop.JPG'.",
  "- /tmp/before.png\n- /tmp/after.png",
  "Before: /tmp/before.png → After: /tmp/after.png",
  "[phone screenshot](/tmp/phone.png)",
  "![Save on desktop](https://example.invalid/save.png?v=3) [phone](/tmp/a.jpeg)",
  "Screenshots: [before](/tmp/before.png) and [after](/tmp/after.gif)",
  "src/export.ts, deploy/tests/export.ts",
  "P1", "[P1], [P2]", "OK.", "Passed", "Failed", "not proven", "unverified", "not verified", "[P1] not verified",
  "path and observed failure", "affected path and observed failure",
  " N/A ", "n/a.", "**N/A**", "Not applicable", "one specific result",
]
const results = [
  "P7 exit 0",
  "[P1] passed",
  "src/export.ts writes CSV rows",
  "[phone](/tmp/phone.png) shows a 48 px Save button.",
  "/tmp/before.png → /tmp/after.png: 1,203 pixels changed",
  "N/A is displayed for missing prices",
]
assert.deepEqual(empty.filter(flashObservation), [], "Attachments and placeholders counted as observations")
for (const small of [false, true]) {
  for (const value of [...empty, ...results]) {
    const observed = results.includes(value)
    assert.equal(flashObservation(value), observed, value)
    assert.equal(flashAnswered({ passed: true, evidence: [value] }, small), observed, value)
    assert.equal(flashAnswered({ passed: true, evidence: value }, small), observed, value)
    assert.equal(flashAnswered({ passed: true, asked: [{ of: 1, there: true, saw: value }] }, small), observed, value)
  }
  assert.ok(flashAnswered({ passed: true, evidence: ["n/a", results[0]] }, small))
  assert.ok(flashAnswered({ passed: false, findings: ["Save lost the draft"] }, small))
  for (const passed of [true, false]) {
    const verdict = { passed, evidence: results }
    for (const missing of [{}, { of: 1, saw: results[0] }, { of: 1, there: false, saw: "not verified" }]) {
      assert.equal(flashAnswered({ ...verdict, asked: [missing] }, small), false, JSON.stringify(missing))
    }
    const sample = { stops: "must", text: "affected path and observed failure" }
    assert.equal(flashAnswered({ ...verdict, findings: [sample] }, small), false)
    const mixed = { ...verdict, findings: [sample, "Save lost the draft"] }
    assert.ok(flashAnswered(mixed, small))
    assert.deepEqual(flashFindings(mixed), [{ weight: "must", text: "Save lost the draft" }])
  }
}
console.log("Full and small Flash reviews reject paths, screenshot links and placeholders in evidence and saw. Observations and blockers still count.")
