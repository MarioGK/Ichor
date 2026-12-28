// Portable to d517ffebb9ddc191e009aae72006b0b54b5c364566c270334870e91d0d54e97b with --baseline.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-counts-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { quickAnswers } = await import("../../src/quick-answer.ts")
  const { readPlanReply } = await import("../../src/god/brainstorm-turn.ts")
  const { parseAsk } = await import("../../src/ask.ts")
  const baseline = process.argv.includes("--baseline")
  const draft = { id: "draft", by: "owner", version: 1, updated: 1, projects: ["garden"], turns: [] }
  const question = "Which flower?"
  const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 12].map(count => {
    const labels = Array.from({ length: count }, (_, i) => "Flower " + (i + 1))
    const quick = quickAnswers(labels)
    const plan = readPlanReply(draft, JSON.stringify({
      phase: "ideas", text: "Pick a flower.", question, choices: labels.map(label => ({ label, detail: label + " in spring" })),
    }))?.choices?.map(o => o.label)
    const ask = parseAsk({ about: "other", ask: [{ question, choices: labels }] })?.parts[0]?.choices
    console.log(count, "quickAnswers", quick.length, "readPlanReply", plan?.length ?? "rejected", "parseAsk", ask?.length ?? "rejected")
    return { count, labels, quick, plan, ask }
  })
  for (const { count, labels, quick, plan, ask } of rows) {
    assert.deepEqual(quick, baseline ? labels.slice(0, 2) : labels)
    assert.deepEqual(ask, labels)
    // Only the quest parser previously supported long lists. Plan first requires two alternatives.
    if (count <= 9 || baseline) assert.deepEqual(plan, count < 2 || (baseline && count > 5) ? undefined : labels)
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
