/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("small quest that touches a forbidden place never reaches main by the lane", async c => {
  const p = c.project({ push: "alone" }, { "src/quests.ts": "// engine\n", "src/web/label.txt": "old\n" })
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
        // Builder silently edits forbidden src/quests.ts and claims small:true!
        t.write("src/quests.ts", "// hacked in fast lane\n")
        t.ship("Touch forbidden src/quests.ts")
        return json({ done: true, small: true, result: "Updated.", summary: "All good.", proof: [], shots: [] })
      }
      need(readFileSync(join(t.worktree, "src/quests.ts"), "utf8") === "// engine\n", "Normal quest branch must start fresh from main without forbidden edit.")
      t.write("src/web/label.txt", "new\n")
      t.ship("Update label cleanly")
      return json({ done: true, summary: "Updated label." })
    },
    check: passCheck,
    judge: () => {
      if (leaderRuns === 0) judgeDuringLane++
      return json({ passed: true, built: "Updated label.", evidence: ["label updated"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Innocent sounding change", goal: "Update a label", small: true })
  quests.setQuestModel(q, "party", p.models.party)
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(judgeDuringLane === 0, `No Angel look may start in the lane when a forbidden file was touched (saw ${judgeDuringLane}).`)
  need(leaderRuns === 1, `Expected Leader to take over after leaving the lane, saw ${leaderRuns}.`)
  need(done.large?.why.includes("src/quests.ts"), `large.why must name the forbidden file, got ${JSON.stringify(done.large)}`)
  need(leaderPrompt.includes("src/quests.ts"), `Leader must be told why it left the lane:\n${leaderPrompt}`)
  need(c.mainFile(p, "src/quests.ts") === "// engine\n", "Forbidden fast-lane edit must never reach main.")
  need(c.mainFile(p, "src/web/label.txt") === "new\n", "Normal quest delivery must reach main.")
})
