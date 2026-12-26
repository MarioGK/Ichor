/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("small quest that is not small goes to a Leader and lands with nothing of the try", async c => {
  const p = c.project({ push: "alone" }, { "app.txt": "base\n" })
  let leaderPrompt = "", tryBranch = "", builderCalls = 0
  c.agent(byRole({
    leader: t => {
      leaderPrompt = t.message
      return json({
        summary: "Write final.txt cleanly from main.",
        hard: 1,
        tasks: [{ n: 1, title: "Write final", brief: "Create final.txt", role: "builder", done_means: "final.txt exists", files: ["final.txt"], after: [] }],
        tests: ["final.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      builderCalls++
      if (builderCalls === 1) {
        tryBranch = t.branch
        t.write("try-only.txt", "abandoned fast lane try\n")
        t.ship("Partial fast lane try")
        return json({ done: false, small: false, summary: "This needs a full schema and layout rethink across five screens." })
      }
      need(!existsSync(join(t.worktree, "try-only.txt")), "Normal plan builder must start fresh from main with nothing of the try.")
      t.write("final.txt", "clean normal work\n")
      t.ship("Create final.txt")
      return json({ done: true, summary: "Created final.txt." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Created final.txt.", evidence: ["final.txt exists"], problems: [] }),
  }))

  const q = c.post(p, { title: "Looks small at first", goal: "Refactor settings screen", small: true })
  quests.setQuestModel(q, "party", p.models.party)
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(!done.small && !!done.hero, "After leaving the lane it must be a normal quest with a Leader.")
  need(done.large?.why.includes("five screens") && done.large.branch === tryBranch, `Expected large details preserved: ${JSON.stringify(done.large)}`)
  need((done.events ?? []).some(e => e.what === "large" && e.why?.includes("five screens")), "Expected 'large' event with reason.")
  need(leaderPrompt.includes("five screens") && leaderPrompt.includes(`origin/${tryBranch}`), `Leader must receive what was found and the try branch:\n${leaderPrompt}`)
  need(c.mainFile(p, "final.txt") === "clean normal work\n", "Normal work must be on main.")
  let leaked = false
  try { c.mainFile(p, "try-only.txt"); leaked = true } catch {}
  need(!leaked, "Nothing of the abandoned fast-lane try may land on main.")
})
