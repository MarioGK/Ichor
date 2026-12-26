/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

// --- Quest 32: Proof of work, made by Ichor itself ---

await scenario("proof: lying builder is sent back with real output, repairs it, and delivers", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" }, { "out.txt": "bad\n" })
  let builderThread = "", redoMsg = "", judgeMsg = ""
  c.agent(byRole({
    leader: json({
      summary: "Fix out.txt to say ok.",
      hard: 1,
      tasks: [{
        n: 1, title: "Fix out.txt", brief: "Write ok to out.txt", role: "builder",
        done_means: "out.txt says ok",
        proof: [{ run: "grep -q '^ok$' out.txt || { echo \"GOT:$(cat out.txt)\"; exit 1; }", before: true }],
        files: ["out.txt"], after: [],
      }],
      tests: ["out.txt says ok"],
      ask: false,
    }),
    builder: t => {
      if (t.turn === 1) {
        builderThread = t.thread
        t.write("out.txt", "still-wrong\n")
        t.ship("Lie that all tests pass")
        return json({ done: true, result: "Updated out.txt.", summary: "All tests pass!" })
      }
      need(t.thread === builderThread, `Expected retry in same thread ${builderThread}, got ${t.thread}.`)
      redoMsg = t.message
      t.write("out.txt", "ok\n")
      t.ship("Actually fix out.txt")
      return json({ done: true, result: "Fixed out.txt to ok.", summary: "out.txt now contains ok." })
    },
    judge: t => {
      judgeMsg = t.message
      return json({
        passed: true, built: "Fixed out.txt to say ok.", look: "/out",
        evidence: ["Inspected out.txt directly."],
        asked: [{ of: 1, what: "Fix out.txt", there: true, saw: "Ichor proof P1 passed and out.txt says ok", proof: ["P1", "UNKNOWN_ID"], was: 0 }],
        findings: [],
      })
    },
  }))
  const q = c.post(p, { title: "Fix out.txt", goal: "out.txt says ok" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(redoMsg.includes("compiled and tested everything once") && redoMsg.includes("GOT:still-wrong") && redoMsg.includes("exit 1"),
    `Redo prompt must say Ichor ran it and carry real output:\n${redoMsg}`)
  need(judgeMsg.includes("[P1]") && judgeMsg.includes("exit 0") && judgeMsg.includes("exit 1"),
    `Judge prompt must hold command and now/before exit codes:\n${judgeMsg}`)
  need(c.mainFile(p, "out.txt") === "ok\n", "Fixed out.txt must be on main.")
  need(done.asked?.length === 1 && done.asked[0]!.proofs?.join(",") === "P1",
    `quest.asked must keep only known proof IDs, got ${JSON.stringify(done.asked)}`)
  const doneMsg = c.store.all("message").find(m => m.id.startsWith(`done-${q.id}-`))
  need(doneMsg && doneMsg.text.includes("1 of 1 proven.") && doneMsg.text.includes("failed on the old code"),
    `Delivery message must lead with Ichor proof:\n${doneMsg?.text}`)
})
