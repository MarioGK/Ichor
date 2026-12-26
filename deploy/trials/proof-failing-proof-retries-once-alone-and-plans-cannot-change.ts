/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("proof: failing proof retries once alone and plans cannot change HOME", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" }, { "out.txt": "old\n" })
  const flag = join(process.env.ICHOR_HOME!, "flaky-once.flag")
  let leaderTurns = 0, leaderFixMsg = "", builderTurns = 0, builderHomeMsg = ""
  c.agent(byRole({
    leader: t => {
      leaderTurns++
      if (leaderTurns === 1) {
        return json({
          summary: "Update out.txt with a HOME= command.",
          hard: 1,
          tasks: [{
            n: 1, title: "Update out.txt", brief: "Write ok to out.txt", role: "builder",
            done_means: "out.txt says ok",
            proof: [{ run: "HOME=/tmp/bad grep -q '^ok$' out.txt", before: true }],
            files: ["out.txt"], after: [],
          }],
          tests: ["HOME=/tmp/bad2 bun test"],
          ask: false,
        })
      }
      leaderFixMsg = t.message
      // Fails on old code; on new code fails once on the first attempt and passes on the alone retry.
      const flakyProof = `grep -q '^ok$' out.txt || exit 1; if [ ! -f "${flag}" ]; then touch "${flag}"; echo "load spike"; exit 1; fi; echo "passed alone"`
      return json({
        summary: "Update out.txt with clean proof.",
        hard: 1,
        tasks: [{
          n: 1, title: "Update out.txt", brief: "Write ok to out.txt", role: "builder",
          done_means: "out.txt says ok",
          proof: [{ run: flakyProof, before: true }],
          files: ["out.txt"], after: [],
        }],
        tests: ["ICHOR_HOME=/tmp/ok grep -q '^ok$' out.txt"],
        ask: false,
      })
    },
    builder: t => {
      builderTurns++
      if (builderTurns === 1) {
        t.write("out.txt", "ok\n")
        t.ship("Write ok to out.txt")
        // Builder also tries adding a HOME= proof command: Ichor must reject it before running.
        return json({ done: true, result: "Wrote ok.", summary: "Updated out.txt.", proof: [{ run: "HOME=/tmp/b bun test", before: true }] })
      }
      builderHomeMsg = t.message
      return json({ done: true, result: "Wrote ok.", summary: "Updated out.txt." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Updated out.txt.", evidence: ["P1 passed"], asked: [{ of: 1, what: "out.txt says ok", there: true, saw: "verified", proof: ["P1"] }], findings: [] }),
  }))

  const q = c.post(p, { title: "Retry proof and forbid HOME", goal: "out.txt says ok" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(leaderTurns === 2, `Expected 2 Leader turns (reject HOME=, then accept), saw ${leaderTurns}`)
  need(leaderFixMsg.includes("task 1, proof 1") && leaderFixMsg.includes("tests[1]") && leaderFixMsg.includes("HOME") && /mise/i.test(leaderFixMsg),
    `Leader rejection must name both HOME= violations:\n${leaderFixMsg}`)
  need(builderTurns === 2, `Expected 2 Builder turns (1 rejected for HOME= proof, 1 accepted after alone retry without a 3rd), saw ${builderTurns}`)
  need(builderHomeMsg.includes("HOME") && /mise/i.test(builderHomeMsg),
    `Builder rejection must explain why HOME= is forbidden:\n${builderHomeMsg}`)
  need(existsSync(flag), "Flaky proof must have executed its first attempt and then passed on alone retry.")
  need(done.state === "delivered" && c.mainFile(p, "out.txt") === "ok\n", "Quest must deliver without getting stuck.")
  const t1 = c.tasks(q.id)[0]
  need(t1?.state === "done" && t1.proofs?.[0]?.state === "ok" && t1.proofs[0].now?.last === "passed alone",
    `Task proof must record the passing alone retry: ${JSON.stringify(t1?.proofs)}`)
})
