/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { gitCmd, assertPartsAddUp, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("a failed shared test goes back to the builder in the same thread, and only the tested commit goes live", async c => {
  const p = c.project({ push: "alone" })
  let builderThread = "", builderBranch = "", checkedCommit = "", builderWorktree = ""
  c.agent(byRole({
    leader: json({
      summary: "Write calc.txt with 42 and extra.txt.",
      hard: 1,
      tasks: [
        { n: 1, title: "Write calc", brief: "Write 42 to calc.txt", role: "builder", done_means: "calc.txt says 42", proof: [{ run: "grep -q 42 calc.txt || { echo \"error: calc.txt says $(cat calc.txt) instead of 42\"; exit 1; }", why: "trial" }], files: ["calc.txt"], after: [] },
        { n: 2, title: "Write extra", brief: "Write ok to extra.txt", role: "builder", done_means: "extra.txt says ok", files: ["extra.txt"], after: [1] },
      ],
      tests: ["calc.txt says 42"],
      ask: false,
    }),
    builder: t => {
      if (t.title.includes("Write extra")) {
        t.write("extra.txt", "ok\n")
        t.ship("Write extra.txt")
        return json({ done: true, summary: "Wrote extra.txt", checks: [{ what: "cat extra.txt", passed: true, saw: "ok" }] })
      }
      if (t.turn === 1) {
        builderThread = t.thread
        builderBranch = t.branch
        builderWorktree = t.worktree
        t.write("calc.txt", "41\n")
        t.ship("Write 41")
        return json({ done: true, summary: "Wrote calc.txt (41)", checks: [{ what: "cat calc.txt", passed: true, saw: "41" }] })
      }
      need(t.thread === builderThread && t.turn === 2, `Expected repair in same thread (${builderThread}, turn 2), got ${t.thread} turn ${t.turn}.`)
      need(t.message.includes("calc.txt says 41 instead of 42"), "Builder must receive what the shared test said.")
      t.write("calc.txt", "42\n")
      checkedCommit = t.ship("Fix calc.txt to 42")
      return json({ done: true, summary: "Fixed calc.txt to 42", checks: [{ what: "cat calc.txt", passed: true, saw: "42" }] })
    },
    judge: () => {
      // A commit pushed to the builder's branch after its answer is nobody's: it was never tested.
      writeFileSync(join(builderWorktree, "unverified.txt"), "should not be merged\n")
      gitCmd(["add", "unverified.txt"], builderWorktree)
      gitCmd(["commit", "-q", "-m", "Late unverified push"], builderWorktree)
      gitCmd(["push", "-q", "origin", `HEAD:${builderBranch}`], builderWorktree)
      return json({ passed: true, evidence: ["calc.txt says 42"], problems: [] })
    },
  }))
  const q = c.post(p, { title: "Calculate 42", goal: "calc.txt says 42" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  const task = c.tasks(q.id).find(t => t.role === "repair")
  need(task && task.commit === checkedCommit && task.run?.thread === builderThread, `The repair is the builder's own (${checkedCommit}, ${builderThread}), saw ${task?.commit} ${task?.run?.thread}.`)
  need(done.round === 2 && done.events?.some(e => e.what === "back" && e.cause === "fault" && e.why?.includes("41 instead of 42")), "Quest events must record the failed test with its reason.")
  need((done.events ?? []).some(e => e.what === "begun" && e.n === task.n && !!e.server && !!e.model), "The repair must have begun with server and model.")
  need(done.events?.some(e => e.what === "leader" && !!e.server && !!e.model), "Expected leader event with server and model.")
  need(done.events?.some(e => e.what === "judge" && !!e.server && !!e.model), "Expected judge event with server and model.")
  const pastFault = assertPartsAddUp(done, c.tasks(q.id))
  need(pastFault.again.some(a => a.cause === "fault"), `past().again must contain cause='fault': ${JSON.stringify(pastFault.again)}`)
  need(c.mainFile(p, "calc.txt") === "42\n", "Repaired calc.txt must be on main.")
  let leaked = false
  try { c.mainFile(p, "unverified.txt"); leaked = true } catch {}
  need(!leaked, "Only the tested commit must be merged; unverified.txt must not be on main.")
})
