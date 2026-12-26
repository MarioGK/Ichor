/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("when main moved after the Angel, exactly the version that goes live is tested, without a second Angel", async c => {
  const p = c.project({ push: "ask" }, { "shared.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n", "other.txt": "0\n" })
  let judgeRuns = 0

  const pushCleanToMain = () => {
    const dir = `${root}/repos/clean-main-${Date.now()}`
    gitCmd(["clone", "-q", p.url, dir])
    const cur = readFileSync(join(dir, "shared.txt"), "utf8")
    writeFileSync(join(dir, "shared.txt"), cur.replace("l8\n", "from-main\n"))
    writeFileSync(join(dir, "other.txt"), "1\n")
    gitCmd(["add", "-A"], dir)
    gitCmd(["commit", "-q", "-m", "Other quest clean main edit"], dir)
    gitCmd(["push", "-q", "origin", "main"], dir)
    rmSync(dir, { recursive: true, force: true })
  }

  c.agent(byRole({
    leader: json({
      summary: "Edit top of shared.txt and add q1.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write q1", brief: "Update shared.txt top and create q1.txt", role: "builder", done_means: "shared.txt has from-Q1 and q1.txt exists", proof: [{ run: "ls && cat shared.txt other.txt", why: "trial" }], files: ["shared.txt", "q1.txt"], after: [] }],
      tests: ["shared.txt and q1.txt exist"],
      ask: false,
    }),
    builder: t => {
      const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      t.write("shared.txt", cur.replace("l1\n", "from-Q1\n"))
      t.write("q1.txt", "q1\n")
      t.ship("Q1 edits shared.txt and q1.txt")
      return json({ done: true, summary: "Updated shared.txt and added q1.txt", checks: [{ what: "cat q1.txt", passed: true, saw: "q1" }] })
    },
    judge: () => {
      judgeRuns++
      return json({ passed: true, evidence: ["q1.txt and shared.txt verified"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Short check pass", goal: "shared.txt has from-Q1 and q1.txt exists" })
  const waitPush = await c.waitFor(q.id, x => x.state === "push?", 45_000)
  pushCleanToMain()
  c.act(waitPush, "push")
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(judgeRuns === 1, `Expected 1 Judge and no second Judge, saw ${judgeRuns}.`)
  need(!c.turns.some(x => x.title.includes("[CHECK]")), "No helper reads it again.")
  const tests = (done.events ?? []).filter(e => e.what === "step" && e.step === "test")
  need(tests.length === 2, `Tested before the Angel, and once more exactly as it goes live, saw ${tests.length}.`)
  const proof = done.proofs?.[0]
  need(proof?.state === "ok" && proof.now?.commit === c.mainCommit(p) && done.commit === c.mainCommit(p), `The last test must be of the very commit on main ${c.mainCommit(p)}, got ${proof?.now?.commit} / ${done.commit}.`)
  const shared = c.mainFile(p, "shared.txt")
  need(shared.includes("from-Q1\n") && shared.includes("from-main\n") && c.mainFile(p, "q1.txt") === "q1\n" && c.mainFile(p, "other.txt") === "1\n", "Both sides must be on main.")
})
