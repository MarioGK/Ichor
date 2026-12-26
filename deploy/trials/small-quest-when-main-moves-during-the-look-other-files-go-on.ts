/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { quests, gitCmd, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("small quest when main moves during the look: other files go on without a second look, same file tests the join", async c => {
  // Part 1: main moves on a different file during the look -> pushes cleanly without a second look or helper check!
  const p1 = c.project({ push: "alone" }, { "a.txt": "a0\n", "other.txt": "o0\n" })
  let j1 = 0, checks1 = 0
  c.agent(byRole({
    builder: t => {
      t.write("a.txt", "a1\n")
      t.ship("Small change on a.txt")
      return json({ done: true, small: true, result: "Updated a.txt.", summary: "Updated a.txt.", proof: [], shots: [] })
    },
    check: () => { checks1++; return passCheck },
    judge: () => {
      j1++
      // Move main on other.txt while the look runs!
      const dir = `${root}/repos/small-move-other-${Date.now()}`
      gitCmd(["clone", "-q", p1.url, dir])
      writeFileSync(join(dir, "other.txt"), "o1\n")
      gitCmd(["commit", "-qam", "External edit to other.txt"], dir)
      gitCmd(["push", "-q", "origin", "main"], dir)
      rmSync(dir, { recursive: true, force: true })
      return json({ passed: true, small: true, built: "Updated a.txt.", look: "", evidence: ["a.txt ok"], asked: [{ of: 1, what: "a.txt", there: true, saw: "a1" }], findings: [], shots: [] })
    },
  }))
  const q1 = c.post(p1, { title: "Small other file move", goal: "Update a.txt to a1", small: true })
  quests.setQuestModel(q1, "party", p1.models.party)
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
  need(j1 === 1 && checks1 === 0, `Other file moved on main must need 1 look and 0 checks, saw judge=${j1} checks=${checks1}.`)
  need(done1.commit === c.mainCommit(p1), "Merged commit must be on main.")
  need(c.mainFile(p1, "a.txt") === "a1\n" && c.mainFile(p1, "other.txt") === "o1\n", "Both a.txt and other.txt must be on main.")

  // Part 2: main moves on the SAME file during the look (clean merge) -> tested on the exact joined commit before pushing, with no second look!
  const p2 = c.project({ push: "alone" }, { "shared.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n" })
  let j2 = 0, checks2 = 0
  c.agent(byRole({
    builder: t => {
      const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
      t.write("shared.txt", cur.replace("l1\n", "small-top\n"))
      t.ship("Small edit top of shared.txt")
      return json({ done: true, small: true, result: "Updated top.", summary: "Updated top of shared.txt.", proof: [{ run: "cat shared.txt", why: "verify merged shared.txt" }], shots: [] })
    },
    check: () => { checks2++; return passCheck },
    judge: () => {
      j2++
      const dir = `${root}/repos/small-move-same-${Date.now()}`
      gitCmd(["clone", "-q", p2.url, dir])
      const cur = readFileSync(join(dir, "shared.txt"), "utf8")
      writeFileSync(join(dir, "shared.txt"), cur.replace("l8\n", "main-bottom\n"))
      gitCmd(["commit", "-qam", "External edit to bottom of shared.txt"], dir)
      gitCmd(["push", "-q", "origin", "main"], dir)
      rmSync(dir, { recursive: true, force: true })
      return json({ passed: true, small: true, built: "Updated shared.txt.", look: "", evidence: ["top updated"], asked: [{ of: 1, what: "top", there: true, saw: "small-top" }], findings: [], shots: [] })
    },
  }))
  const q2 = c.post(p2, { title: "Small same file move", goal: "Update top of shared.txt", small: true })
  quests.setQuestModel(q2, "party", p2.models.party)
  const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
  const tests2 = (done2.events ?? []).filter(e => e.what === "step" && e.step === "test")
  need(j2 === 1 && checks2 === 0, `Same file moved on main must get 1 look and 0 helper checks, saw judge=${j2} checks=${checks2}.`)
  need(tests2.length === 2, `Expected proof tested before the look and again on the joined commit before going live, saw ${tests2.length}.`)
  need(done2.commit === c.mainCommit(p2), "Joined commit must be on main.")
  const merged = c.mainFile(p2, "shared.txt")
  need(merged.includes("small-top\n") && merged.includes("main-bottom\n"), `Both edits must be on main, got: ${merged}`)
})
