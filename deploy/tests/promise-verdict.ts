import assert from "node:assert/strict"
import { askedUsable, readMissingAsked } from "../../src/engine/findings.ts"
import { flashAnswered, flashFindings } from "../../src/engine/flash-verdict.ts"
import { readAsked } from "../../src/engine/judging.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import { judge, look, wishesOf } from "../../src/prompts.ts"
import type { Project, Quest } from "../../src/types.ts"

const project: Project = {
  id: "p", name: "Ichor", url: "https://example.invalid/repo", branch: "main",
  rule: "any", servers: [], push: "ask", models: BALANCED,
}
const quest: Quest = {
  id: "q", n: 118, project: project.id, title: "Editor", state: "judging", at: 1, round: 1,
  goal: "  Save 🚀. Export. Undo.  ", words: ["  Keep drafts.  "],
}
const wishes = wishesOf(quest)
const known = new Set(["P1", "P2", "P3"])
const parent = { of: 1, there: true, what: "Editor", saw: "Save persisted", proof: ["P3", "unknown", "P3"] }
const save = { quote: "Save 🚀.", proof: ["P1"] }
const exportFile = { quote: "Export.", proof: ["P2"] }
const undo = { quote: "Undo.", proof: [] }
const parse = (promises: unknown, source = wishes) => readAsked([{ ...parent, promises }], known, source)?.[0]?.promises
const expected = [
  { start: 0, end: 8, proofs: ["P1"] },
  { start: 9, end: 16, proofs: ["P2"] },
  { start: 17, end: 22, proofs: [] },
]
const three = [save, exportFile, undo]
const ranges = parse(three)
assert.ok(ranges)
assert.deepEqual(ranges, expected)
assert.deepEqual(ranges.map(r => wishes[0]!.text.slice(r.start, r.end)), three.map(p => p.quote))
assert.deepEqual(parse(three.slice(0, 2)), expected)
assert.deepEqual(parse([save, undo]), [expected[0], { ...expected[1], proofs: [] }, expected[2]])
for (const proof of [["P1", "unknown"], ["P1", null], "P1", undefined, [" P1"]]) {
  assert.deepEqual(parse([{ ...save, proof }, exportFile, undo]), [{ ...expected[0], proofs: [] }, ...expected.slice(1)])
}
for (const invalid of [null, [], {}, [save, save], [exportFile, save], [{ quote: "save 🚀.", proof: ["P1"] }]]) {
  assert.deepEqual(parse(invalid), [{ start: 0, end: 22, proofs: [] }])
}
assert.deepEqual(parse([save], [{ n: 1, text: "Save 🚀. Save 🚀." }]), [{ start: 0, end: 17, proofs: [] }])
const checked = { ...parent, promises: three }
assert.deepEqual(readAsked([checked, checked], known, wishes)?.map(x => x.promises?.[0]?.proofs), [[], []])
assert.equal(readAsked([{ ...checked, of: "1" }], known, wishes)?.[0]?.promises, undefined)
assert.deepEqual(readAsked([parent], known, wishes), [
  { of: 1, there: true, what: "Editor", saw: "Save persisted", proofs: ["P3"] },
])
assert.equal(askedUsable([checked], wishes), false)
const amendment = { ...parent, of: 2, promises: [{ quote: "Keep drafts.", proof: ["P2"] }] }
assert.equal(askedUsable([checked, amendment], wishes), true)
assert.deepEqual(readAsked([amendment], known, wishes)?.[0]?.promises, [{ start: 0, end: 12, proofs: ["P2"] }])
const missing = { ...checked, there: false, saw: "Undo button missing" }
assert.equal(readMissingAsked([missing])[0]?.weight, "must")
assert.equal(flashFindings({ asked: [missing] })?.[0]?.weight, "must")
assert.equal(flashAnswered({ passed: true, asked: [{ ...checked, saw: "" }] }, false), false)

for (const scope of [{ whole: 1 }, { part: { from: "q", goal: "Whole campaign", words: 1 } }]) {
  const scoped = wishesOf({ ...quest, ...scope, words: ["Other part.", ...quest.words!] })
  assert.deepEqual(scoped, wishes)
  assert.deepEqual(parse([{ quote: "Other part.", proof: ["P1"] }], scoped), [{ start: 0, end: 22, proofs: [] }])
}
for (const model of ["normal", FLASH_ANGEL]) {
  const input = { model, files: "", tasks: [], proofs: "[P1] Save persisted" }
  for (const prompt of [judge(project, quest, input), look(project, quest, input)]) {
    assert.match(prompt, /1\. Save 🚀\. Export\. Undo\.\n2\. Keep drafts\./)
    assert.match(prompt, /every distinct promise in source order/)
    assert.match(prompt, /exact contiguous/)
    assert.match(prompt, /\[\] for gaps/)
    const item = JSON.parse(prompt.trim().split("\n").at(-1)!).asked[0]
    assert.deepEqual(item.promises, [{ quote: "", proof: [] }])
    assert.deepEqual(item.proof, model === FLASH_ANGEL ? [] : ["P1"])
  }
}
console.log("Exact numbered wish ranges, independent IDs, uncovered clauses and unchanged verdict checks", ranges)
