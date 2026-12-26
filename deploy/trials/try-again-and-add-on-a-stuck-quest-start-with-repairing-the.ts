/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("Try again and add on a stuck quest start with repairing the last findings in full", async c => {
  // Part A: act(stuck, "again") begins with a repair task holding the last 3,000-char finding in full, keeps findings for next Judge.
  const p1 = c.project({ push: "alone" })
  const longStuck = `STUCK_START ${"context ".repeat(390)}STUCK_TAIL_END`
  let j1 = 0, r1 = 0, firstAfterAgain = "", repairAfterAgainPrompt = "", judgeAfterAgainPrompt = ""
  let afterAgain = false

  c.agent(byRole({
    leader: json({
      summary: "Create stuck.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write stuck", brief: "Write stuck.txt", role: "builder", done_means: "stuck.txt fixed", files: ["stuck.txt"], after: [] }],
      tests: ["stuck.txt fixed"],
      ask: false,
    }),
    builder: t => {
      t.write("stuck.txt", "v0\n")
      t.ship("Initial")
      return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat stuck.txt", passed: true, saw: "v0" }] })
    },
    check: passCheck,
    repair: t => {
      if (afterAgain && !firstAfterAgain) firstAfterAgain = t.title
      if (afterAgain) repairAfterAgainPrompt = t.message
      r1++
      t.write("stuck.txt", `r${r1}\n`)
      t.ship(`Repair ${r1}`)
      return json({ done: true, summary: `Repair ${r1}`, checks: [{ what: "cat stuck.txt", passed: true, saw: `r${r1}` }] })
    },
    judge: t => {
      if (afterAgain && !firstAfterAgain) firstAfterAgain = t.title
      if (afterAgain) judgeAfterAgainPrompt = t.message
      j1++
      if (j1 <= 2) return json({ passed: false, evidence: ["still broken"], findings: [{ text: "Recurring bug", stops: "must", was: j1 === 1 ? 0 : 1 }] })
      if (j1 === 3) return json({ passed: false, evidence: ["still broken r3"], findings: [{ text: longStuck, stops: "must", was: 1 }] })
      return json({ passed: true, evidence: ["now fixed"], findings: [] })
    },
  }))

  const q1 = c.post(p1, { title: "Try again after stuck", goal: "stuck.txt fixed" })
  const stuck1 = await c.waitFor(q1.id, x => x.state === "stuck", 45_000)
  need(stuck1.round === 3 && stuck1.left?.findings.join(",") === "1" && stuck1.left.files?.includes("stuck.txt"),
    `Expected left with finding 1 and stuck.txt, got ${JSON.stringify(stuck1.left)}`)
  afterAgain = true
  c.act(stuck1, "again")
  const afterAct1 = c.store.get("quest", q1.id)!
  need(!afterAct1.left && afterAct1.round === 1 && afterAct1.findings?.length === 1,
    `act('again') must clear left, reset round=1 and keep findings: ${JSON.stringify({ left: afterAct1.left, round: afterAct1.round, findings: afterAct1.findings?.length })}`)
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(firstAfterAgain.includes("[REPAIR]"), `First agent after Try again must be REPAIR, got "${firstAfterAgain}".`)
  need(repairAfterAgainPrompt.includes("STUCK_START") && repairAfterAgainPrompt.includes("STUCK_TAIL_END") && repairAfterAgainPrompt.includes("stuck.txt"),
    "Repair after Try again must get the full last finding and changed files.")
  need(judgeAfterAgainPrompt.includes("Earlier findings:") && judgeAfterAgainPrompt.includes("STUCK_TAIL_END"),
    "Next Judge after Try again must still receive earlier findings in full.")
  need(done1.round === 1 && j1 === 4 && r1 === 3, `Expected round=1 delivery with 4 judges and 3 repairs, saw round=${done1.round} j=${j1} r=${r1}.`)

  // Part B: add() on a stuck quest with left runs the repair task FIRST, then the added-words task.
  const p2 = c.project({ push: "alone" })
  const longAddStuck = `ADD_STUCK_START ${"context ".repeat(390)}ADD_STUCK_TAIL`
  let j2 = 0, r2 = 0, afterAdd = false
  const orderAfterAdd: string[] = []
  let addRepairPrompt = "", addBuilderPrompt = ""

  c.agent(byRole({
    leader: json({
      summary: "Create doc.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write doc", brief: "Write doc.txt", role: "builder", done_means: "doc.txt ok", files: ["doc.txt"], after: [] }],
      tests: ["doc.txt ok"],
      ask: false,
    }),
    builder: t => {
      if (afterAdd) { orderAfterAdd.push("builder"); addBuilderPrompt = t.message }
      t.write("doc.txt", afterAdd ? "repaired\nfooter\n" : "v0\n")
      t.ship(afterAdd ? "Add footer" : "Write v0")
      return json({ done: true, summary: afterAdd ? "Added footer" : "Wrote v0", checks: [{ what: "cat doc.txt", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    repair: t => {
      r2++
      if (afterAdd) { orderAfterAdd.push("repair"); addRepairPrompt = t.message }
      t.write("doc.txt", afterAdd ? "repaired\n" : `try-${r2}\n`)
      t.ship(`Repair doc ${r2}`)
      return json({ done: true, summary: `Repaired doc ${r2}`, checks: [{ what: "cat doc.txt", passed: true, saw: "repaired" }] })
    },
    judge: () => {
      j2++
      if (j2 <= 2) return json({ passed: false, evidence: ["broken"], findings: [{ text: "Doc broken", stops: "must", was: j2 === 1 ? 0 : 1 }] })
      if (j2 === 3) return json({ passed: false, evidence: ["broken r3"], findings: [{ text: longAddStuck, stops: "must", was: 1 }] })
      return json({ passed: true, evidence: ["repaired with footer"], findings: [] })
    },
  }))

  const q2 = c.post(p2, { title: "Add on stuck", goal: "doc.txt ok" })
  const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck", 45_000)
  need(!!stuck2.left?.findings.length, "Expected left set on stuck quest before add().")
  afterAdd = true
  quests.add(stuck2, "Also add a footer")
  const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(orderAfterAdd.join(",") === "repair,builder", `Expected repair then added-words builder, got ${JSON.stringify(orderAfterAdd)}`)
  need(addRepairPrompt.includes("ADD_STUCK_START") && addRepairPrompt.includes("ADD_STUCK_TAIL"),
    "Repair task from add() on stuck quest must get full last finding.")
  need(addBuilderPrompt.includes("Also add a footer"), `Added-words builder must get added text:\n${addBuilderPrompt}`)
  need(c.mainFile(p2, "doc.txt") === "repaired\nfooter\n", `Unexpected doc.txt: ${c.mainFile(p2, "doc.txt")}`)
  need(done2.state === "delivered" && !done2.left, "Quest must deliver cleanly with left cleared.")
})
