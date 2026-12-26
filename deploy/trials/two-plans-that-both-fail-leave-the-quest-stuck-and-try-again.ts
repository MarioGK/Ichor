/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { statusMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("two plans that both fail leave the quest stuck and Try again clears it", async c => {
  const p = c.project({ push: "alone" })
  let allowPass = false
  c.agent(byRole({
    leader: [
      json({
        summary: "First plan.",
        hard: 1,
        tasks: [{ n: 1, title: "Plan one task", brief: "Do plan one", role: "builder", done_means: "ok.txt exists", files: ["ok.txt"], after: [] }],
        tests: ["ok.txt exists"],
        ask: false,
      }),
      json({
        summary: "Second plan.",
        hard: 1,
        tasks: [{ n: 2, title: "Plan two task", brief: "Do plan two", role: "builder", done_means: "ok.txt exists", files: ["ok.txt"], after: [] }],
        tests: ["ok.txt exists"],
        ask: false,
      }),
    ],
    builder: t => {
      if (!allowPass) {
        const tag = t.title.includes("one") ? "way-one" : "way-two"
        return json({ done: false, summary: `${tag} failed`, checks: [] })
      }
      t.write("ok.txt", "recovered\n")
      t.ship("Recover after Try again")
      return json({ done: true, summary: "Wrote ok.txt", checks: [{ what: "cat ok.txt", passed: true, saw: "recovered" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["ok.txt says recovered"], problems: [] }),
  }))
  const q = c.post(p, { title: "Two failing plans", goal: "ok.txt exists" })
  const stuck = await c.waitFor(q.id, x => x.state === "stuck")
  need(stuck.why?.includes("way-one failed") && stuck.why?.includes("way-two failed"), `Stuck reason must mention both plans, got: ${stuck.why}`)
  need(stuck.events?.some(e => e.what === "stuck" && e.cause === "plans"), `Expected stuck event with cause="plans", got ${JSON.stringify(stuck.events?.filter(e => e.what === "stuck"))}`)
  const stuckMsg = c.store.all("message").find(m => m.id.startsWith(`stuck-${q.id}-`))
  need(stuckMsg?.text === `Quest ${q.n}: ${q.title} — ${statusMod.line(statusMod.say(stuck, c.tasks(q.id)))}`, `Expected stuck chat message to use status.ts, got: ${stuckMsg?.text}`)
  need(c.turns.filter(t => t.title.includes("[LEADER]")).length === 2, "Must replan only once before getting stuck.")

  allowPass = true
  c.act(stuck, "again")
  const afterAgain = c.store.get("quest", q.id)!
  need(afterAgain.replanned === undefined, "Try again must clear quest.replanned.")
  const [resetTask] = c.tasks(q.id)
  need(resetTask && resetTask.tries === 0 && !resetTask.tried?.length, "Try again must clear task tries and tried.")
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.mainFile(p, "ok.txt") === "recovered\n", "Quest must deliver after Try again.")
})
