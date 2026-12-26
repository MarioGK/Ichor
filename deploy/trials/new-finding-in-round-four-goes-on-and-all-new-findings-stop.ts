/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { statusMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("new finding in round four goes on and all-new findings stop after round six", async c => {
  // Part A: new must findings in rounds 1..4 go on and deliver in round 5.
  const p1 = c.project({ push: "alone" })
  const judgePrompts: string[] = []
  let j1 = 0, r1 = 0
  c.agent(byRole({
    leader: json({
      summary: "Create app.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write app", brief: "Write app.txt", role: "builder", done_means: "app.txt works", files: ["app.txt"], after: [] }],
      tests: ["app.txt passes"],
      ask: false,
    }),
    builder: t => {
      t.write("app.txt", "v1\n")
      t.ship("Initial app.txt")
      return json({ done: true, summary: "Wrote v1", checks: [{ what: "cat app.txt", passed: true, saw: "v1" }] })
    },
    check: passCheck,
    repair: t => {
      r1++
      t.write("app.txt", `r${r1}\n`)
      t.ship(`Repair ${r1}`)
      return json({ done: true, summary: `Repaired ${r1}`, checks: [{ what: "cat app.txt", passed: true, saw: `r${r1}` }] })
    },
    judge: t => {
      judgePrompts.push(t.message)
      j1++
      if (j1 <= 4) {
        return json({
          passed: false,
          evidence: [`checked round ${j1}`],
          asked: [
            { of: 1, what: "app.txt works", there: true, saw: "base works" },
            { of: 2, what: "extra wish", there: true, saw: "present" },
          ],
          findings: [{ text: `Distinct must bug in round ${j1}`, stops: "must", was: 0 }],
          gone: [],
        })
      }
      return json({
        passed: true,
        built: "Fixed all four rounds of findings in app.txt.",
        evidence: ["all four bugs repaired"],
        asked: [
          { of: 1, what: "app.txt works", there: true, saw: "app.txt passes" },
          { of: 2, what: "extra wish", there: true, saw: "present" },
        ],
        findings: [],
        gone: [],
      })
    },
  }))
  const q1 = c.post(p1, { title: "Four new rounds", goal: "app.txt works", words: ["Keep extra wish"] })
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
  need(done1.round === 5 && j1 === 5 && r1 === 4, `Expected 5 judge rounds and 4 repairs, saw round=${done1.round} j=${j1} r=${r1}.`)
  need(judgePrompts[0]!.includes("1. app.txt works") && judgePrompts[0]!.includes("2. Keep extra wish"), `Judge prompt must number wishes:\n${judgePrompts[0]}`)
  need(judgePrompts[1]!.includes("#1 [must, open]: Distinct must bug in round 1"), `Round 2 Judge must see #1 open:\n${judgePrompts[1]}`)
  need(judgePrompts[2]!.includes("#1 [must, repaired]: Distinct must bug in round 1") && judgePrompts[2]!.includes("#2 [must, open]: Distinct must bug in round 2"),
    `Round 3 Judge must see #1 repaired and #2 open:\n${judgePrompts[2]}`)
  need(done1.findings?.length === 4 && done1.findings.every(f => f.weight === "must" && !f.open),
    `All 4 must findings must be closed on delivery, got ${JSON.stringify(done1.findings)}`)

  // Part B: all-new must findings stop as stuck after round 6.
  const p2 = c.project({ push: "alone" })
  let j2 = 0, r2 = 0
  c.agent(byRole({
    leader: json({
      summary: "Create six.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write six", brief: "Write six.txt", role: "builder", done_means: "six.txt works", files: ["six.txt"], after: [] }],
      tests: ["six.txt passes"],
      ask: false,
    }),
    builder: t => {
      t.write("six.txt", "v0\n")
      t.ship("Initial six.txt")
      return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat six.txt", passed: true, saw: "v0" }] })
    },
    check: passCheck,
    repair: t => {
      r2++
      t.write("six.txt", `v${r2}\n`)
      t.ship(`Repair ${r2}`)
      return json({ done: true, summary: `Repair ${r2}`, checks: [{ what: "cat six.txt", passed: true, saw: `v${r2}` }] })
    },
    judge: () => {
      j2++
      return json({
        passed: false,
        evidence: [`round ${j2}`],
        findings: [{ text: `Brand new problem number ${j2}`, stops: "must", was: 0 }],
        gone: [],
      })
    },
  }))
  const q2 = c.post(p2, { title: "Six rounds limit", goal: "six.txt works" })
  const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck", 60_000)
  need(stuck2.round === 6 && j2 === 6 && r2 === 5, `Expected stuck at round 6 after 5 repairs, saw round=${stuck2.round} j=${j2} r=${r2}.`)
  need(stuck2.why?.includes("It did not pass in 6 rounds"), `Unexpected stuck why: ${stuck2.why}`)
  need(statusMod.inferStuckCause(stuck2) === "rounds", `Expected rounds stuck cause, got ${statusMod.inferStuckCause(stuck2)}`)
  need(stuck2.findings?.length === 6 && stuck2.left?.findings.length === 1 && stuck2.left.findings[0] === 6,
    `Expected 6 findings and left=[6], got findings=${stuck2.findings?.length} left=${JSON.stringify(stuck2.left)}`)
})
