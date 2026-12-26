/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("same finding three times is stuck at round three", async c => {
  // Part A: same finding repeated via `was`, even when Judge tries to downgrade it to `later` with passed:true.
  const p1 = c.project({ push: "alone" })
  let j1 = 0, r1 = 0
  c.agent(byRole({
    leader: json({
      summary: "Create auth.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write auth", brief: "Write auth.txt", role: "builder", done_means: "auth.txt safe", files: ["auth.txt"], after: [] }],
      tests: ["auth.txt safe"],
      ask: false,
    }),
    builder: t => {
      t.write("auth.txt", "open\n")
      t.ship("Write auth")
      return json({ done: true, summary: "Wrote auth", checks: [{ what: "cat auth.txt", passed: true, saw: "open" }] })
    },
    check: passCheck,
    repair: t => {
      r1++
      t.write("auth.txt", `try-${r1}\n`)
      t.ship(`Repair ${r1}`)
      return json({ done: true, summary: `Repair ${r1}`, checks: [{ what: "cat auth.txt", passed: true, saw: `try-${r1}` }] })
    },
    judge: () => {
      j1++
      if (j1 === 1) return json({ passed: false, evidence: ["checked"], findings: [{ text: "Missing auth guard", stops: "must", was: 0 }] })
      if (j1 === 2) return json({ passed: false, evidence: ["checked"], findings: [{ text: "Missing auth guard still present", stops: "must", was: 1 }] })
      // Round 3: tries to downgrade #1 to "later" and mark passed:true — engine must keep it "must" and stop at round 3.
      return json({
        passed: true,
        evidence: ["checked"],
        asked: [{ of: 1, what: "auth.txt safe", there: true, saw: "checked" }],
        findings: [{ text: "Missing auth guard (small)", stops: "later", was: 1 }],
      })
    },
  }))
  const q1 = c.post(p1, { title: "Same finding three times", goal: "auth.txt safe" })
  const stuck1 = await c.waitFor(q1.id, x => x.state === "stuck", 45_000)
  need(stuck1.round === 3 && j1 === 3 && r1 === 2, `Expected stuck at round 3, saw round=${stuck1.round} j=${j1} r=${r1}.`)
  need(stuck1.why?.includes("It did not pass in 3 rounds"), `Unexpected stuck why: ${stuck1.why}`)
  need(stuck1.findings?.length === 1 && stuck1.findings[0]!.weight === "must" && stuck1.findings[0]!.open && stuck1.findings[0]!.rounds.join(",") === "1,2,3",
    `Expected #1 kept as must across rounds 1,2,3, got ${JSON.stringify(stuck1.findings)}`)
  need(stuck1.left?.findings.join(",") === "1", `Expected left=[1], got ${JSON.stringify(stuck1.left)}`)

  // Part B: equal text ignoring spaces and case with was:0 in round 3 counts as NOT new -> stuck at round 3.
  const p2 = c.project({ push: "alone" })
  let j2 = 0, r2 = 0
  c.agent(byRole({
    leader: json({
      summary: "Create ui.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write ui", brief: "Write ui.txt", role: "builder", done_means: "ui.txt ok", files: ["ui.txt"], after: [] }],
      tests: ["ui.txt ok"],
      ask: false,
    }),
    builder: t => {
      t.write("ui.txt", "v0\n")
      t.ship("Write ui")
      return json({ done: true, summary: "Wrote ui", checks: [{ what: "cat ui.txt", passed: true, saw: "v0" }] })
    },
    check: passCheck,
    repair: t => {
      r2++
      t.write("ui.txt", `v${r2}\n`)
      t.ship(`Repair ${r2}`)
      return json({ done: true, summary: `Repair ${r2}`, checks: [{ what: "cat ui.txt", passed: true, saw: `v${r2}` }] })
    },
    judge: () => {
      j2++
      if (j2 === 1) return json({ passed: false, evidence: ["checked"], findings: [{ text: "Missing Error Banner", stops: "must", was: 0 }] })
      if (j2 === 2) return json({ passed: false, evidence: ["checked"], findings: [{ text: "Different round 2 bug", stops: "must", was: 0 }] })
      return json({ passed: false, evidence: ["checked"], findings: [{ text: "  missing   error\nbanner ", stops: "must", was: 0 }] })
    },
  }))
  const q2 = c.post(p2, { title: "Case-insensitive repeat", goal: "ui.txt ok" })
  const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck", 45_000)
  need(stuck2.round === 3 && j2 === 3 && r2 === 2, `Expected stuck at round 3 for text repeat, saw round=${stuck2.round} j=${j2} r=${r2}.`)
  need(stuck2.findings?.length === 2 && stuck2.findings[0]!.rounds.join(",") === "1,3" && stuck2.findings[0]!.open,
    `Repeated text must update #1 rather than create #3, got ${JSON.stringify(stuck2.findings)}`)
})
