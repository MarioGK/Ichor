/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("small quest in a forbidden place leaves the lane before it is joined", async c => {
  const p = c.project({ push: "alone" }, { "src/web/label.css": "a{}\n", "src/auth/rules.ts": "locked\n" })
  let builds = 0, plan = ""
  c.agent(byRole({
    leader: t => {
      plan = t.message
      return json({ summary: "Restyle the label only.", hard: 1, ask: false, tests: ["label is red"],
        tasks: [{ n: 1, title: "Restyle label", brief: "Edit src/web/label.css", role: "builder", done_means: "red", files: ["src/web/label.css"], after: [] }] })
    },
    builder: t => {
      builds++
      if (builds === 1) t.write("src/auth/rules.ts", "open\n")
      t.write("src/web/label.css", "a{color:red}\n")
      t.ship("Restyle label")
      return json({ done: true, small: true, result: "Red.", summary: "Red label.", shots: [], proof: [{ run: "grep -q red src/web/label.css", before: true, files: [] }] })
    },
    check: passCheck,
    judge: json({ passed: true, built: "The label is red.", evidence: ["src/web/label.css is red"], problems: [] }),
  }))
  const q = c.post(p, { title: "Red label", goal: "Make the label red", small: true })
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  const events = done.events ?? [], left = events.findIndex(e => e.what === "large")
  need(left > 0 && done.large?.why.includes("src/auth/rules.ts"), `It must leave and name the file: ${JSON.stringify(done.large)}`)
  need(!events.slice(0, left).some(e => e.what === "step" && (e.step === "join" || e.step === "test")), `Nothing is joined or tested before it leaves: ${JSON.stringify(events.slice(0, left))}`)
  need(!done.small && !!done.hero && plan.includes("src/auth/rules.ts"), "The Leader takes over and knows why.")
  need(c.mainFile(p, "src/auth/rules.ts") === "locked\n", "The forbidden edit never reaches main.")
})
