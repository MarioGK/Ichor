/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("campaign: big plan is sent back once for a cut and unchanged second plan is accepted", async c => {
  // Part 1: 5-task plan is sent back once in the same Leader thread (tries stays 0), then Leader cuts into 2 parts.
  {
    const p = c.project({ push: "alone" })
    let firstThread = "", secondThread = "", askCutMsg = "", triesOnAskCut = -1
    const fiveTasks = [
      { n: 1, title: "T1", brief: "Write f1", role: "builder", done_means: "ok", files: ["f1.txt"], after: [] },
      { n: 2, title: "T2", brief: "Write f2", role: "builder", done_means: "ok", files: ["f2.txt"], after: [] },
      { n: 3, title: "T3", brief: "Write f3", role: "builder", done_means: "ok", files: ["f3.txt"], after: [] },
      { n: 4, title: "T4", brief: "Write f4", role: "builder", done_means: "ok", files: ["f4.txt"], after: [] },
      { n: 5, title: "T5", brief: "Write f5", role: "builder", done_means: "ok", files: ["f5.txt"], after: [] },
    ]
    c.agent(byRole({
      leader: t => {
        if (t.message.includes("Quest: Five-task cut wish")) {
          firstThread = t.thread
          return json({ summary: "Five tasks.", hard: 2, tasks: fiveTasks, tests: ["ok"], ask: false })
        }
        if (t.thread === firstThread && t.turn === 2) {
          secondThread = t.thread
          askCutMsg = t.message
          const q = c.store.all("quest").find(x => x.project === p.id)!
          triesOnAskCut = q.tries ?? 0
          return json({
            campaign: "Two halves",
            split: [
              { n: 1, title: "Half One", goal: "Write h1.txt.", after: [] },
              { n: 2, title: "Half Two", goal: "Write h2.txt.", after: [] },
            ],
            tavern: [],
            helped: [],
          })
        }
        const isOne = t.message.includes("Quest: Half One")
        return json({
          summary: isOne ? "Half one." : "Half two.",
          hard: 1,
          tasks: [{ n: 1, title: isOne ? "Do H1" : "Do H2", brief: "Write file", role: "builder", done_means: "ok", files: [isOne ? "h1.txt" : "h2.txt"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: t => {
        const f = t.title.includes("H1") ? "h1.txt" : "h2.txt"
        t.write(f, `${f}\n`)
        t.ship(f)
        return json({ done: true, summary: `Wrote ${f}` })
      },
      check: passCheck,
      judge: json({ passed: true, built: "Built half.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
    }))

    const q = c.post(p, { title: "Five-task cut wish", goal: "Build h1.txt and h2.txt" })
    await c.waitUntil("both halves exist", () => c.store.all("quest").filter(x => x.project === p.id).length === 2, 30_000)
    const [q1, q2] = c.store.all("quest").filter(x => x.project === p.id).sort((a, b) => a.n - b.n) as [Quest, Quest]
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(firstThread && secondThread === firstThread, `askCut must go to the same Leader thread (${firstThread}), got ${secondThread}`)
    need(askCutMsg.includes("5 tasks") && /cannot be cut/i.test(askCutMsg), `askCut prompt must explain size and allow same plan:\n${askCutMsg}`)
    need(triesOnAskCut === 0, `askCut must not count in tries, saw ${triesOnAskCut}`)
    need(c.mainFile(p, "h1.txt") === "h1.txt\n" && c.mainFile(p, "h2.txt") === "h2.txt\n", "Both halves must land on main.")
  }

  // Part 2: a 5-task plan sent back once and returned unchanged on turn 2 is accepted as-is (never stuck because of size).
  {
    const p = c.project({ push: "alone" })
    let leaderTurns = 0
    const threads = new Set<string>()
    const sameBigPlan = json({
      summary: "Mechanical 5-task change.",
      hard: 2,
      tasks: [
        { n: 1, title: "M1", brief: "Write m1", role: "builder", done_means: "ok", files: ["m1.txt"], after: [] },
        { n: 2, title: "M2", brief: "Write m2", role: "builder", done_means: "ok", files: ["m2.txt"], after: [] },
        { n: 3, title: "M3", brief: "Write m3", role: "builder", done_means: "ok", files: ["m3.txt"], after: [] },
        { n: 4, title: "M4", brief: "Write m4", role: "builder", done_means: "ok", files: ["m4.txt"], after: [] },
        { n: 5, title: "M5", brief: "Write m5", role: "builder", done_means: "ok", files: ["m5.txt"], after: [] },
      ],
      tests: ["ok"],
      ask: false,
    })
    c.agent(byRole({
      leader: t => {
        leaderTurns++
        threads.add(t.thread)
        return sameBigPlan
      },
      builder: t => {
        const m = /M(\d)/.exec(t.title)?.[1] ?? "1"
        t.write(`m${m}.txt`, `${m}\n`)
        t.ship(`m${m}`)
        return json({ done: true, summary: `Wrote m${m}` })
      },
      check: passCheck,
      judge: json({ passed: true, built: "All 4 files.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
    }))

    const q = c.post(p, { title: "Unchanged big plan", goal: "Write m1..m5" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(leaderTurns === 2 && threads.size === 1, `Expected exactly 2 Leader turns in 1 thread, saw turns=${leaderTurns} threads=${threads.size}`)
    need(c.tasks(q.id).length === 5, `Expected all 5 tasks accepted, saw ${c.tasks(q.id).length}`)
    need(done.state === "delivered" && c.mainFile(p, "m5.txt") === "5\n", "Unchanged big plan must deliver all 5 tasks.")
  }
})
