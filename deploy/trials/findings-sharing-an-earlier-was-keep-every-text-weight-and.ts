/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("findings sharing an earlier was keep every text, weight and round limit", async c => {
  // Part A: two musts with the same was both reach repair in full; in round 3, one by was + one by equal text
  // still keep both texts and count as not new for the 3-round limit.
  const p1 = c.project({ push: "alone" })
  const longMustA = `MUST_A_START ${"alpha ".repeat(120)}MUST_A_TAIL`
  const longMustB = `MUST_B_START ${"beta ".repeat(120)}MUST_B_TAIL`
  let j1 = 0, r1 = 0
  const repairPrompts1: string[] = []
  const judgePrompts1: string[] = []
  c.agent(byRole({
    leader: json({
      summary: "Create login.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write login", brief: "Write login.txt", role: "builder", done_means: "login.txt works", files: ["login.txt"], after: [] }],
      tests: ["login.txt works"],
      ask: false,
    }),
    builder: t => {
      t.write("login.txt", "v0\n")
      t.ship("Initial login")
      return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat login.txt", passed: true, saw: "v0" }] })
    },
    check: passCheck,
    repair: t => {
      r1++
      repairPrompts1.push(t.message)
      t.write("login.txt", `r${r1}\n`)
      t.ship(`Repair ${r1}`)
      return json({ done: true, summary: `Repair ${r1}`, checks: [{ what: "cat login.txt", passed: true, saw: `r${r1}` }] })
    },
    judge: t => {
      judgePrompts1.push(t.message)
      j1++
      if (j1 === 1) {
        return json({ passed: false, evidence: ["r1"], findings: [{ text: "Original login bug", stops: "must", was: 0 }] })
      }
      if (j1 === 2) {
        return json({
          passed: false,
          evidence: ["r2"],
          findings: [
            { text: longMustA, stops: "must", was: 1 },
            { text: longMustB, stops: "must", was: 1 },
          ],
        })
      }
      // Round 3: one by was:1, one matching #1 by equal text with was:0, plus a later with was:1 -> stuck at round 3.
      return json({
        passed: false,
        evidence: ["r3"],
        findings: [
          { text: "Login still fails on empty email", stops: "must", was: 1 },
          { text: longMustA, stops: "must", was: 0 },
          { text: "Polish login button spacing", stops: "later", was: 1 },
        ],
      })
    },
  }))
  const q1 = c.post(p1, { title: "Two musts same was", goal: "login.txt works" })
  const stuck1 = await c.waitFor(q1.id, x => x.state === "stuck", 45_000)
  need(stuck1.round === 3 && j1 === 3 && r1 === 2, `Expected stuck at round 3 after 2 repairs, saw round=${stuck1.round} j=${j1} r=${r1}.`)
  need(repairPrompts1[1]!.includes("MUST_A_START") && repairPrompts1[1]!.includes("MUST_A_TAIL")
    && repairPrompts1[1]!.includes("MUST_B_START") && repairPrompts1[1]!.includes("MUST_B_TAIL"),
    `Round 2 repair prompt must include both musts in full:\n${repairPrompts1[1]}`)
  need(judgePrompts1[2]!.includes(`#1 [must, open]: ${longMustA}`) && judgePrompts1[2]!.includes(`#2 [must, open]: ${longMustB}`),
    `Round 3 Judge must see both #1 and #2 open in full:\n${judgePrompts1[2]}`)
  need(stuck1.findings?.length === 4, `Expected 4 findings kept, got ${JSON.stringify(stuck1.findings)}`)
  need(stuck1.findings[0]!.text === "Login still fails on empty email" && stuck1.findings[0]!.weight === "must" && stuck1.findings[0]!.open,
    `Unexpected #1: ${JSON.stringify(stuck1.findings[0])}`)
  need(stuck1.findings[1]!.text === longMustB && stuck1.findings[1]!.weight === "must" && !stuck1.findings[1]!.open,
    `Unexpected #2: ${JSON.stringify(stuck1.findings[1])}`)
  need(stuck1.findings[2]!.text === longMustA && stuck1.findings[2]!.weight === "must" && stuck1.findings[2]!.open,
    `Unexpected #3: ${JSON.stringify(stuck1.findings[2])}`)
  need(stuck1.findings[3]!.text === "Polish login button spacing" && stuck1.findings[3]!.weight === "later" && stuck1.findings[3]!.open,
    `Unexpected #4: ${JSON.stringify(stuck1.findings[3])}`)
  need(stuck1.left?.findings.join(",") === "1,3", `Expected left=[1,3], got ${JSON.stringify(stuck1.left)}`)

  // Part B: a must and a later with the same was (tested in both orders: must-then-later and later-then-must)
  // keep both texts, never replace the must's text with the later's, and send the must to repair.
  for (const order of ["must-first", "later-first"] as const) {
    const p2 = c.project({ push: "alone" })
    let j2 = 0, r2 = 0
    const repairPrompts2: string[] = []
    c.agent(byRole({
      leader: json({
        summary: "Create save.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write save", brief: "Write save.txt", role: "builder", done_means: "save.txt works", files: ["save.txt"], after: [] }],
        tests: ["save.txt works"],
        ask: false,
      }),
      builder: t => {
        t.write("save.txt", "v0\n")
        t.ship("Initial save")
        return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat save.txt", passed: true, saw: "v0" }] })
      },
      check: passCheck,
      repair: t => {
        r2++
        repairPrompts2.push(t.message)
        t.write("save.txt", `r${r2}\n`)
        t.ship(`Repair ${r2}`)
        return json({ done: true, summary: `Repair ${r2}`, checks: [{ what: "cat save.txt", passed: true, saw: `r${r2}` }] })
      },
      judge: () => {
        j2++
        if (j2 === 1) {
          return json({ passed: false, evidence: ["r1"], findings: [{ text: "Save drops edits", stops: "must", was: 0 }] })
        }
        if (j2 === 2) {
          const mustItem = { text: "Save still drops concurrent edits", stops: "must", was: 1 }
          const laterItem = { text: "Improve save button wording", stops: "later", was: 1 }
          return json({
            passed: true,
            evidence: ["r2"],
            asked: [{ of: 1, what: "save.txt works", there: true, saw: "checked" }],
            findings: order === "must-first" ? [mustItem, laterItem] : [laterItem, mustItem],
          })
        }
        return json({
          passed: true,
          built: "Fixed save.txt.",
          evidence: ["r3"],
          asked: [{ of: 1, what: "save.txt works", there: true, saw: "works" }],
          findings: [],
          gone: [],
        })
      },
    }))
    const q2 = c.post(p2, { title: `Must and later same was (${order})`, goal: "save.txt works" })
    const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(done2.round === 3 && j2 === 3 && r2 === 2, `${order}: expected round=3 j=3 r=2, saw round=${done2.round} j=${j2} r=${r2}.`)
    need(repairPrompts2[1]!.includes("Save still drops concurrent edits") && !repairPrompts2[1]!.includes("Improve save button wording"),
      `${order}: round 2 repair must get must text and not later text:\n${repairPrompts2[1]}`)
    const fMust = done2.findings?.find(f => f.text === "Save still drops concurrent edits")
    const fLater = done2.findings?.find(f => f.text === "Improve save button wording")
    need(fMust && fMust.weight === "must" && !fMust.open, `${order}: expected closed must finding, got ${JSON.stringify(done2.findings)}`)
    need(fLater && fLater.weight === "later" && fLater.open && fLater.n !== fMust.n,
      `${order}: expected open later finding with its own number, got ${JSON.stringify(done2.findings)}`)
  }

  // Part C: two laters with the same was are both kept open in full with their own numbers.
  const p3 = c.project({ push: "alone" })
  let j3 = 0
  c.agent(byRole({
    leader: json({
      summary: "Create polish.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write polish", brief: "Write polish.txt", role: "builder", done_means: "polish.txt works", files: ["polish.txt"], after: [] }],
      tests: ["polish.txt works"],
      ask: false,
    }),
    builder: t => {
      t.write("polish.txt", "v0\n")
      t.ship("Initial polish")
      return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat polish.txt", passed: true, saw: "v0" }] })
    },
    check: passCheck,
    repair: t => {
      t.write("polish.txt", "v1\n")
      t.ship("Repair polish")
      return json({ done: true, summary: "Repaired", checks: [{ what: "cat polish.txt", passed: true, saw: "v1" }] })
    },
    judge: () => {
      j3++
      if (j3 === 1) {
        return json({
          passed: false,
          evidence: ["r1"],
          findings: [
            { text: "Crash on start", stops: "must", was: 0 },
            { text: "Initial wording nit", stops: "later", was: 0 },
          ],
        })
      }
      return json({
        passed: true,
        built: "Fixed polish.txt.",
        evidence: ["r2"],
        asked: [{ of: 1, what: "polish.txt works", there: true, saw: "works" }],
        findings: [
          { text: "Wording nit on header", stops: "later", was: 2 },
          { text: "Wording nit on footer", stops: "later", was: 2 },
        ],
        gone: [],
      })
    },
  }))
  const q3 = c.post(p3, { title: "Two laters same was", goal: "polish.txt works" })
  const done3 = await c.waitFor(q3.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(done3.round === 2 && j3 === 2, `Expected delivery in round 2, saw round=${done3.round} j=${j3}.`)
  const openLaters = (done3.findings ?? []).filter(f => f.weight === "later" && f.open)
  need(openLaters.length === 2
    && openLaters.some(f => f.n === 2 && f.text === "Wording nit on header")
    && openLaters.some(f => f.n === 3 && f.text === "Wording nit on footer"),
    `Expected both laters kept open with distinct numbers, got ${JSON.stringify(done3.findings)}`)
  c.act(done3, "later")
  const laterQ = c.store.all("quest").find(x => x.project === p3.id && x.n === c.store.get("quest", done3.id)?.laterQuest)
  need(laterQ && laterQ.words?.includes("Wording nit on header") && laterQ.words?.includes("Wording nit on footer"),
    `Follow-up later quest must include both later texts, got ${JSON.stringify(laterQ)}`)
  c.store.save("project", { ...c.store.get("project", p3.id)!, archived: Date.now() })
})
