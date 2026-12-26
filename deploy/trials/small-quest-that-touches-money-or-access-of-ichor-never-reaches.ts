/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("small quest that touches money or access of Ichor never reaches main by the lane", async c => {
  for (const path of ["src/rent-money.ts", "src/access.ts"]) {
    const p = c.project({ push: "alone" }, { [path]: "// guarded\n", "src/web/label.txt": "old\n" })
    let leaderRuns = 0, leaderPrompt = "", builderRuns = 0, judgeDuringLane = 0
    c.agent(byRole({
      leader: t => {
        leaderRuns++
        leaderPrompt = t.message
        return json({
          summary: "Update src/web/label.txt cleanly.",
          hard: 1,
          tasks: [{ n: 1, title: "Update label", brief: "Write new to src/web/label.txt", role: "builder", done_means: "label updated", files: ["src/web/label.txt"], after: [] }],
          tests: ["src/web/label.txt says new"],
          ask: false,
        })
      },
      builder: t => {
        builderRuns++
        if (builderRuns === 1) {
          // Builder edits a guarded file and claims small:true.
          t.write(path, "// changed in the fast lane\n")
          t.ship(`Touch ${path}`)
          return json({ done: true, small: true, result: "Updated.", summary: "All good.", proof: [], shots: [] })
        }
        need(readFileSync(join(t.worktree, path), "utf8") === "// guarded\n", `${path}: the normal quest branch must start fresh from main without the guarded edit.`)
        t.write("src/web/label.txt", "new\n")
        t.ship("Update label cleanly")
        return json({ done: true, summary: "Updated label." })
      },
      check: passCheck,
      judge: () => {
        if (leaderRuns === 0) {
          judgeDuringLane++
          return json({ passed: true, small: true, built: "Updated.", look: "", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [], shots: [] })
        }
        return json({ passed: true, built: "Updated label.", evidence: ["label updated"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Innocent sounding change", goal: "Update a label", small: true })
    quests.setQuestModel(q, "party", p.models.party)
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(judgeDuringLane === 0, `${path}: no Angel look may start in the lane when a guarded file was touched (saw ${judgeDuringLane}).`)
    need(leaderRuns === 1, `${path}: expected exactly one Leader run after leaving the lane, saw ${leaderRuns}.`)
    need(!done.small, `${path}: the quest must no longer be marked small, got ${JSON.stringify(done.small)}`)
    need(done.large?.why.includes(path), `${path}: large.why must name the guarded file, got ${JSON.stringify(done.large)}`)
    need(leaderPrompt.includes(path), `${path}: the Leader must be told why it left the lane:\n${leaderPrompt}`)
    need(c.mainFile(p, path) === "// guarded\n", `${path}: the guarded fast-lane edit must never reach main.`)
    need(c.mainFile(p, "src/web/label.txt") === "new\n", `${path}: the normal quest delivery must reach main.`)
  }
})
