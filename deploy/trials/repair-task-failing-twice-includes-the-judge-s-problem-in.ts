/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("repair task failing twice includes the judge's problem in replan prompt", async c => {
  const p = c.project({ push: "alone" })
  let replanSawJudgeProblem = false, replanSawDoneMeans = false, replanSawReasons = false
  c.agent(byRole({
    leader: [
      json({
        summary: "Create app.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write app", brief: "Create app.txt", role: "builder", done_means: "app.txt exists", files: ["app.txt"], after: [] }],
        tests: ["app.txt exists with header"],
        ask: false,
      }),
      t => {
        replanSawJudgeProblem = t.message.includes("Missing header line in app.txt")
        replanSawDoneMeans = t.message.includes("Each of these is fixed and the checks pass.")
        replanSawReasons = t.message.includes("repair try 1 failed") && t.message.includes("repair try 2 failed")
        return json({
          summary: "Add the missing header line to app.txt.",
          hard: 1,
          tasks: [{ n: 3, title: "Add header", brief: "Prepend HEADER line to app.txt", role: "builder", done_means: "app.txt starts with HEADER", files: ["app.txt"], after: [1] }],
          tests: ["app.txt starts with HEADER"],
          ask: false,
        })
      },
    ],
    builder: t => {
      if (t.title.includes("Write app")) {
        t.write("app.txt", "body\n")
        t.ship("Create app.txt")
        return json({ done: true, summary: "Created app.txt", checks: [{ what: "cat app.txt", passed: true, saw: "body" }] })
      }
      t.write("app.txt", `HEADER\n${readFileSync(join(t.worktree, "app.txt"), "utf8")}`)
      t.ship("Add header to app.txt")
      return json({ done: true, summary: "Added HEADER to app.txt", checks: [{ what: "head -n 1 app.txt", passed: true, saw: "HEADER" }] })
    },
    repair: [
      json({ done: false, summary: "repair try 1 failed", checks: [] }),
      json({ done: false, summary: "repair try 2 failed", checks: [] }),
    ],
    check: passCheck,
    judge: [
      json({ passed: false, evidence: ["app.txt has no header line"], problems: ["Missing header line in app.txt"] }),
      json({ passed: true, evidence: ["app.txt starts with HEADER"], problems: [] }),
    ],
  }))
  const q = c.post(p, { title: "Replan failed repair", goal: "app.txt starts with HEADER" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.state === "delivered", "Quest must deliver after replanning the failed repair.")
  need(replanSawJudgeProblem, "Replan prompt must include the Judge's problem from the failed repair task's brief.")
  need(replanSawDoneMeans, "Replan prompt must include done_means of the failed repair task.")
  need(replanSawReasons, "Replan prompt must include both failure reasons of the repair task.")
  need(c.mainFile(p, "app.txt") === "HEADER\nbody\n", "Repaired app.txt with HEADER must be on main.")
})
