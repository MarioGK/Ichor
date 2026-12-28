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
  const start = body.indexOf("3–9")
  const section = body.slice(start).split(/^##+ /m)[0] ?? ""
  for (const phrase of [
    "3–9", "seven", "eight", "Markdown", "safe HTML", "list", "gallery", "comparison", "plain answer label",
    "available panel", "pros and cons", "side by side", "labels wrap", "**Recommended**", "marks your selection",
    "selected count", "in reach", "while you type", "reconnecting", "draft",
    ...(page === "planning.md" ? ["**Send 2 selected**", "**Reply**"] : ["**Send**"]),
  ]) {
    assert.ok(section.includes(phrase), `${page} needs ${phrase} in the ordinary question guidance`)
  }
  for (const path of [
    "../../src/web/game/question-options.tsx", "../../src/web/game/question-options.css",
    "../../src/web/game/question-actions.ts", "../../deploy/tests/adaptive-layout.ts", "../../deploy/tests/adaptive-page.ts",
  ]) {
    assert.ok(section.includes(`](${path})`) && read(path).trim(), `${page} needs a working question link to ${path}`)
  }
  for (const path of [`../../src/web/game/${source}`, `../../deploy/tests/${proof}`, "../../deploy/tests/adaptive-docs.ts"]) {
    assert.ok(body.includes(`](${path})`) && read(path).trim(), `${page} needs a working link to ${path}`)
  }
  if (page !== "planning.md") assert.ok(body.includes("](planning.md#private-beta-exercise)"), page)
}

const [history, release] = planning.split("## Quest 171 release checks")
const [exercise, evidence] = history?.split("## Private beta exercise")[1]?.split("## Quest 140 evidence") ?? []
assert.ok(exercise && evidence, "Keep the private exercise and quest evidence together")
assert.match(exercise, /fresh private draft.*Never open an existing draft, question or approval/)
assert.match(exercise, /random UUID[\s\S]*Q140-RUN.*select several.*#RRGGBB/)
const colours = [...exercise.matchAll(/(\w+) #([\da-f]{6})\b/gi)]
assert.equal(colours.length, 9)
assert.equal(new Set(colours.map(match => match[1])).size, 9)
assert.equal(new Set(colours.map(match => match[2]!.toUpperCase())).size, 9)
assert.match(exercise, /unique marker.*stop without answering.*Mint.*Plum.*\*\*Send 2 selected\*\* once/)
assert.match(exercise, /private conversation.*answer appears once.*absent from workspace chat and Inbox.*Stop before Start/)
assert.ok(evidence.includes("December 27, 2026 the owner approved “Adaptive (recommended) — Ichor picks a list, gallery or comparison. Choose one, several or write an answer.”"))
assert.match(evidence, /only ordinary questions in God chat, Inbox, quests and Plan first/)
assert.match(evidence, /Independent Flash Angel[\s\S]*text-only DOM[\s\S]*delivery[\s\S]*privacy[\s\S]*image-capable reviewer[\s\S]*phone-sheet\.png/)
assert.ok(release, "Keep the Quest 171 release checks separate from historical evidence")
for (const phrase of [
  "adaptive-{layout,fixtures}.ts", "ICHOR_ADAPTIVE_SHOTS",
  "bun deploy/tests/adaptive-page.ts --require-browser --engines chromium,webkit",
  "medians", "1109", "691", "1514", "460", "3×3", "4+4+1", "22 px", "44 px",
  "360", "390", "tablet", "1440", "split panes", "multiple Inbox cards", "zoom", "resize", "keyboard",
  "exact delivery once", "God chat, Inbox, quests and Plan first", "recovery after reconnecting",
]) assert.ok(release.includes(phrase), `Quest 171 release checks need ${phrase}`)
for (const stage of ["before", "after"]) {
  assert.ok(release.includes(`bun deploy/tests/adaptive-layout.ts --require-browser --engines chromium,webkit --capture=${stage}`))
}
assert.match(release, /independent image-capable reviewer.*matched screenshots.*phone-sheet\.png.*findings to Flash/)
assert.match(release, /independent DeepSeek V4\.1 Flash Angel.*reproduce.*text-only DOM geometry.*original and final measurements.*hit tests/)
assert.match(release, /Release requires a passing independent Flash verdict/)
console.log("Adaptive questions: three guides, private nine-colour exercise, matched captures and independent review")
