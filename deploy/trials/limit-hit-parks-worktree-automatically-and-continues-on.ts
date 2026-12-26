/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { models, assertPartsAddUp, scenario, passCheck } from "../trial-kit.ts"

await scenario("limit hit parks worktree automatically and continues on fallback model", async c => {
  const fallbackModel = "claudeAgent/claude-sonnet-5-5:medium"
  const p = c.project({ push: "alone", fallback: "auto", allowed: { party: [fallbackModel], judge: [fallbackModel] } })
  let sawParked = false, secondModel = ""
  c.agent(byRole({
    leader: json({
      summary: "Write lim.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write lim", brief: "Create lim.txt", role: "builder", done_means: "lim.txt has both lines", files: ["lim.txt"], after: [] }],
      tests: ["lim.txt has both lines"],
      ask: false,
    }),
    builder: [
      t => {
        t.write("lim.txt", "before-limit\n")
        return { text: "", error: "Claude usage limit reached (429)", status: "failed" }
      },
      t => {
        secondModel = t.model
        sawParked = existsSync(join(t.worktree, "lim.txt")) && readFileSync(join(t.worktree, "lim.txt"), "utf8") === "before-limit\n"
        t.write("lim.txt", `${readFileSync(join(t.worktree, "lim.txt"), "utf8")}after-limit\n`)
        t.ship("Finish lim.txt")
        return json({ done: true, summary: "Finished lim.txt", checks: [{ what: "cat lim.txt", passed: true, saw: "ok" }] })
      },
    ],
    check: passCheck,
    judge: json({ passed: true, evidence: ["lim.txt has both lines"], problems: [] }),
  }))
  try {
    const q = c.post(p, { title: "Park on limit", goal: "lim.txt has both lines" })
    const doneLim = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(sawParked, "Limit hit must park the worktree before switching to the fallback model.")
    need(secondModel === fallbackModel, `Expected fallback model ${fallbackModel}, got ${secondModel}.`)
    need(c.mainFile(p, "lim.txt") === "before-limit\nafter-limit\n", "lim.txt must contain both parts.")
    need(doneLim.events?.some(e => e.what === "lost" && e.who === "task" && e.n === 1 && e.cause === "limit"), "Limit hit must emit lost event with cause='limit'.")
    const limBeguns = (doneLim.events ?? []).filter(e => e.what === "begun" && e.n === 1)
    need(limBeguns.length === 2 && limBeguns[1]!.model === fallbackModel, `Expected 2 begun events with fallback model, got ${JSON.stringify(limBeguns)}.`)
    const pastLim = assertPartsAddUp(doneLim, c.tasks(q.id))
    need(pastLim.again.some(a => a.cause === "limit"), "past().again must contain cause='limit'.")
  } finally {
    models.clearLimits()
  }
})
