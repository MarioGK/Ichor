import assert from "node:assert/strict"
import { FLASH_CORRECTION, FLASH_REVIEW_NOW } from "../../src/angel-review.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import * as prompts from "../../src/prompts.ts"
import type { Project, Quest } from "../../src/types.ts"

const project: Project = {
  id: "p", name: "Ichor", url: "https://example.invalid/repo", branch: "main",
  rule: "any", servers: [], push: "ask", models: { ...BALANCED, judge: FLASH_ANGEL },
}
const quest: Quest = {
  id: "q", n: 7, project: project.id, title: "Save button", state: "judging", at: 1, round: 1,
  goal: "Keep Save visible.", words: ["Keep the shortcut.", "Compare the same journey across users."],
}
const retry: Quest = {
  ...quest, round: 2, findings: [{ n: 3, open: true, weight: "must", rounds: [1], text: "Save is clipped." }],
}
const input = { files: "/tmp/button.png", proofs: "[P7] $ bun check-button.ts\nnow: exit 0" }
const normal = { ...input, tasks: [], model: FLASH_ANGEL }
const failure = 'unsupported tool output part type "input_image"; tool messages carry text only'

function textOnly(message: string) {
  assert.match(message, /All tool output must be text only/, failure)
  assert.match(message, /Skip tools that automatically attach images.*save-to-file/, failure)
  assert.match(message, /Never use image-reading tools .*view_image.* or return inline screenshots, image attachments, binary output or base64 image content in tool results/)
}

for (const [name, message] of Object.entries({
  normal: prompts.judge(project, quest, normal),
  short: prompts.look(project, { ...quest, small: true }, input),
  normalRecheck: prompts.judge(project, retry, normal),
  shortRecheck: prompts.look(project, { ...retry, small: true }, input),
  join: prompts.judge(project, quest, { ...normal, passed: "abcdef1" }),
})) {
  textOnly(message)
  for (const rule of [
    "1. Keep Save visible.", "2. Keep the shortcut.", "[P7]", "/tmp/button.png",
    "Independently check the diff", "try the main affected path once",
    "360 and 390 px with touch and 1440 px", "browser from the shell",
    "DOM text", "computed layout", "overflow", "touch-target sizes", "interaction results",
    "save screenshots to $HOME/ichor/shots/", "existing PNGs and new screenshots with shell pixel measurements",
    "inspect phone-sheet.png, measure it in the shell",
    "A screenshot path alone is not evidence", 'absolute paths in "shots"', '"pair":{"before":"/abs.png","after":"/abs.png"}',
    'one short "asked" result per numbered wish', "actual proof IDs or []", "could not verify",
    "Only for requested cross-user journeys", "bun deploy/angel-journey.ts in Ichor",
    "applicable isolated project fixture", "isolated test accounts only", "never live data or access changes",
    "Independently compare before and after at matching steps with equivalent inputs",
    "new Member", "returning Owner", "Member on a controlled poor connection",
    "evidence and asked.saw cite proof IDs", "connection conditions observed",
    "role expectations and actual outcomes per step", "first unexpected divergence", "unavailable evidence with reasons",
    "Expected permission differences and missing results alone prove no regression",
    "before/after pairs at 360 and 390 px touch and 1440 px desktop",
    "separate visual inspection by a capable reviewer", "Flash reports text measurements only",
    "path and observed failure", "Pass only with evidence",
  ]) assert.ok(message.includes(rule), name + " missing " + rule)
  if (name.endsWith("Recheck")) assert.match(message, /#3: Save is clipped\./)
  if (name === "join") assert.match(message, /git diff abcdef1\.\.HEAD/)
  const shape = JSON.parse(message.trim().split("\n").at(-1)!)
  assert.equal(shape.small, name.startsWith("short") ? true : undefined)
  assert.equal(shape.passed, true)
  assert.deepEqual(shape.asked, [{ of: 1, there: true, saw: "", proof: [], promises: [{ quote: "", proof: [] }] }])
  for (const key of ["evidence", "findings", "gone", "shots"]) assert.ok(Array.isArray(shape[key]))
  console.log(name, "requires text-only inspection, wish evidence and scoped journey comparison")
}

const unrelated = { ...quest, words: ["Keep the shortcut."] }
assert.doesNotMatch(prompts.judge(project, unrelated, normal), /angel-journey/)
assert.doesNotMatch(prompts.look(project, unrelated, input), /angel-journey/)
assert.match(prompts.judge(project, unrelated, { ...normal, proofs: "[P8] $ bun deploy/angel-journey.ts" }), /first unexpected divergence/)

for (const followUp of [FLASH_CORRECTION, FLASH_REVIEW_NOW]) {
  textOnly(followUp)
  assert.match(followUp, /Skip all further tool calls/)
  assert.match(followUp, /independent observations, proof IDs per wish, concrete failures/)
  assert.match(followUp, /absolute screenshot paths in "shots" and "pair"/)
  assert.match(followUp, /State gaps separately. Never pass without evidence/)
}
assert.match(FLASH_CORRECTION, /"passed" as a boolean/)
assert.match(FLASH_REVIEW_NOW, /Finish the Angel review now/)
console.log("Correction and finish requests preserve evidence without more tools")
