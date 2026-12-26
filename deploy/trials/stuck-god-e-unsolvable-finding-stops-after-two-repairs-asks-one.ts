/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, stuckMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("stuck god e: unsolvable finding stops after two repairs, asks one question, owner yes continues", async c => {
  stuckMod.stuckHelp.on = true
  const p = c.project({ push: "alone" })
  const stubborn = "src/billing.ts: deleting legacy invoices requires explicit owner approval."
  let judgeCount = 0
  let godCalls = 0
  let repairRuns = 0
  let ownerAnswered = false

  c.agent(byRole({
    leader: json({
      summary: "Update billing cleanup.",
      hard: 1,
      tasks: [{ n: 1, title: "Update billing", brief: "Update src/billing.ts", role: "builder", done_means: "billing tests pass", files: ["src/billing.ts"], after: [] }],
      tests: ["billing tests pass"],
      ask: false,
    }),
    builder: t => {
      if (t.message.includes("The God asked:") && t.message.includes('The owner answered: "yes"')) ownerAnswered = true
      t.write("src/billing.ts", `export const b = ${ownerAnswered ? 99 : 1}\n`)
      t.ship("Billing edit")
      return json({ done: true, summary: "Updated billing" })
    },
    repair: t => {
      repairRuns++
      t.write("src/billing.ts", `export const r = ${repairRuns}\n`)
      t.ship(`Repair ${repairRuns}`)
      return json({ done: true, summary: `Repair ${repairRuns}` })
    },
    check: passCheck,
    judge: () => {
      judgeCount++
      if (!ownerAnswered) {
        return json({ passed: false, findings: [{ text: stubborn, stops: "must", was: judgeCount === 1 ? 0 : 1 }] })
      }
      return json({ passed: true, built: "Billing cleanup completed after owner confirmation.", evidence: ["ok"], problems: [] })
    },
    god: t => {
      godCalls++
      if (godCalls <= 2) {
        return json({
          reply: `Billing check still failed (attempt ${godCalls}).\nTrying repair #${godCalls}.`,
          fix: { do: "repair", text: `Repair attempt ${godCalls}: adjust src/billing.ts carefully.` },
        })
      }
      need(t.message.includes('Only "ask" is allowed.'), `3rd wake must enforce mustAsk:\n${t.message}`)
      if (godCalls === 3) {
        // Verify Ichor refuses a 3rd repair when mustAsk is set!
        return json({ reply: "Trying a third repair.\nShould be rejected.", fix: { do: "repair", text: "Forbidden 3rd repair" } })
      }
      return json({
        reply: "The same billing finding returned after two repairs.\nDelete legacy invoices to finish quest? Yes or no.",
        fix: { do: "ask", text: "Delete legacy invoices to finish quest? Yes or no." },
      })
    },
  }))

  const q = c.post(p, { title: "Billing cleanup", goal: "Clean up billing module." })
  const asked = await c.waitFor(q.id, x => x.state === "stuck" && x.help?.state === "asked")
  // Rounds 1-2 had 2 normal repairs; then God did exactly 2 repairs (rounds 4 and 5) -> 4 total repair tasks, NO 3rd God repair!
  need(asked.help?.total === 2, `Expected exactly 2 God repairs, got ${asked.help?.total}`)
  need(asked.help?.question?.includes("Delete legacy invoices"), `Missing stored question: ${asked.help?.question}`)
  const fixAsk = c.store.get("message", stuckMod.fixChatId(q.id, asked.help!.n))
  need(!!fixAsk && fixAsk.asks === true, `Ask chat message must have asks:true: ${JSON.stringify(fixAsk)}`)
  need(godCalls === 4, `Expected 4 God turns (2 repairs + 1 rejected 3rd repair + 1 ask), got ${godCalls}`)

  // Owner answers "yes" -> stored with question and answer in q.words, quest resumes and delivers!
  const updated = quests.add(asked, "yes")
  need(!updated.help, "Owner add() must clear help.")
  need(updated.words?.some(w => w.includes('The God asked: "Delete legacy invoices to finish quest? Yes or no." The owner answered: "yes"')),
    `q.words must store question and answer together: ${JSON.stringify(updated.words)}`)

  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(ownerAnswered, "Builder must receive the formatted owner question+answer.")
  need(done.state === "delivered", "Quest must deliver after owner answers yes.")
})
