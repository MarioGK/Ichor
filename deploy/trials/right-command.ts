/** The command of the plan is wrong itself, and who repairs names the right one. Quest 83 of 25 December 2026 was planned anew for that. */
import type { Trial } from "../trial.ts"

export default async ({ scenario, json, byRole, ...kit }: Trial) => {
  const need: Trial["need"] = kit.need
  await scenario("a wrong command of the plan is put right by whoever repairs, without a new plan", async c => {
    c.rawAnswers(true)
    const WRONG = "grep -q ready made/tool.txt && grep -q '^new$' val.txt", RIGHT = `(mkdir -p made && echo ready > made/tool.txt) && ${WRONG}`
    const p = c.project({ push: "alone" }, { "val.txt": "old\n" })
    let leaders = 0, repairSaw = "", judgeSaw = ""
    c.agent(byRole({
      leader: () => {
        leaders++
        return json({
          summary: "Write new.", hard: 1, tests: ["val.txt says new"], ask: false,
          tasks: [{ n: 1, title: "Update val", brief: "Write new to val.txt", role: "builder", done_means: "val.txt says new", proof: [{ run: WRONG, before: true }], files: ["val.txt"], after: [] }],
        })
      },
      builder: t => {
        if (t.message.includes("compiled and tested everything once, and this failed") || t.title.includes("Repair failing proof")) {
          repairSaw = t.message
          return json({ done: true, result: "The command was wrong.", summary: "Only the command was wrong.", commands: [{ was: WRONG, use: RIGHT, why: "made/tool.txt has to be made first" }] })
        }
        t.write("val.txt", "new\n")
        t.ship("Write new")
        return json({ done: true, result: "Wrote new.", summary: "val.txt says new." })
      },
      judge: t => {
        judgeSaw = t.message
        return json({ passed: true, built: "Updated val.txt.", evidence: ["Read val.txt"], asked: [{ of: 1, what: "val.txt says new", there: true, saw: "new", proof: ["P1"] }], findings: [] })
      },
    }))
    const q = c.post(p, { title: "Update val", goal: "val.txt says new" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
    need(repairSaw.includes(WRONG) && repairSaw.includes('"commands"'), `Who repairs must see the command and how to name the right one:\n${repairSaw}`)
    need(leaders === 1, `No new plan for a wrong command, saw ${leaders} plans.`)
    need(judgeSaw.includes("The command of the plan was changed from") && judgeSaw.includes("made/tool.txt has to be made first"), `The Angel must see what was changed:\n${judgeSaw}`)
    need(c.mainFile(p, "val.txt") === "new\n", "It must be on main.")
    need(!done.replanned && done.proofs?.length === 1 && done.proofs[0]!.what.run === RIGHT && done.proofs[0]!.state === "ok", `Only the right command proves it: ${JSON.stringify(done.proofs)}`)
  })
}
