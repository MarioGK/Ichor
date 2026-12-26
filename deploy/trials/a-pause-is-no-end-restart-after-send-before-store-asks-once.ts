/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Task } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { prompts, setPause, t3, scenario, passCheck } from "../trial-kit.ts"
import { runRestartChild } from "../trial-help.ts"

await scenario("a pause is no end: restart after send before store asks once", async c => {
  setPause(120_000, 40)
  const askPrompt = (prompts as { askAnswer?: () => string }).askAnswer?.() ?? "Your turn ended without the asked answer."
  const p = c.project({ push: "alone" })
  let firstThread = ""
  c.agent(byRole({
    leader: json({ summary: "Write d3.txt.", hard: 1, tasks: [{ n: 1, title: "Write d3", brief: "Write d3.txt", role: "builder", done_means: "d3.txt exists", files: ["d3.txt"], after: [] }], tests: ["d3.txt exists"], ask: false }),
    builder: t => {
      if (!firstThread) firstThread = t.thread
      if (t.thread === firstThread) return t.turn === 1 ? "Paused before crash..." : "Still no JSON after question."
      t.write("d3.txt", "ok-d3\n")
      t.ship("Write d3.txt")
      return json({ done: true, summary: "Wrote d3.txt on try 2" })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["d3.txt exists"], problems: [] }),
  }))
  const q = c.post(p, { title: "Restart after send before store", goal: "d3.txt exists" })
  await c.waitUntil("d3 builder turn 1", () => !!firstThread && c.tasks(q.id)[0]?.state === "running")
  // Let any tick-queued taskStep microtask read the task before we write the pre-crash mark.
  await Bun.sleep(20)
  const tBefore = c.tasks(q.id)[0]!
  // Persist "sending" with count 1, then send directly to T3 (advancing runCount to 2) without storing "sent".
  c.store.save("task", { ...tBefore, run: { ...tBefore.run!, asked: { state: "sending", count: 1 } } } as Task)
  await t3.send(tBefore.run!, askPrompt)
  await runRestartChild(q.id, "restart-d3")
  c.store.show("quest", { ...c.store.get("quest", q.id)!, state: "delivered", ended: Date.now(), why: undefined, closed: true, cleaned: true })
  const firstTurns = c.turns.filter(t => t.thread === firstThread)
  need(firstTurns.length === 2, `d3: child must not send a 2nd question after restart (expected 2 turns on thread 1, saw ${firstTurns.length}): ${JSON.stringify(firstTurns.map(t => ({ turn: t.turn, msg: t.message.slice(0, 80) })))}`)
  need(c.mainFile(p, "d3.txt") === "ok-d3\n", "d3.txt must reach main.")
})
