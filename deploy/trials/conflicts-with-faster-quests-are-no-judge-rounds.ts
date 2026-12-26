/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, assertPartsAddUp, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("conflicts with faster quests are no judge rounds", async c => {
  const p = c.project({ push: "alone" }, { "note.txt": "start\n" })
  let others = 0
  // Somebody else changes the same line on main while the check runs.
  const other = () => {
    if (others >= 4) return
    const dir = `${root}/repos/other-${++others}-${Date.now()}`
    gitCmd(["clone", "-q", p.url, dir])
    writeFileSync(join(dir, "note.txt"), `other ${others}\n`)
    gitCmd(["commit", "-qam", `Other ${others}`], dir)
    gitCmd(["push", "-q", "origin", "main"], dir)
    rmSync(dir, { recursive: true, force: true })
  }
  c.agent(byRole({
    leader: json({ summary: "Change note.txt.", hard: 1, tasks: [{ n: 1, title: "Write note.txt", brief: "Write ours", role: "builder", done_means: "note.txt says ours", files: ["note.txt"], after: [] }], tests: ["note.txt says ours"], ask: false }),
    builder: t => {
      t.write("note.txt", "ours\n")
      t.ship("Write note.txt")
      other()
      return json({ done: true, summary: "Wrote note.txt", checks: [{ what: "cat note.txt", passed: true, saw: "ours" }] })
    },
    check: passCheck,
    repair: t => {
      need(t.message.includes("no longer merges"), "The repair must be told that it is about a merge.")
      t.git("fetch", "-q", "origin")
      t.git("merge", "-q", "-X", "ours", "-m", "Merge main", "origin/main")
      t.write("note.txt", "ours\n")
      t.git("push", "-q", "origin", `HEAD:refs/heads/${t.branch}`)
      other()
      return json({ done: true, summary: "Merged main", checks: [{ what: "cat note.txt", passed: true, saw: "ours" }] })
    },
    judge: json({ passed: true, evidence: ["note.txt says ours"], problems: [] }),
  }))
  const q = c.post(p, { title: "Write note", goal: "note.txt says ours" })
  const done = await c.waitFor(q.id, x => (x.state === "delivered" && !!x.cleaned) || x.state === "stuck", 60_000)
  need(done.state === "delivered", `It must be delivered, but is ${done.state}: ${done.why}`)
  need(done.merges === 4 && done.round === 1, `Expected 4 merges in round 1, saw ${done.merges} in round ${done.round}.`)
  need(c.mainFile(p, "note.txt") === "ours\n", "The result of the quest must be on main.")
  need((done.events ?? []).filter(e => e.what === "back" && e.cause === "merge").length === 4, "Merge send-backs must emit back events with cause='merge'.")
  const pastMerge = assertPartsAddUp(done, c.tasks(q.id))
  need(pastMerge.merges === 4 && pastMerge.again.filter(a => a.cause === "merge").length === 4, "past() must count all 4 merge conflicts.")
})
