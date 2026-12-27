import assert from "node:assert/strict"
import "../../src/quests.ts"
import { FLASH_CORRECTION, FLASH_REVIEW_NOW } from "../../src/angel-review.ts"
import { applyFindings, readMissingAsked, readRawFindings } from "../../src/engine/findings.ts"
import { flashAnswered } from "../../src/engine/flash-verdict.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import { judge, look } from "../../src/prompts.ts"
import type { Project, Quest } from "../../src/types.ts"

function independent(prompt: string) {
  assert.match(prompt, /Reuse prior answers only within their original scope/)
  assert.match(prompt, /Answers, earlier assurances and builder claims are never proof/)
  assert.match(prompt, /Never ask the owner to certify implementation/)
  assert.match(prompt, /Reject unsupported completion claims/)
  assert.match(prompt, /Pass only with independent evidence and no blocker/)
}

const decision = "Use CSV for this report."
const claim = "Builder says the export is complete."
const proof = "[P7] $ bun export.ts — now: exit 0, before: exit 1"
for (const name of ["Ichor", "Bryta"]) {
  const p: Project = {
    id: name.toLowerCase(), name, url: "https://example.invalid/" + name, branch: "main",
    rule: "any", servers: [], push: "ask", models: { ...BALANCED, judge: FLASH_ANGEL },
  }
  const q: Quest = {
    id: p.id + "-60", project: p.id, n: 60, title: "Export", goal: "Export the report.",
    state: "judging", round: 2, at: 1,
    questions: [{
      id: "format", n: 1, who: "leader", thread: "plan", server: "beta-gods", at: 2,
      parts: [{ text: "Which report format?", choices: ["CSV", "JSON"] }],
      kind: "asked", about: "other", state: "answered", by: "owner", answer: decision,
    }],
  }
  const input = { tasks: [], files: "src/export.ts", godNote: claim }
  const repeated = judge(p, q, { ...input, passed: "abcdef1", proofs: proof })
  assert.ok(repeated.includes(claim) && repeated.includes(proof))
  assert.match(repeated, /git diff abcdef1\.\.HEAD.*Reuse earlier wish evidence/)
  for (const prompt of [judge(p, q, input), look(p, { ...q, small: true }, input), repeated]) {
    assert.ok(prompt.includes(`in "${name}"`) && prompt.includes(decision))
    independent(prompt)
    assert.match(prompt, /Investigate gaps independently within budget.*affected path once/)
    assert.match(prompt, /changed path and what you observed there, or a proof ID and its result/)
  }
  console.log(name, "Flash full, small and join reviews separate decisions from evidence")
}

independent(FLASH_REVIEW_NOW)
assert.match(FLASH_REVIEW_NOW, /Skip all further tool calls/)
independent(FLASH_CORRECTION)
assert.match(FLASH_CORRECTION, /Keep all observed failures.*affected path.*actual result/)
assert.match(FLASH_CORRECTION, /Do not restart the review/)

for (const small of [false, true]) {
  // flashAnswered requests a correction for an incomplete verdict. It does not grant a pass.
  const bare = { passed: true, built: claim, look: decision, evidence: [], asked: [] }
  assert.equal(flashAnswered(bare, small), false)
  assert.equal(flashAnswered({ passed: false }, small), false)
  assert.ok(flashAnswered({ ...bare, evidence: ["P7 export: exit 1 before, exit 0 now"] }, small))
  assert.ok(flashAnswered({ passed: true, asked: [{ of: 1, there: true, saw: "src/export.ts writes CSV rows" }] }, small))

  const saw = "src/export.ts returned JSON for the CSV report"
  const incomplete = { asked: [{ of: 1, there: false, saw }] }
  assert.equal(flashAnswered(incomplete, small), false)
  const corrected = { ...incomplete, passed: false }
  for (const verdict of [corrected, { ...corrected, passed: true }]) {
    assert.ok(flashAnswered(verdict, small))
    const result = applyFindings(undefined, readMissingAsked(verdict.asked), 2, new Set(), true)
    assert.equal(result.musts.length, 1)
    assert.ok(result.musts[0]!.text.includes(saw))
  }
  const optional = readRawFindings({ findings: [{ stops: "later", text: "Add a sample report" }] })
  const live = readMissingAsked([{ of: 2, there: false, live: true, saw: "Needs live report traffic" }])
  assert.deepEqual([...optional, ...live].map(f => f.weight), ["later", "later"])
}
console.log("Bare passes need correction, evidence is usable and observed misses still block delivery")
