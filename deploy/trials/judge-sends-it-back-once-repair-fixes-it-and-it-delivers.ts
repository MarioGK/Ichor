/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("judge sends it back once, repair fixes it, and it delivers", async c => {
  const p = c.project({ push: "alone" })
  c.agent(byRole({
    leader: json({
      summary: "Create greet.txt.",
      hard: 1,
      tasks: [
        { n: 1, title: "Write greet.txt", brief: "Create greet.txt saying hello", role: "builder", done_means: "greet.txt says hello", files: ["greet.txt"], after: [] },
      ],
      tests: ["greet.txt says hello"],
      ask: false,
    }),
    builder: t => {
      t.write("greet.txt", "helo\n")
      t.ship("Write greet.txt")
      return json({ done: true, summary: "Wrote greet.txt", checks: [{ what: "cat greet.txt", passed: true, saw: "helo" }] })
    },
    check: passCheck,
    judge: [
      json({ passed: false, evidence: ["greet.txt has a typo"], problems: ["Fix typo in greet.txt: write hello instead of helo"] }),
      json({ passed: true, evidence: ["greet.txt now says hello"], problems: [] }),
    ],
    repair: t => {
      t.write("greet.txt", "hello\n")
      t.ship("Fix typo in greet.txt")
      return json({ done: true, summary: "Fixed typo in greet.txt", checks: [{ what: "cat greet.txt", passed: true, saw: "hello" }] })
    },
  }))
  const q = c.post(p, { title: "Write greeting", goal: "greet.txt says hello" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.round === 2, `Expected 2 judging rounds, saw ${done.round}.`)
  need(c.mainFile(p, "greet.txt") === "hello\n", "Repaired greet.txt must be on main.")
  need(c.tasks(q.id).length === 2 && c.tasks(q.id)[1]!.role === "repair", "A repair task must have run.")
})
