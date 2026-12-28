import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const guides = resolve(import.meta.dir, "../../docs/product")
const read = (path: string) => readFileSync(resolve(guides, path), "utf8")
const planning = read("planning.md")
for (const [page, source, proof] of [
  ["conversation.md", "god-question.tsx", "god-question-view.ts"],
  ["recovery.md", "question.tsx", "questions.ts"],
  ["planning.md", "brainstorm-parts.tsx", "brainstorm-god.ts"],
] as const) {
  const body = read(page)
  for (const phrase of ["3–9", "seven", "eight", "Markdown", "safe HTML", "list", "gallery", "comparison", "plain answer label"]) {
    assert.ok(body.includes(phrase), `${page} needs ${phrase}`)
  }
  for (const path of [`../../src/web/game/${source}`, `../../deploy/tests/${proof}`, "../../deploy/tests/adaptive-docs.ts"]) {
    assert.ok(body.includes(`](${path})`) && read(path).trim(), `${page} needs a working link to ${path}`)
  }
  if (page !== "planning.md") assert.ok(body.includes("](planning.md#private-beta-exercise)"), page)
}

const [exercise, evidence] = planning.split("## Private beta exercise")[1]?.split("## Quest 140 evidence") ?? []
assert.ok(exercise && evidence, "Keep the private exercise and quest evidence together")
assert.match(exercise, /fresh private draft.*Never open an existing draft, question or approval/)
assert.match(exercise, /random UUID[\s\S]*Q140-RUN.*select several.*#RRGGBB/)
const colours = [...exercise.matchAll(/(\w+) #([\da-f]{6})\b/gi)]
assert.equal(colours.length, 9)
assert.equal(new Set(colours.map(match => match[1])).size, 9)
assert.equal(new Set(colours.map(match => match[2]!.toUpperCase())).size, 9)
assert.match(exercise, /unique marker.*stop without answering.*Mint.*Plum.*\*\*Reply\*\* once/)
assert.match(exercise, /private conversation.*answer appears once.*absent from workspace chat and Inbox.*Stop before Start/)
assert.ok(evidence.includes("December 27, 2026 the owner approved “Adaptive (recommended) — Ichor picks a list, gallery or comparison. Choose one, several or write an answer.”"))
assert.match(evidence, /only ordinary questions in God chat, Inbox, quests and Plan first/)
assert.match(evidence, /Independent Flash Angel[\s\S]*text-only DOM[\s\S]*delivery[\s\S]*privacy[\s\S]*image-capable reviewer[\s\S]*phone-sheet\.png/)
console.log("Adaptive questions: three guides, private nine-colour exercise and independent review checklist")
