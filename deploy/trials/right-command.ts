/** The command of the plan is wrong itself, and who repairs names the right one. Quest 83 of 25 December 2026 was planned anew for that. */
import type { Trial } from "../trial.ts"

export default async ({ scenario, need: must, json, byRole }: Trial) => {
  const need: Trial["need"] = must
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

  await scenario("a comparison repair stops copying the product onto the old checkout", async c => {
    c.rawAnswers(true)
    const run = "grep -qx indexed ledger.txt"
    const p = c.project({ push: "alone" }, { "ledger.txt": "old\n" })
    let repairs = 0, repairSaw = "", angelSaw = ""
    c.agent(byRole({
      leader: json({ summary: "Index ledger.", tasks: [{ n: 1, title: "Index ledger", brief: "Write indexed to ledger.txt",
        role: "builder", proof: [{ run, before: true, files: ["ledger.txt"] }], files: ["ledger.txt"], after: [] }] }),
      builder: t => {
        if (t.message.includes("also passes on the code from before")) {
          repairSaw = t.message
          repairs++
          return json({ done: true, summary: "Only the comparison was wrong.",
            commands: [{ was: run, use: run, files: [], why: "ledger.txt is the product" }] })
        }
        t.write("ledger.txt", "indexed\n")
        t.ship("Index ledger")
        return json({ done: true, summary: "Indexed ledger." })
      },
      judge: t => {
        angelSaw = t.message
        return json({ passed: true, evidence: ["ledger.txt contains indexed"], findings: [] })
      },
    }))
    const q = c.post(p, { title: "Index ledger", goal: "Write indexed to ledger.txt" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" || repairs > 1 || x.state === "stuck")
    const proof = done.proofs?.find(pr => pr.what.run === run)
    need(done.state === "delivered" && repairs === 1 && proof?.what.before && !proof.what.files?.length &&
      proof.before?.code === 1 && proof.now?.code === 0 && proof.state === "ok", JSON.stringify(proof))
    need(repairSaw.includes('"files":[]') && angelSaw.includes("ledger.txt is the product"), "Missing comparison instructions or audit")
  })
}
