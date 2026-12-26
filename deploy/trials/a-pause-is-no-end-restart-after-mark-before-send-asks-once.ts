/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Task } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { setPause, scenario, passCheck } from "../trial-kit.ts"
import { runRestartChild } from "../trial-help.ts"

await scenario("a pause is no end: restart after mark before send asks once", async c => {
  setPause(120_000, 40)
  const p = c.project({ push: "alone" })
  let bThread = ""
  c.agent(byRole({
    leader: json({ summary: "Write d2.txt.", hard: 1, tasks: [{ n: 1, title: "Write d2", brief: "Write d2.txt", role: "builder", done_means: "d2.txt exists", files: ["d2.txt"], after: [] }], tests: ["d2.txt exists"], ask: false }),
    builder: t => {
      bThread = t.thread
      if (t.turn === 1) return "Paused before mark..."
      t.write("d2.txt", "ok-d2\n")
      t.ship("Write d2.txt")
      return json({ done: true, summary: "Wrote d2.txt" })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["d2.txt exists"], problems: [] }),
  }))
  const q = c.post(p, { title: "Restart after mark before send", goal: "d2.txt exists" })
  await c.waitUntil("d2 builder turn 1", () => !!bThread && c.tasks(q.id)[0]?.state === "running")
  // Let any tick-queued taskStep microtask read the task before we write the pre-crash mark.
  await Bun.sleep(20)
  const tBefore = c.tasks(q.id)[0]!
  c.store.save("task", { ...tBefore, run: { ...tBefore.run!, asked: { state: "sending", count: 1 } } } as Task)
  await runRestartChild(q.id, "restart-d2")
  c.store.show("quest", { ...c.store.get("quest", q.id)!, state: "delivered", ended: Date.now(), why: undefined, closed: true, cleaned: true })
  const turns = c.turns.filter(t => t.thread === bThread)
  need(turns.length === 2, `d2: expected exactly 1 question (2 turns), saw ${turns.length}.`)
  need(c.mainFile(p, "d2.txt") === "ok-d2\n", "d2.txt must reach main.")
})
