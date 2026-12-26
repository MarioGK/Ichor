/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("plan over a limit returns to the same Leader and stops stuck after tries", async c => {
  // Part A: brief over 50,000 chars goes back to the same Leader in the same thread; no task exists before the shorter plan; then quest delivers.
  const p1 = c.project({ push: "alone" })
  let q1Id = "", leaderThread1 = "", leaderThread2 = "", leaderPrompt2 = "", tasksBeforeShorter = -1
  const overBrief = "z".repeat(51_200)
  c.agent(byRole({
    leader: t => {
      if (t.turn === 1) {
        leaderThread1 = t.thread
        return json({
          summary: "Too long plan.",
          hard: 1,
          tasks: [{ n: 1, title: "Huge task", brief: overBrief, role: "builder", done_means: "short.txt exists", files: ["short.txt"], after: [] }],
          tests: ["short.txt exists"],
          ask: false,
        })
      }
      leaderThread2 = t.thread
      leaderPrompt2 = t.message
      tasksBeforeShorter = c.tasks(q1Id).length
      return json({
        summary: "Shorter plan.",
        hard: 1,
        tasks: [{ n: 1, title: "Short task", brief: "Write ok to short.txt", role: "builder", done_means: "short.txt exists", files: ["short.txt"], after: [] }],
        tests: ["short.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      t.write("short.txt", "ok\n")
      t.ship("Write short.txt")
      return json({ done: true, summary: "Wrote short.txt", checks: [{ what: "cat short.txt", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["short.txt exists"], problems: [] }),
  }))

  const q1 = c.post(p1, { title: "Over-limit plan recovers", goal: "short.txt exists" })
  q1Id = q1.id
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(leaderThread1 && leaderThread2 === leaderThread1,
    `Shorter-plan request must go to the same Leader thread (${leaderThread1}), got ${leaderThread2}.`)
  need(leaderPrompt2.includes("task 1, brief: 51,200 characters, at most 50,000"),
    `Second Leader turn must name the over-limit brief:\n${leaderPrompt2}`)
  need(tasksBeforeShorter === 0, `No task may exist before the shorter plan arrives, saw ${tasksBeforeShorter}.`)
  need(done1.state === "delivered" && c.mainFile(p1, "short.txt") === "ok\n", "Recovered quest must deliver short.txt.")

  // Part B: a Leader that is always too long ends stuck after TRIES (3) with the reason naming the limit, and no tasks saved.
  const p2 = c.project({ push: "alone" })
  const seenThreads = new Set<string>()
  let leaderTurns = 0
  c.agent(byRole({
    leader: t => {
      leaderTurns++
      seenThreads.add(t.thread)
      return json({
        summary: `Still too long (turn ${t.turn}).`,
        hard: 1,
        tasks: [{ n: 1, title: "Always huge", brief: `${"q".repeat(51_190)} turn ${t.turn}`.padEnd(51_200, "q"), role: "builder", done_means: "never.txt", files: ["never.txt"], after: [] }],
        tests: ["never.txt exists"],
        ask: false,
      })
    },
  }))

  const q2 = c.post(p2, { title: "Always over-limit plan", goal: "never.txt exists" })
  const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck", 45_000)
  need(leaderTurns === 3, `Expected 3 Leader tries before stuck, saw ${leaderTurns}.`)
  need(seenThreads.size === 1, `Expected all 3 tries in the same Leader thread, saw ${seenThreads.size} threads.`)
  need(stuck2.why?.includes("task 1, brief: 51,200 characters, at most 50,000"),
    `Stuck reason must name the over-limit line, got: ${stuck2.why}`)
  need(c.tasks(q2.id).length === 0, `No task may ever be saved from an over-limit plan, saw ${c.tasks(q2.id).length}.`)
})
