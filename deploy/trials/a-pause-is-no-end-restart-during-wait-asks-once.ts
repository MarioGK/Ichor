/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, setPause, scenario, passCheck } from "../trial-kit.ts"
import { runRestartChild } from "../trial-help.ts"

await scenario("a pause is no end: restart during wait asks once", async c => {
  setPause(120_000, 40)
  const p = c.project({ push: "alone" })
  let bThread = ""
  c.agent(byRole({
    leader: json({ summary: "Write d1.txt.", hard: 1, tasks: [{ n: 1, title: "Write d1", brief: "Write d1.txt", role: "builder", done_means: "d1.txt exists", files: ["d1.txt"], after: [] }], tests: ["d1.txt exists"], ask: false }),
    builder: t => {
      bThread = t.thread
      if (t.turn === 1) return "Waiting on sub-step..."
      t.write("d1.txt", "ok-d1\n")
      t.ship("Write d1.txt")
      return json({ done: true, summary: "Wrote d1.txt" })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["d1.txt exists"], problems: [] }),
  }))
  const q = c.post(p, { title: "Restart during wait", goal: "d1.txt exists" })
  await c.waitUntil("d1 builder turn 1", () => !!bThread && c.tasks(q.id)[0]?.state === "running")
  for (let i = 0; i < 3; i++) { quests.tick(); await Bun.sleep(45) }
  const tBefore = c.tasks(q.id)[0]!
  need(!(tBefore.run as { asked?: unknown } | undefined)?.asked, "d1 must restart before asked mark is stored.")
  await runRestartChild(q.id, "restart-d1")
  c.store.show("quest", { ...c.store.get("quest", q.id)!, state: "delivered", ended: Date.now(), why: undefined, closed: true, cleaned: true })
  const turns = c.turns.filter(t => t.thread === bThread)
  need(turns.length === 2, `d1: expected exactly 1 question (2 turns), saw ${turns.length}.`)
  need(c.mainFile(p, "d1.txt") === "ok-d1\n", "d1.txt must reach main.")
})
