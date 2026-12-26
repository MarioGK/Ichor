/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { provingMod, scenario } from "../trial-kit.ts"

await scenario("proof: hanging command stops at time limit, goes back, and leaves no process", async c => {
  c.rawAnswers(true)
  provingMod.timing.seconds = 2
  const marker = `ichor_hang_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const p = c.project({ push: "alone" }, { "hang.txt": "0\n" })
  let leaderRuns = 0, redoMsg = ""
  c.agent(byRole({
    leader: () => {
      leaderRuns++
      if (leaderRuns === 1) {
        return json({
          summary: "Run hanging command.",
          hard: 1,
          tasks: [{
            n: 1, title: "Slow task", brief: "Write 1 to hang.txt", role: "builder",
            done_means: "hang.txt says 1",
            proof: [{ run: `grep -qx 1 hang.txt || exit 1; setsid bash -c 'exec -a ${marker} sleep 120' </dev/null >/dev/null 2>&1 & exec -a ${marker}_main sleep 120`, before: true, why: "test timeout" }],
            files: ["hang.txt"], after: [],
          }],
          tests: ["hang.txt says 1"],
          ask: false,
        })
      }
      return json({
        summary: "Fast proof.",
        hard: 1,
        tasks: [{
          n: 2, title: "Fast task", brief: "Write 1 to hang.txt", role: "builder",
          done_means: "hang.txt says 1",
          proof: [{ run: "grep -q '^1$' hang.txt", before: true }],
          files: ["hang.txt"], after: [],
        }],
        tests: ["hang.txt says 1"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Fast task")) {
        t.write("again.txt", "1\n")
        t.ship("Write 1")
        return json({ done: true, result: "Wrote 1.", summary: "hang.txt is 1." })
      }
      if (t.turn === 1) {
        t.write("hang.txt", "1\n")
        t.ship("Write 1 before hang")
        return json({ done: true, result: "Wrote 1.", summary: "hang.txt is 1." })
      }
      redoMsg = t.message
      return json({ done: false, result: "", summary: "Plan command hangs." })
    },
    judge: json({ passed: true, built: "Updated hang.txt.", evidence: ["ok"], asked: [{ of: 1, what: "hang", there: true, saw: "ok", proof: ["P1"] }], findings: [] }),
  }))
  const q = c.post(p, { title: "Timeout proof", goal: "hang.txt says 1" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(redoMsg.includes("timed out") || redoMsg.includes("time limit"), `Redo must report time limit:\n${redoMsg}`)
  const ps = Bun.spawnSync(["pgrep", "-f", `[${marker[0]}]${marker.slice(1)}`], { stdout: "pipe" })
  const alive = new TextDecoder().decode(ps.stdout).trim()
  need(!alive, `Hanging proof left processes behind: ${alive}`)
  need(done.state === "delivered", "Quest must deliver after replan.")
})
