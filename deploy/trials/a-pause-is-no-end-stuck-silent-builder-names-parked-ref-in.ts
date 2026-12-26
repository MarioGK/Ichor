/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { setPause, t3, scenario, passCheck } from "../trial-kit.ts"

await scenario("a pause is no end: stuck silent builder names parked ref in replan", async c => {
  setPause(120, 40)
  const p = c.project({ push: "alone" })
  let firstRunThread = "", replanMsg = ""
  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Plan ONLY what is left")) {
        replanMsg = t.message
        return json({
          summary: "Finish stuck.txt on replan.",
          hard: 1,
          tasks: [{ n: 2, title: "Finish stuck.txt", brief: "Write stuck.txt", role: "builder", done_means: "stuck.txt exists", files: ["stuck.txt"], after: [] }],
          tests: ["stuck.txt exists"],
          ask: false,
        })
      }
      return json({
        summary: "Write stuck.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write stuck.txt", brief: "Write stuck.txt", role: "builder", done_means: "stuck.txt exists", files: ["stuck.txt"], after: [] }],
        tests: ["stuck.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("[T1]")) {
        firstRunThread = t.thread
        if (t.turn === 1) t.write("stuck.txt", "partial\n")
        return "Still working, never answering..."
      }
      t.write("stuck.txt", "done\n")
      t.ship("Write stuck.txt")
      return json({ done: true, summary: "Wrote stuck.txt" })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["stuck.txt exists"], problems: [] }),
  }))

  const q = c.post(p, { title: "Replan sees parked ref", goal: "stuck.txt exists" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  const expectedRef = t3.parkedRef({ thread: firstRunThread })
  need(!!done.replanned && done.replanned.includes(expectedRef), `describeTried/replanned must name parked ref ${expectedRef}, got: ${done.replanned}`)
  need(replanMsg.includes(expectedRef), `Replan prompt must name parked ref ${expectedRef}.`)
})
