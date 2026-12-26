/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("small quest fails its second look and goes the normal way", async c => {
  const p = c.project({ push: "alone" }, { "btn.txt": "blue\n" })
  let smallJudgeRounds = 0, normalLeaderRuns = 0, repairRuns = 0, helperChecks = 0
  c.agent(byRole({
    leader: () => {
      normalLeaderRuns++
      return json({
        summary: "Update btn.txt via normal plan.",
        hard: 1,
        tasks: [{ n: 1, title: "Fix button properly", brief: "Write green to btn.txt", role: "builder", done_means: "btn.txt says green", files: ["btn.txt"], after: [] }],
        tests: ["btn.txt says green"],
        ask: false,
      })
    },
    builder: t => {
      if (normalLeaderRuns === 0) {
        t.write("btn.txt", "red\n")
        t.ship("Small try 1")
        return json({ done: true, small: true, result: "Set red.", summary: "Set btn.txt to red.", proof: [], shots: [] })
      }
      t.write("btn.txt", "green\n")
      t.ship("Normal fix to green")
      return json({ done: true, summary: "Set btn.txt to green." })
    },
    repair: t => {
      repairRuns++
      t.write("btn.txt", "yellow\n")
      t.ship("Small repair to yellow")
      return json({ done: true, small: true, result: "Set yellow.", summary: "Tried yellow.", shots: [] })
    },
    check: () => { helperChecks++; return passCheck },
    judge: () => {
      if (normalLeaderRuns === 0) {
        smallJudgeRounds++
        return json({
          passed: false,
          small: true,
          evidence: [`round ${smallJudgeRounds} failed`],
          findings: [{ text: `round ${smallJudgeRounds}: btn.txt is not green`, plain: "Button is not green", stops: "must", was: 0 }],
          shots: [],
        })
      }
      return json({ passed: true, built: "Set btn.txt to green.", evidence: ["btn.txt says green"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Make button green", goal: "btn.txt says green", small: true })
  quests.setQuestModel(q, "party", p.models.party)
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(smallJudgeRounds === 2, `Expected 2 quick looks before leaving the lane, saw ${smallJudgeRounds}.`)
  need(repairRuns === 1, `Expected 1 repair between round 1 and round 2 look, saw ${repairRuns}.`)
  need(helperChecks === 0, `No helper check should run in the fast lane (or 1-builder normal quest), saw ${helperChecks}.`)
  need(normalLeaderRuns === 1 && !done.small && !!done.large, "After 2nd failed look it must leave the lane to a Leader.")
  need((done.events ?? []).some(e => e.what === "large"), "Expected 'large' event.")
  need(c.mainFile(p, "btn.txt") === "green\n", "Final normal quest output must be on main.")
})
