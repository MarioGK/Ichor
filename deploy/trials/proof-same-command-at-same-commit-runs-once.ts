/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("proof: same command at same commit runs once", async c => {
  c.rawAnswers(true)
  const counter = `${root}/proof-run-count.log`
  const cmd = `echo run >> "${counter}" && test -f once.txt`
  const p = c.project({ push: "alone" })
  c.agent(byRole({
    leader: json({
      summary: "Create once.txt.",
      hard: 1,
      tasks: [{
        n: 1, title: "Create once", brief: "Write once.txt", role: "builder",
        done_means: "once.txt exists",
        proof: [{ run: cmd, why: "count executions" }],
        files: ["once.txt"], after: [],
      }],
      tests: ["once.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("once.txt", "ok\n")
      t.ship("Create once.txt")
      return json({ done: true, result: "Created once.txt.", summary: "Created once.txt." })
    },
    judge: json({ passed: true, built: "Created once.txt.", evidence: ["ok"], asked: [{ of: 1, what: "once.txt", there: true, saw: "ok", proof: ["P1"] }], findings: [] }),
  }))
  const q = c.post(p, { title: "Run once", goal: "once.txt exists" })
  await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  const lines = readFileSync(counter, "utf8").trim().split("\n").filter(Boolean)
  need(lines.length === 1, `Expected command to run exactly once across task and quest join (same tree), ran ${lines.length} times.`)
})
