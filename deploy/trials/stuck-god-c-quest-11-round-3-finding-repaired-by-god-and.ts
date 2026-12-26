/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { stuckMod, stuckFixtures, scenario, passCheck } from "../trial-kit.ts"

await scenario("stuck god c: quest 11 round 3 finding repaired by god and delivered", async c => {
  stuckMod.stuckHelp.on = true
  const p = c.project({ push: "alone" })
  let judgeCount = 0
  let godCalls = 0
  let repairBrief = ""

  c.agent(byRole({
    leader: json({
      summary: "Keep open notes until folder read finishes.",
      hard: 2,
      tasks: [{ n: 1, title: "Update src/god.ts", brief: "Handle read follow-ups.", role: "builder", done_means: "god tests pass", files: ["src/god.ts"], after: [] }],
      tests: ["god tests pass"],
      ask: false,
    }),
    builder: t => {
      t.write("src/god.ts", "export const v = 1\n")
      t.ship("Initial god edit")
      return json({ done: true, summary: "Updated src/god.ts" })
    },
    repair: t => {
      repairBrief = t.message
      t.write("src/god.ts", `export const v = ${judgeCount + 2}\n`)
      t.ship(`Repair round ${judgeCount}`)
      return json({ done: true, summary: "Fixed read follow-up handling" })
    },
    check: passCheck,
    judge: () => {
      judgeCount++
      if (judgeCount <= 3) {
        return json({
          passed: false,
          findings: [{ text: stuckFixtures.Q11.finding, stops: "must", was: judgeCount === 1 ? 0 : 1 }],
        })
      }
      return json({ passed: true, built: "Folder reads now run before closing answer notes.", evidence: ["god-prompt tests pass"], problems: [] })
    },
    god: t => {
      godCalls++
      const dir = /Files:\s+(\S+)/.exec(t.message)?.[1]
      need(!!dir && readFileSync(`${dir}/findings.md`, "utf8").includes(stuckFixtures.Q11.finding),
        "findings.md must hold full Q11 finding.")
      return json({
        reply: "Angel round 3 found read requests dropped when notes are marked answer.\nRunning one focused repair to hold answer closure until after the read turn.",
        fix: {
          do: "repair",
          text: "Always schedule the allowed read turn before closing notes marked answer, and keep them open until the follow-up turn replies.",
        },
      })
    },
  }))

  const q = c.post(p, { title: "Fix God folder reads", goal: "Do not drop folder reads when answering notes." })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(godCalls === 1, `Expected 1 God wake, got ${godCalls}`)
  need(repairBrief.includes(stuckFixtures.Q11.finding), "Repair task must receive full Q11 finding.")
  need(done.state === "delivered", "Quest 11 must deliver.")
})
