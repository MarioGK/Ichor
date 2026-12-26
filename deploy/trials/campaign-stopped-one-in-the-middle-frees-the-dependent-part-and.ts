/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("campaign: stopped one in the middle frees the dependent part and tells its Leader", async c => {
  const p = c.project({ push: "alone" })
  let releaseA!: () => void
  const gateA = new Promise<void>(r => { releaseA = r })
  let releaseB!: () => void
  const gateB = new Promise<void>(r => { releaseB = r })
  let aStarted = false, bStarted = false, cLeaderStarted = false, cLeaderPrompt = ""

  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Quest: Middle stop wish")) {
        return json({
          campaign: "Middle Stop",
          split: [
            { n: 1, title: "Mid Part A", goal: "Write mid-a.txt.", after: [] },
            { n: 2, title: "Mid Part B", goal: "Write mid-b.txt.", after: [] },
            { n: 3, title: "Mid Part C", goal: "Write mid-c.txt.", after: [2] },
          ],
          tavern: [],
          helped: [],
        })
      }
      if (t.message.includes("Quest: Mid Part A")) {
        return json({
          summary: "Mid A.", hard: 1,
          tasks: [{ n: 1, title: "Build Mid A", brief: "Write mid-a.txt", role: "builder", done_means: "ok", files: ["mid-a.txt"], after: [] }],
          tests: ["ok"], ask: false,
        })
      }
      if (t.message.includes("Quest: Mid Part B")) {
        return json({
          summary: "Mid B.", hard: 1,
          tasks: [{ n: 1, title: "Build Mid B", brief: "Write mid-b.txt", role: "builder", done_means: "ok", files: ["mid-b.txt"], after: [] }],
          tests: ["ok"], ask: false,
        })
      }
      cLeaderStarted = true
      cLeaderPrompt = t.message
      return json({
        summary: "Mid C.", hard: 1,
        tasks: [{ n: 1, title: "Build Mid C", brief: "Write mid-c.txt", role: "builder", done_means: "ok", files: ["mid-c.txt"], after: [] }],
        tests: ["ok"], ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("Mid A")) {
        aStarted = true
        await gateA
        t.write("mid-a.txt", "A\n")
        t.ship("mid-a")
        return json({ done: true, summary: "Mid A done" })
      }
      if (t.title.includes("Mid B")) {
        bStarted = true
        await gateB
        t.write("mid-b.txt", "B\n")
        t.ship("mid-b")
        return json({ done: true, summary: "Mid B done" })
      }
      t.write("mid-c.txt", "C\n")
      t.ship("mid-c")
      return json({ done: true, summary: "Mid C done" })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
  }))

  c.post(p, { title: "Middle stop wish", goal: "Build A, B, and C where C comes after B" })
  await c.waitUntil("A and B start building", () => aStarted && bStarted && c.store.all("quest").filter(x => x.project === p.id).length === 3, 30_000)
  const [qA, qB, qC] = c.store.all("quest").filter(x => x.project === p.id).sort((a, b) => a.n - b.n) as [Quest, Quest, Quest]
  const cWaiting = await c.waitFor(qC.id, x => x.state === "planning" && !!x.behind?.includes(qB.n))
  need(!cWaiting.leader && !cLeaderStarted, "C must wait before planning while B is running.")

  // Owner stops B in the middle; release B's mock gate so its halted handler exits cleanly.
  c.act(qB, "stop")
  releaseB()
  await c.waitFor(qB.id, x => x.state === "stopped", 15_000)

  // C must now start planning and be told B is stopped and its work is not there.
  await c.waitUntil("C Leader starts after B is stopped", () => cLeaderStarted, 30_000)
  need(cLeaderPrompt.includes(`Quest ${qB.n}: Mid Part B`) && /stopped/i.test(cLeaderPrompt) && /its work is not there/i.test(cLeaderPrompt),
    `C's Leader must be told B is stopped and its work is not there:\n${cLeaderPrompt}`)

  releaseA()
  await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitFor(qC.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(c.store.get("quest", qB.id)?.state === "stopped", "B must stay stopped.")
  need(c.mainFile(p, "mid-a.txt") === "A\n" && c.mainFile(p, "mid-c.txt") === "C\n", "A and C must both deliver.")
})
