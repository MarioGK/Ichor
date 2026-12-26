/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("a conflict while building is solved once, after the last part", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  const order: string[] = []
  let pushedOther = false
  const pushConflictToMain = () => {
    if (pushedOther) return
    pushedOther = true
    const dir = `${root}/repos/early-conflict-${Date.now()}`
    gitCmd(["clone", "-q", p.url, dir])
    writeFileSync(join(dir, "shared.txt"), "from-other\n")
    gitCmd(["commit", "-qam", "Other quest edits shared.txt"], dir)
    gitCmd(["push", "-q", "origin", "main"], dir)
    rmSync(dir, { recursive: true, force: true })
  }

  c.agent(byRole({
    leader: json({
      summary: "Edit shared.txt then write b2.txt.",
      hard: 1,
      tasks: [
        { n: 1, title: "Task one", brief: "Write from-B1 to shared.txt", role: "builder", done_means: "shared.txt says from-B1", files: ["shared.txt"], after: [] },
        { n: 2, title: "Task two", brief: "Write b2.txt", role: "builder", done_means: "b2.txt exists", files: ["b2.txt"], after: [1] },
      ],
      tests: ["shared.txt has both sides and b2.txt exists"],
      ask: false,
    }),
    builder: t => {
      if (t.title.includes("Task one")) {
        order.push("T1")
        t.write("shared.txt", "from-B1\n")
        t.ship("B1 edits shared.txt")
        return json({ done: true, summary: "Wrote from-B1", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B1" }] })
      }
      order.push("T2")
      pushConflictToMain()
      t.write("b2.txt", "b2\n")
      t.ship("Add b2.txt")
      return json({ done: true, summary: "Created b2.txt", checks: [{ what: "cat b2.txt", passed: true, saw: "b2" }] })
    },
    repair: t => {
      order.push("MERGE")
      t.git("fetch", "-q", "origin")
      try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
      t.write("shared.txt", "from-other\nfrom-B1\n")
      t.ship("Solve conflict in shared.txt keeping both sides")
      return json({ done: true, summary: "Merged origin/main", checks: [{ what: "cat shared.txt", passed: true, saw: "from-other from-B1" }] })
    },
    judge: json({ passed: true, evidence: ["shared.txt has both sides and b2.txt exists"], problems: [] }),
  }))

  const q = c.post(p, { title: "Early conflict quest", goal: "shared.txt keeps both sides and b2.txt exists" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(order.join(",") === "T1,T2,MERGE", `Expected the merge once, after the last part (T1,T2,MERGE), saw ${order.join(",")}.`)
  const tasks = c.tasks(q.id)
  const mergeTask = tasks.find(t => t.role === "repair")
  need(mergeTask && mergeTask.after.length === 0 && mergeTask.files?.includes("shared.txt"), `Merge task must have after:[] and conflicting files, got ${JSON.stringify(mergeTask)}.`)
  need(done.merges === 1 && done.round === 1, `Expected 1 merge in round 1, saw merges=${done.merges} round=${done.round}.`)
  need(c.mainFile(p, "shared.txt") === "from-other\nfrom-B1\n" && c.mainFile(p, "b2.txt") === "b2\n", "Merged shared.txt and b2.txt must be on main.")
})
