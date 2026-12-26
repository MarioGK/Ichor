/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("proof: test passing before and after goes back with that reason", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" }, { "val.txt": "old\n" })
  let leaderRuns = 0, redoMsg = ""
  c.agent(byRole({
    leader: () => {
      leaderRuns++
      if (leaderRuns === 1) {
        return json({
          summary: "Use weak test.",
          hard: 1,
          tasks: [{
            n: 1, title: "Update val", brief: "Write new to val.txt", role: "builder",
            done_means: "val.txt says new",
            proof: [{ run: "echo always-ok", before: true }],
            files: ["val.txt"], after: [],
          }],
          tests: ["val.txt says new"],
          ask: false,
        })
      }
      return json({
        summary: "Use real before/after test.",
        hard: 1,
        tasks: [{
          n: 2, title: "Update val properly", brief: "Write new to val.txt", role: "builder",
          done_means: "val.txt says new",
          proof: [{ run: "grep -q '^new$' val.txt", before: true }],
          files: ["val.txt"], after: [],
        }],
        tests: ["val.txt says new"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Update val properly")) {
        t.write("again.txt", "new\n")
        t.ship("Write new to val.txt")
        return json({ done: true, result: "Wrote new to val.txt.", summary: "val.txt updated." })
      }
      if (t.turn === 1) {
        t.write("val.txt", "new\n")
        t.ship("Write new with weak test")
        return json({ done: true, result: "Updated val.txt.", summary: "Updated val.txt." })
      }
      redoMsg = t.message
      return json({ done: false, result: "", summary: "The plan command passes on old code too and needs a stronger test." })
    },
    judge: json({ passed: true, built: "Updated val.txt.", evidence: ["Checked val.txt"], asked: [{ of: 1, what: "val.txt", there: true, saw: "verified", proof: ["P1"] }], findings: [] }),
  }))
  const q = c.post(p, { title: "Update val", goal: "val.txt says new" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(redoMsg.includes("code from before") && redoMsg.includes("proves nothing") && redoMsg.includes("Now: exit 0") && redoMsg.includes("Before: exit 0"),
    `Builder must be sent back with passes-on-both reason and both exit codes:\n${redoMsg}`)
  need(leaderRuns === 2, `Expected replan after done:false on bad plan command, saw ${leaderRuns}.`)
  need(done.state === "delivered" && c.mainFile(p, "val.txt") === "new\n", "Quest must deliver after replan.")
})
