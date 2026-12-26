/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("two failures lead to one new plan that keeps finished work", async c => {
  const p = c.project({ push: "alone" })
  let keepRuns = 0, riskyRuns = 0, replanSawKeep = false, replanSawFailed = false
  c.agent(byRole({
    leader: [
      json({
        summary: "Write keep.txt and risky.txt.",
        hard: 2,
        tasks: [
          { n: 1, title: "Write keep", brief: "Create keep.txt", role: "builder", done_means: "keep.txt exists", files: ["keep.txt"], after: [] },
          { n: 2, title: "Write risky", brief: "Create risky.txt via approach A", role: "builder", done_means: "risky.txt passes", files: ["risky.txt"], after: [1] },
        ],
        tests: ["keep.txt and final output exist"],
        ask: false,
      }),
      t => {
        replanSawKeep = existsSync(join(t.worktree, "keep.txt")) && readFileSync(join(t.worktree, "keep.txt"), "utf8") === "kept\n"
        replanSawFailed = t.message.includes("approach A broke")
          && t.message.includes("approach A still broke")
          && t.message.includes("Created keep.txt")
          && t.message.includes("Create risky.txt via approach A")
          && t.message.includes("risky.txt passes")
        return json({
          summary: "Keep task 1 and finish via alt.txt.",
          hard: 2,
          tasks: [
            { n: 3, title: "Write alt", brief: "Create alt.txt instead", role: "builder", done_means: "alt.txt exists", files: ["alt.txt"], after: [1] },
          ],
          tests: ["keep.txt and alt.txt exist"],
          ask: false,
        })
      },
    ],
    builder: t => {
      if (t.title.includes("Write keep")) {
        keepRuns++
        t.write("keep.txt", "kept\n")
        t.ship("Add keep.txt")
        return json({ done: true, summary: "Created keep.txt", checks: [{ what: "cat keep.txt", passed: true, saw: "kept" }] })
      }
      if (t.title.includes("Write risky")) {
        riskyRuns++
        return json({ done: false, summary: riskyRuns === 1 ? "approach A broke" : "approach A still broke", checks: [] })
      }
      need(existsSync(join(t.worktree, "keep.txt")), "New plan's task must start from quest branch with finished work.")
      t.write("alt.txt", "alternative\n")
      t.ship("Add alt.txt")
      return json({ done: true, summary: "Created alt.txt", checks: [{ what: "cat alt.txt", passed: true, saw: "alternative" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["keep.txt and alt.txt are both on the branch"], problems: [] }),
  }))
  const q = c.post(p, { title: "Replan keeping finished work", goal: "keep.txt and alt.txt exist on main" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.replanned && done.replanned.includes("approach A broke"), "quest.replanned must record what was tried.")
  need(replanSawKeep, "Leader replanning must start from the quest branch containing keep.txt.")
  need(replanSawFailed, "Leader replanning prompt must include finished summary and both failure reasons.")
  need(keepRuns === 1, `Finished task 1 must not be re-run (ran ${keepRuns} times).`)
  const tasks = c.tasks(q.id)
  need(tasks.length === 2 && tasks[0]!.n === 1 && tasks[0]!.state === "done" && tasks[1]!.n === 3 && tasks[1]!.after.includes(1),
    `Expected tasks [1 (done), 3 (after [1])], got ${JSON.stringify(tasks.map(t => ({ n: t.n, state: t.state, after: t.after })))}.`)
  need(c.mainFile(p, "keep.txt") === "kept\n" && c.mainFile(p, "alt.txt") === "alternative\n", "Both kept and replanned files must be on main.")
})
