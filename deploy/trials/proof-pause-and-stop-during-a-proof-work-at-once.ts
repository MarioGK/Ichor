/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario } from "../trial-kit.ts"

await scenario("proof: pause and stop during a proof work at once", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" })
  let judgeCalls = 0
  c.agent(byRole({
    leader: json({
      summary: "Write pause.txt.",
      hard: 1,
      tasks: [{
        n: 1, title: "Slow proof", brief: "Write pause.txt", role: "builder",
        done_means: "pause.txt exists",
        proof: [{ run: "sleep 2 && test -f pause.txt", why: "pause/stop test" }],
        files: ["pause.txt"], after: [],
      }],
      tests: ["pause.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("pause.txt", "ok\n")
      t.ship("Write pause.txt")
      return json({ done: true, result: "Wrote pause.txt.", summary: "Wrote pause.txt." })
    },
    judge: () => {
      judgeCalls++
      return json({ passed: true, built: "Wrote pause.txt.", evidence: ["ok"], asked: [{ of: 1, what: "pause", there: true, saw: "ok", proof: ["P1"] }], findings: [] })
    },
  }))

  // Part A: pause during a running proof takes effect immediately, holds off Judge until resumed, then delivers.
  const q1 = c.post(p, { title: "Pause during proof", goal: "pause.txt exists" })
  await c.waitUntil("q1 proof is running", () => c.store.get("quest", q1.id)?.proofs?.[0]?.state === "runs")
  const tPause = Date.now()
  c.act(c.store.get("quest", q1.id)!, "pause")
  need(c.store.get("quest", q1.id)?.state === "paused" && Date.now() - tPause < 200, "Pause during proof must work at once.")
  await Bun.sleep(400)
  quests.tick()
  need(c.store.get("quest", q1.id)?.state === "paused" && judgeCalls === 0, "Paused quest must not start Judge.")
  c.act(c.store.get("quest", q1.id)!, "resume")
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 30_000)

  // Part B: stop during a running proof takes effect immediately and never pushes to main.
  const p2 = c.project({ push: "alone" })
  const q2 = c.post(p2, { title: "Stop during proof", goal: "pause.txt exists" })
  await c.waitUntil("q2 proof is running", () => c.store.get("quest", q2.id)?.proofs?.[0]?.state === "runs")
  const tStop = Date.now()
  c.act(c.store.get("quest", q2.id)!, "stop")
  need(c.store.get("quest", q2.id)?.state === "stopped" && Date.now() - tStop < 200, "Stop during proof must work at once.")
  await c.waitFor(q2.id, x => x.state === "stopped" && !!x.cleaned)
  await Bun.sleep(2300)
  quests.tick()
  need(c.store.get("quest", q2.id)?.state === "stopped", "Stopped quest must remain stopped after proof ends.")
  let onMain = true
  try { c.mainFile(p2, "pause.txt") } catch { onMain = false }
  need(!onMain, "Stopped quest must never push pause.txt to main.")
})
