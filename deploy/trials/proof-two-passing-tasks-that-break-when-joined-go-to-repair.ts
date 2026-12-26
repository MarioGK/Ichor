/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("proof: two passing tasks that break when joined go to repair before Judge", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" }, { "a.txt": "0\n", "b.txt": "0\n" })
  let judgeCount = 0, repairRuns = 0, repairTaskHadBefore = false
  c.agent(byRole({
    leader: json({
      summary: "Update a.txt and b.txt in parallel.",
      hard: 2,
      tasks: [
        { n: 1, title: "Update a", brief: "Write 1 to a.txt", role: "builder", done_means: "a=1 and b!=2", proof: [{ run: "test \"$(cat a.txt)\" = 1 && test \"$(cat b.txt)\" != 2", before: true }], files: ["a.txt"], after: [] },
        { n: 2, title: "Update b", brief: "Write 2 to b.txt", role: "builder", done_means: "b=2 or 3", proof: [{ run: "test \"$(cat b.txt)\" != 0", before: true }], files: ["b.txt"], after: [] },
      ],
      tests: ["both work together"],
      ask: false,
    }),
    builder: t => {
      if (t.title.includes("Update a")) {
        t.write("a.txt", "1\n")
        t.ship("Set a=1")
        return json({ done: true, result: "Set a=1.", summary: "a.txt is 1." })
      }
      t.write("b.txt", "2\n")
      t.ship("Set b=2")
      return json({ done: true, result: "Set b=2.", summary: "b.txt is 2." })
    },
    check: passCheck,
    repair: t => {
      repairRuns++
      need(judgeCount === 0, `Repair for failing joined proof must run BEFORE any Judge starts (judgeCount=${judgeCount}).`)
      repairTaskHadBefore = t.message.includes("$ test ") && t.message.includes("Now: exit 1")
      t.write("b.txt", "3\n")
      t.ship("Set b=3 so both proofs pass")
      return json({ done: true, result: "Set b=3.", summary: "b.txt is now 3." })
    },
    judge: () => {
      judgeCount++
      return json({ passed: true, built: "Updated a and b cleanly.", evidence: ["ok"], asked: [{ of: 1, what: "both", there: true, saw: "ok", proof: ["P1", "P2"] }], findings: [] })
    },
  }))
  const q = c.post(p, { title: "Joined break", goal: "a.txt and b.txt work together" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(repairRuns === 1 && judgeCount === 1, `Expected 1 repair before 1 judge, got repair=${repairRuns} judge=${judgeCount}.`)
  need(repairTaskHadBefore, "The repair must receive the command that failed and what it said.")
  need(done.round === 2, `Failing quest proof must count as a round, got round=${done.round}.`)
  need(c.mainFile(p, "a.txt") === "1\n" && c.mainFile(p, "b.txt") === "3\n", "Repaired files must be on main.")
  need(done.proofs?.map(pr => pr.id).join(",") === "P1,P2", `Expected stable proof IDs P1,P2, got ${JSON.stringify(done.proofs?.map(pr => pr.id))}`)
})
