import assert from "node:assert/strict"
import "../../src/quests.ts"
import { flashAnswered, flashObservation } from "../../src/engine/flash-verdict.ts"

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
  " N/A ", "n/a.", "**N/A**", "Not applicable", "one specific result",
]
const results = [
  "P7 exit 0",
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
}
console.log("Full and small Flash reviews reject paths, screenshot links and placeholders in evidence and saw. Observations and blockers still count.")
