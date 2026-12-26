/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("missing wish with there:false reaches repair alongside another must finding", async c => {
  const p = c.project({ push: "alone" })
  let j = 0, r = 0
  let repairPrompt = "", judgeRound2Prompt = ""
  c.agent(byRole({
    leader: json({
      summary: "Create core.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write core", brief: "Write core.txt", role: "builder", done_means: "core.txt works", files: ["core.txt"], after: [] }],
      tests: ["core.txt works"],
      ask: false,
    }),
    builder: t => {
      t.write("core.txt", "core\n")
      t.ship("Write core")
      return json({ done: true, summary: "Wrote core", checks: [{ what: "cat core.txt", passed: true, saw: "core" }] })
    },
    check: passCheck,
    repair: t => {
      r++
      repairPrompt = t.message
      t.write("core.txt", "core fixed\nversion 1\n")
      t.ship("Fix crash and add footer")
      return json({ done: true, summary: "Fixed both", checks: [{ what: "cat core.txt", passed: true, saw: "core fixed version 1" }] })
    },
    judge: t => {
      j++
      if (j === 1) {
        return json({
          passed: false,
          evidence: ["checked core.txt"],
          asked: [
            { of: 1, what: "core.txt works", there: true, saw: "core present" },
            { of: 2, what: "Include version footer", there: false, saw: "footer missing from core.txt" },
          ],
          findings: [{ text: "Crash on empty input", stops: "must", was: 0 }],
          gone: [],
        })
      }
      judgeRound2Prompt = t.message
      return json({
        passed: true,
        built: "Fixed empty input crash and added version footer.",
        evidence: ["core.txt handles empty input and has footer"],
        asked: [
          { of: 1, what: "core.txt works", there: true, saw: "core fixed" },
          { of: 2, what: "Include version footer", there: true, saw: "version 1 present" },
        ],
        findings: [],
        gone: [],
      })
    },
  }))
  const q = c.post(p, { title: "Missing wish with must finding", goal: "core.txt works", words: ["Include version footer"] })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(done.round === 2 && j === 2 && r === 1, `Expected 1 repair and round 2 delivery, saw round=${done.round} j=${j} r=${r}.`)
  need(repairPrompt.includes("Crash on empty input") && repairPrompt.includes("Asked for and not there: Include version footer (footer missing from core.txt)"),
    `Repair prompt must include both the must finding and the there:false wish:\n${repairPrompt}`)
  need(judgeRound2Prompt.includes("#1 [must, open]: Crash on empty input")
    && judgeRound2Prompt.includes("#2 [must, open]: Asked for and not there: Include version footer (footer missing from core.txt)"),
    `Round 2 Judge must see both must findings:\n${judgeRound2Prompt}`)
  need(done.findings?.length === 2 && done.findings.every(f => f.weight === "must" && !f.open),
    `Both must findings must be closed on delivery, got ${JSON.stringify(done.findings)}`)
})
