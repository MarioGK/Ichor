/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { stuckMod, stuckFixtures, scenario, passCheck } from "../trial-kit.ts"

await scenario("stuck god b: quest 10 round 3 two findings repaired by god and delivered", async c => {
  stuckMod.stuckHelp.on = true
  const p = c.project({ push: "alone" })
  let judgeCount = 0
  let godCalls = 0
  let repairBrief = ""

  c.agent(byRole({
    leader: json({
      summary: "Improve logo detection.",
      hard: 2,
      tasks: [{ n: 1, title: "Update src/logo.ts", brief: "Improve logo name matching.", role: "builder", done_means: "logo tests pass", files: ["src/logo.ts"], after: [] }],
      tests: ["logo tests pass"],
      ask: false,
    }),
    builder: t => {
      t.write("src/logo.ts", "export const v = 1\n")
      t.ship("Initial logo work")
      return json({ done: true, summary: "Updated src/logo.ts" })
    },
    repair: t => {
      repairBrief = t.message
      t.write("src/logo.ts", `export const v = ${judgeCount + 2}\n`)
      t.ship(`Repair round ${judgeCount}`)
      return json({ done: true, summary: "Repaired logo matching" })
    },
    check: passCheck,
    judge: () => {
      judgeCount++
      if (judgeCount <= 3) {
        return json({
          passed: false,
          findings: [
            { text: stuckFixtures.Q10.findings[0], stops: "must", was: judgeCount === 1 ? 0 : 1 },
            { text: stuckFixtures.Q10.findings[1], stops: "must", was: judgeCount === 1 ? 0 : 2 },
          ],
        })
      }
      return json({ passed: true, built: "Logo matching supports variant names and rejects screenshots.", evidence: ["logo tests pass"], problems: [] })
    },
    god: t => {
      godCalls++
      const dir = /Files:\s+(\S+)/.exec(t.message)?.[1]
      need(!!dir, `Missing folder path in wake prompt:\n${t.message}`)
      need(!t.message.includes("logo-icon-blue.svg"), "Wake prompt must not contain finding text.")
      const findingsMd = readFileSync(`${dir}/findings.md`, "utf8")
      need(findingsMd.includes(stuckFixtures.Q10.findings[0]!) && findingsMd.includes(stuckFixtures.Q10.findings[1]!),
        "findings.md must hold both Q10 findings in full uncut.")
      return json({
        reply: "Angel round 3 still flags variant logo names and repo-named screenshots.\nStarting one targeted repair with both findings in full.",
        fix: {
          do: "repair",
          text: "Add candidate matching for logo/icon/brand/favicon with colour or shape words ranked behind exact names, and gate repo-named rasters by near-square ratio and alt text.",
        },
      })
    },
  }))

  const q = c.post(p, { title: "Better logo matching", goal: "Recognise variant logos and reject screenshots." })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(godCalls === 1, `Expected 1 God wake, got ${godCalls}`)
  need(judgeCount === 4, `Expected 4 judge rounds (3 + 1 after God repair), got ${judgeCount}`)
  need(repairBrief.includes(stuckFixtures.Q10.findings[0]!) && repairBrief.includes(stuckFixtures.Q10.findings[1]!),
    "God's repair task must carry both Q10 findings in full.")
  need(done.state === "delivered", "Quest 10 must deliver.")
})
