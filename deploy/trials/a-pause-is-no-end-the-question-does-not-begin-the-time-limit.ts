/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { Task } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { setPause, clockMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("a pause is no end: the question does not begin the time limit anew", async c => {
  setPause(120_000, 40)
  const p = c.project({ push: "alone" })
  let firstThread = "", secondThread = "", found = false
  c.agent(byRole({
    leader: json({
      summary: "Write done.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Slow after question", brief: "Write done.txt", role: "builder", done_means: "done.txt exists", files: ["done.txt"], after: [] }],
      tests: ["done.txt exists"],
      ask: false,
    }),
    builder: t => {
      if (t.message.startsWith("Stop now")) return "Stopped."
      if (!firstThread) {
        firstThread = t.thread
        t.write("half.txt", "half\n")
        return "Halfway."
      }
      if (t.thread === firstThread) return { status: "running", text: "" }
      secondThread = t.thread
      found = existsSync(join(t.worktree, "half.txt"))
      t.write("done.txt", "ok\n")
      t.ship("Finish done.txt")
      return json({ done: true, summary: "Finished done.txt" })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["done.txt exists"], problems: [] }),
  }))

  const q = c.post(p, { title: "Question keeps time limit", goal: "done.txt exists" })
  await c.waitUntil("first builder running with run stored", () => {
    const t1 = c.tasks(q.id)[0]
    return !!firstThread && t1?.state === "running" && t1.run?.thread === firstThread
  })
  const t1 = c.tasks(q.id)[0]!
  c.store.save("task", { ...t1, run: { ...t1.run!, started: Date.now() - 20 * 60_000 } } as Task)
  setPause(150, 40)
  await c.waitUntil("question sent", () => c.tasks(q.id)[0]?.run?.asked?.state === "sent")
  clockMod.HOUR.write = 10 * 60_000
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(!!secondThread && secondThread !== firstThread && found, `Expected a second builder thread finding half.txt (first=${firstThread}, second=${secondThread}, found=${found}).`)
  need(done.events!.some(e => e.what === "lost" && /took longer/.test(e.why ?? "")), `Expected a 'lost' event saying 'took longer', got: ${JSON.stringify(done.events)}`)
  need(c.mainFile(p, "done.txt") === "ok\n", "done.txt must reach main.")
})
