/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("a part that only measures holds up nothing: it is left out when the others are there", async c => {
  const p = c.project({ push: "alone" })
  let measuring: Turn | undefined, judgePrompt = ""
  c.agent(byRole({
    leader: json({ summary: "Two.", hard: 1, tasks: [
      { n: 1, title: "Write it", brief: "Write a.txt", role: "builder", done_means: "ok", proof: [{ run: "test -f a.txt", before: true }], files: ["a.txt"], after: [] },
      { n: 2, title: "Measure before and after", brief: "Measure", role: "builder", done_means: "numbers", proof: [{ run: "test -f numbers.md", before: true }], files: ["numbers.md"], after: [] },
    ], tests: ["ok"], ask: false }),
    builder: async t => {
      if (t.message.startsWith("Stop now")) return "Stopped."
      if (t.title.includes("Measure")) { measuring = t; return { status: "running", text: "" } }
      while (!measuring) await Bun.sleep(20)
      t.write("a.txt", "ok\n"); t.ship("Write a.txt")
      return json({ done: true, summary: "Wrote it" })
    },
    judge: t => { judgePrompt = t.message; return json({ passed: true, evidence: ["ok"], problems: [] }) },
  }))
  const q = c.post(p, { title: "With numbers", goal: "a.txt" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.rest?.what.join() === "Measure before and after" && c.tasks(q.id).length === 1, `It must say what was left out: ${JSON.stringify(done.rest)}`)
  need(judgePrompt.includes("left out on purpose"), "The Angel must know that it is no fault.")
})
