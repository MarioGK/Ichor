/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("a quest that builds on another starts immediately with anyway", async c => {
  const shared = ["a.ts", "b.ts", "c.ts"]
  const p = c.project({ push: "alone" }, { "a.ts": "0\n", "b.ts": "0\n", "c.ts": "0\n" })
  let releaseQ1!: () => void
  const q1Gate = new Promise<void>(r => { releaseQ1 = r })
  let q1Started = false, q2Started = false

  c.agent(byRole({
    leader: t => {
      const first = t.title.includes("Q1 anyway")
      return json({
        summary: first ? "Q1 plan." : "Q2 plan.",
        hard: 2,
        tasks: [{ n: 1, title: first ? "Task Q1" : "Task Q2", brief: first ? "Edit a.ts" : "Edit b.ts", role: "builder", done_means: "file updated", files: shared, after: [] }],
        tests: ["file updated"],
        ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("Task Q1")) {
        q1Started = true
        await q1Gate
        t.write("a.ts", "1\n")
        t.ship("Q1 a.ts")
        return json({ done: true, summary: "Updated a.ts", checks: [{ what: "cat a.ts", passed: true, saw: "1" }] })
      }
      q2Started = true
      t.write("b.ts", "2\n")
      t.ship("Q2 b.ts")
      return json({ done: true, summary: "Updated b.ts", checks: [{ what: "cat b.ts", passed: true, saw: "2" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["looks good"], problems: [] }),
  }))

  const q1 = c.post(p, { title: "Q1 anyway", goal: "Q1 anyway updates a.ts" })
  await c.waitUntil("Q1 starts", () => q1Started && c.store.get("quest", q1.id)?.ready !== undefined)
  const q2 = c.post(p, { title: "Q2 anyway", goal: `Build on quest ${q1.n}: Q2 anyway updates b.ts` })
  const waiting = await c.waitFor(q2.id, x => !!x.behind?.includes(q1.n))
  need(!q2Started, "Q2 must wait before anyway.")

  c.act(waiting, "anyway")
  await c.waitUntil("Q2 starts while Q1 is still running", () => q2Started)
  need(c.store.get("quest", q1.id)?.state === "working", "Q1 must still be working when Q2 starts via anyway.")
  releaseQ1()
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.mainFile(p, "a.ts") === "1\n" && c.mainFile(p, "b.ts") === "2\n", "Both quests must deliver.")
})
