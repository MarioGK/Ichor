/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("two-task quest is planned, built, tested once together, judged, pushed and delivered", async c => {
  const p = c.project({ push: "alone" })
  c.agent(byRole({
    leader: json({
      summary: "Add alpha.txt and beta.txt in parallel.",
      hard: 1,
      tasks: [
        { n: 1, title: "Add alpha", brief: "Create alpha.txt", role: "builder", done_means: "alpha.txt exists", files: ["alpha.txt"], after: [] },
        { n: 2, title: "Add beta", brief: "Create beta.txt", role: "builder", done_means: "beta.txt exists", files: ["beta.txt"], after: [] },
      ],
      tests: ["Both files are present on main"],
      ask: false,
    }),
    builder: t => {
      const file = t.title.includes("alpha") ? "alpha.txt" : "beta.txt"
      t.write(file, `${file}\n`)
      t.ship(`Add ${file}`)
      return json({ done: true, summary: `Created ${file}`, checks: [{ what: `read ${file}`, passed: true, saw: file }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["alpha.txt and beta.txt are both present"], problems: [] }),
  }))
  const q = c.post(p, { title: "Add two files", goal: "alpha.txt and beta.txt exist on main" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.commit && done.commit === c.mainCommit(p), "Judged commit must match main.")
  need(c.mainFile(p, "alpha.txt") === "alpha.txt\n" && c.mainFile(p, "beta.txt") === "beta.txt\n", "Both files must be on main.")
  const tasks = c.tasks(q.id)
  need(tasks.length === 2 && tasks.every(t => t.state === "done" && !!t.commit && !t.check), "Both tasks must be done, and nobody checks a single part.")
  need(c.turns.length === 4, `Expected 4 turns (leader, 2 builders, judge), saw ${c.turns.length}.`)
  need((done.events ?? []).filter(e => e.what === "step" && e.step === "test").length === 1, "Everything is tested exactly once: what the Angel saw goes live as it is.")
})
