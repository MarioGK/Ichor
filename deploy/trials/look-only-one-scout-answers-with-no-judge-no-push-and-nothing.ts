/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import type { Kept } from "../../src/quests.ts"
import { need } from "../trial-root.ts"
import { byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"
import { lookPlan, scoutTask, scoutSays, noCodeWork } from "../trial-help.ts"

await scenario("look only: one scout answers, with no Judge, no push and nothing moved", async c => {
  const p = c.project({ push: "ask", live: "https://live.example.test" })
  const other = c.store.save("quest", { id: "other-open", n: 90, project: p.id, title: "Other", goal: "Waits.", state: "asking", round: 1, at: Date.now(), files: ["README.md"] })
  const before = c.mainCommit(p)
  let prompt = "", history = ""
  c.agent(byRole({
    leader: lookPlan(scoutTask(1, "the readme")),
    scout: t => {
      prompt = t.message
      history = [...t.message.matchAll(/^- (\/\S+)$/gm)].map(m => readFileSync(m[1]!, "utf8")).join("\n")
      return scoutSays("The readme is short.", "## Readme\nIt has one line (README.md:1).", [{ title: "Grow the readme", goal: "Say what this is." }])
    },
  }))
  const q = c.post(p, { title: "Review the readme", goal: "Is the readme good?" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  noCodeWork(c)
  need(c.mainCommit(p) === before && !done.commit && !done.pushed, "Nothing may reach main.")
  need(!(c.store.get("quest", other.id) as Kept).moved, "Another quest must not hear that main moved.")
  need(!done.files?.length, `A scout's files hold up nobody: ${done.files}`)
  need(done.report?.short === "The readme is short." && done.built === done.report.short && done.report.text.startsWith("## Readme") && !done.report.parts, `Report: ${JSON.stringify(done.report)}`)
  const said = c.store.all("message").find(m => m.quest === q.id && m.id.startsWith("done-"))
  need(said?.text === `Quest ${done.n} is delivered: The readme is short.\nThe full report is in the quest.`, `Chat line: ${said?.text}`)
  need(prompt.includes("history.txt") && prompt.includes("quests.json") && history.includes('"title": "Other"'), `The scout must get the history files:\n${prompt}`)
  c.act(done, "make", "0")
  c.act(c.store.get("quest", q.id)!, "make", "0")
  const made = c.store.all("quest").filter(x => x.title === "Grow the readme")
  need(made.length === 1 && c.store.get("quest", q.id)!.report!.suggests[0]!.quest === made[0]!.n, `A suggestion makes exactly one quest, made ${made.length}.`)
})
