/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"
import { lookPlan, scoutTask, scoutSays, noCodeWork } from "../trial-help.ts"

await scenario("look only: three scouts with the selected model and one summary", async c => {
  const models = ["claudeAgent/claude-opus-5-6:high", "claudeAgent/claude-sonnet-5-6:high", "claudeAgent/claude-haiku-5-5:low"]
  const p = c.project({ allowed: { party: models } })
  const long = "word ".repeat(9_000)
  let joinPrompt = ""
  c.agent(byRole({
    leader: lookPlan(...models.map((m, i) => scoutTask(i + 1, `eye ${i + 1}`, m))),
    scout: t => {
      if (!t.title.includes("Join")) return scoutSays(`Eye ${t.title.slice(-1)} saw it.`, `REPORT-${t.title.slice(-1)} ${long}`)
      joinPrompt = t.message
      return scoutSays("Two agree, one does not.", "They differ on the readme.")
    },
  }))
  const q = c.post(p, { title: "Three reviews", goal: "Review it three times." })
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  noCodeWork(c)
  need(c.tasks(q.id).length === 4 && c.tasks(q.id)[3]!.after.join() === "1,2,3", "One summary scout after the three.")
  need(done.report?.short === "Two agree, one does not." && done.report.parts?.length === 3, `Report: ${done.report?.short}`)
  need(done.report.parts.every(x => x.model === p.models.party), `Parts name the model that ran: ${done.report.parts.map(x => x.model)}`)
  need([1, 2, 3].every(n => joinPrompt.includes(`REPORT-${n}`)) && joinPrompt.length < 80_000, `The summary reads all three within the limit: ${joinPrompt.length}`)
})
