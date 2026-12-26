/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"
import { lookPlan, scoutTask, scoutSays, noCodeWork } from "../trial-help.ts"

await scenario("look only: a failed scout gets a new plan that keeps finished reports, then it is stuck", async c => {
  const p = c.project()
  let leaders = 0
  c.agent(byRole({
    leader: () => ++leaders === 1 ? lookPlan(scoutTask(1, "good"), scoutTask(2, "bad")) : lookPlan(scoutTask(3, "bad again")),
    scout: t => t.title.includes("good") ? scoutSays("Fine.", "GOOD-REPORT") : json({ done: false, result: "", summary: "I could not look." }),
  }))
  const q = c.post(p, { title: "Fails", goal: "Look." })
  const stuck = await c.waitFor(q.id, x => x.state === "stuck", 60_000)
  noCodeWork(c)
  need(leaders === 2 && !stuck.report && c.tasks(q.id).some(t => t.summary === "GOOD-REPORT" && t.state === "done"), `Kept report: ${JSON.stringify(c.tasks(q.id).map(t => [t.n, t.state]))}`)
})
