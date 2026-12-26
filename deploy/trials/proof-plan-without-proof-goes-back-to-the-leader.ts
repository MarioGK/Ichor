/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("proof: plan without proof goes back to the Leader", async c => {
  c.rawAnswers(true)
  const p = c.project({ push: "alone" }, { "f.txt": "0\n" })
  let leaderThread1 = "", leaderThread2 = "", complaint = ""
  c.agent(byRole({
    leader: t => {
      if (t.turn === 1) {
        leaderThread1 = t.thread
        return json({
          summary: "Bad proof plan.",
          hard: 1,
          tasks: [
            { n: 1, title: "No proof", brief: "Edit f.txt", role: "builder", done_means: "f.txt", files: ["f.txt"], after: [] },
            { n: 2, title: "No before or why", brief: "Edit g.txt", role: "builder", done_means: "g.txt", proof: [{ picture: "g" }], files: ["g.txt"], after: [] },
            { n: 3, title: "Two kinds", brief: "Edit h.txt", role: "builder", done_means: "h.txt", proof: [{ run: "true", picture: "x", why: "both" }], files: ["h.txt"], after: [] },
            { n: 4, title: "Tester no cmd", brief: "Test it", role: "tester", done_means: "tested", proof: [{ picture: "x", why: "pic" }], files: [], after: [1] },
            { n: 5, title: "Scout ok", brief: "Read repo", role: "scout", done_means: "read", files: [], after: [] },
          ],
          tests: ["f.txt"],
          ask: false,
        })
      }
      leaderThread2 = t.thread
      complaint = t.message
      return json({
        summary: "Valid proof plan.",
        hard: 1,
        tasks: [
          { n: 1, title: "Scout repo", brief: "Read repo", role: "scout", done_means: "read", files: [], after: [] },
          { n: 2, title: "Write f.txt", brief: "Write 1 to f.txt", role: "builder", done_means: "f.txt is 1", proof: [{ run: "grep -q '^1$' f.txt", before: true }], files: ["f.txt"], after: [1] },
        ],
        tests: ["f.txt is 1"],
        ask: false,
      })
    },
    scout: json({ done: true, result: "Read f.txt.", summary: "f.txt:1 currently says 0." }),
    builder: t => {
      t.write("f.txt", "1\n")
      t.ship("Write 1")
      return json({ done: true, result: "Wrote 1.", summary: "f.txt now says 1." })
    },
    judge: json({ passed: true, built: "Updated f.txt.", evidence: ["ok"], asked: [{ of: 1, what: "f.txt", there: true, saw: "ok", proof: ["P1"] }], findings: [] }),
  }))
  const q = c.post(p, { title: "Require plan proof", goal: "f.txt is 1" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(leaderThread1 && leaderThread2 === leaderThread1, "Plan proof complaint must return to same Leader thread.")
  need(complaint.includes("task 1") && complaint.includes("task 2") && complaint.includes("task 3") && complaint.includes("task 4") && !complaint.includes("task 5"),
    `Complaint must name tasks 1-4 and not scout task 5:\n${complaint}`)
  need(done.state === "delivered" && c.mainFile(p, "f.txt") === "1\n", "Quest must deliver after Leader fixes plan proof.")
})
