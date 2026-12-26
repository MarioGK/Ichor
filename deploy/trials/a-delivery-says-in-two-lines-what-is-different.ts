/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { prompts, quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("a delivery says in two lines what is different", async c => {
  need(prompts.GOD.length <= 400, `GOD prompt must stay within 400 chars, got ${prompts.GOD.length}.`)
  need(/repeat plans/i.test(prompts.GOD), "GOD prompt must say not to repeat plans.")

  const asker = c.project({ name: "AskerGod" })
  const p = c.project({ name: "BuilderApp", push: "ask" })
  const planSentinel = "PLAN_SENTINEL_NEVER_IN_DELIVERY"
  const longBuilt = "Added the two-line delivery summary for finished quests.\nIncluded the look line so you jump straight there. " + "extra ".repeat(40) + "tail"
  const longLook = "Open https://ichor.example.test/workspaces/builder-app/quests/very-long-path-segment-for-testing\nwith " + "segment ".repeat(35) + "end"

  // 1) Long built + look with line breaks, push? -> delivered, plus asking God.
  c.agent(byRole({
    leader: json({
      summary: planSentinel,
      hard: 1,
      tasks: [{ n: 1, title: "Add feature", brief: "Write feat.txt", role: "builder", done_means: "feat.txt exists", files: ["feat.txt"], after: [] }],
      tests: ["feat.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("feat.txt", "v1\n")
      t.ship("Add feat.txt")
      return json({ done: true, summary: "Wrote feat.txt.", checks: [{ what: "cat feat.txt", passed: true, saw: "v1" }] })
    },
    check: passCheck,
    judge: json({ passed: true, built: longBuilt, look: longLook, evidence: ["feat.txt verified"], problems: [] }),
  }))

  const q1 = c.post(p, { title: "Ship feature", goal: "feat.txt exists", by: asker.id })
  const waitPush = await c.waitFor(q1.id, x => x.state === "push?")
  need(!!waitPush.look && !waitPush.look.includes("\n"), `Expected cleaned single-line q.look, got: ${JSON.stringify(waitPush.look)}`)
  const pushMsg = c.store.all("message").find(m => m.id.startsWith(`push-${q1.id}-`))
  need(pushMsg, "Expected push message for q1.")
  const pushLines = pushMsg.text.split("\n")
  need(pushLines.length === 2 && pushLines.every(l => l.length <= 200), `Expected 2 push lines <= 200 chars, got: ${JSON.stringify(pushLines)}`)
  need(!pushMsg.text.includes(planSentinel), "Push message must not include plan summary.")

  c.act(waitPush, "push")
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)

  const doneMsg = c.store.all("message").find(m => m.id.startsWith(`done-${q1.id}-`))
  need(doneMsg, "Expected done message for q1.")
  const doneLines = doneMsg.text.split("\n")
  need(doneLines.length === 3, `Expected 3 delivery lines (built, proof, look), got ${doneLines.length}: ${JSON.stringify(doneMsg.text)}`)
  need(doneLines.every(l => l.length <= 200), `Each line must be <= 200 chars: ${doneLines.map(l => l.length).join(", ")}`)
  need(doneLines[0]!.startsWith(`Quest ${q1.n} is delivered: Added the two-line delivery summary for finished quests.`), `Line 1 must start with Quest N is delivered and built: ${doneLines[0]}`)
  need(doneLines[0]!.includes("Included the look line so you jump straight there.") && !doneLines[0]!.includes("extra"), `Multi-sentence built should take whole sentences that fit: ${doneLines[0]}`)
  need(doneLines[1]!.includes("Proof:") && doneLines[1]!.includes("1 of 1 proven."), `Line 2 must be proofLine: ${doneLines[1]}`)
  need(doneLines[2]!.startsWith("Open https://ichor.example.test/") && doneLines[2]!.endsWith("…"), `Long look must be cut at a word with ellipsis: ${doneLines[2]}`)
  need(!doneMsg.text.includes(planSentinel), `Delivery message must not include plan summary: ${doneMsg.text}`)

  const toldMsg = c.store.get("message", `told-${q1.id}`)
  need(toldMsg && toldMsg.project === asker.id, "Expected delivery message to asking God.")
  const toldLines = toldMsg.text.split("\n")
  need(toldLines.length === 3 && toldLines.every(l => l.length <= 200), `Asking-God message must be 3 lines <= 200 chars: ${JSON.stringify(toldLines)}`)
  need(toldLines[0]!.startsWith(`${p.name}: Quest ${q1.n} is delivered: Added the two-line delivery summary for finished quests.`), `Asking-God line 1 wrong: ${toldLines[0]}`)
  need(toldLines[1] === doneLines[1] && toldLines[2] === doneLines[2], `Asking-God lines 2-3 must match delivery lines 2-3: ${JSON.stringify(toldLines)}`)
  need(!toldMsg.text.includes(planSentinel), "Asking-God message must not include plan summary.")

  // 2) Re-judging without look clears the old look and uses the fixed second line.
  let judgeRound = 0
  c.agent(byRole({
    leader: json({
      summary: planSentinel,
      hard: 1,
      tasks: [{ n: 1, title: "Write note", brief: "Write note.txt", role: "builder", done_means: "note.txt exists", files: ["note.txt"], after: [] }],
      tests: ["note.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("note.txt", `${t.title}\n`)
      t.ship("Write note.txt")
      return json({ done: true, summary: "Wrote note.txt.", checks: [{ what: "cat note.txt", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    judge: () => {
      judgeRound++
      return judgeRound === 1
        ? json({ passed: true, built: "Added note.txt.", look: "Open /notes", evidence: ["note.txt exists"], problems: [] })
        : json({ passed: true, built: "Updated note.txt.", look: "", evidence: ["note.txt updated"], problems: [] })
    },
  }))

  const q2 = c.post(p, { title: "Update notes", goal: "note.txt exists" })
  const push2a = await c.waitFor(q2.id, x => x.state === "push?")
  need(push2a.look === "Open /notes", `Expected look after first pass, got ${JSON.stringify(push2a.look)}`)
  quests.add(push2a, "Also update note.txt once more.")
  const push2b = await c.waitFor(q2.id, x => x.state === "push?" && judgeRound === 2)
  need(push2b.look === undefined, `Expected second pass without look to clear old look, got ${JSON.stringify(push2b.look)}`)
  c.act(push2b, "push")
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
  const done2 = c.store.all("message").find(m => m.id.startsWith(`done-${q2.id}-`))
  need(done2, "Expected done message for q2.")
  const lines2 = done2.text.split("\n")
  need(lines2.length === 2 && lines2[0] === `Quest ${q2.n} is delivered: Updated note.txt.` && lines2[1]!.includes("proven."),
    `Without look, expected 2 lines (built + proofLine), got: ${JSON.stringify(lines2)}`)

  // 3) Direct checks of deliveryMessage: without anything built -> title; single long sentence -> cut at word with ellipsis; asking God within 200 chars.
  const noBuilt = quests.deliveryMessage({ n: 9, title: "Clean up caches", built: "", look: "" }, [])
  need(noBuilt.startsWith("Quest 9 is delivered: Clean up caches\nNot proven:") && noBuilt.split("\n").length === 2,
    `Without built expected title + proofLine, got: ${JSON.stringify(noBuilt)}`)

  const oneLong = quests.deliveryMessage(
    { n: 10, title: "Title", built: "Refactored " + "modules ".repeat(40) + "end", look: "Visit\n/history " + "deep ".repeat(50) },
    [],
    "WorkspaceName",
  )
  const oneLongLines = oneLong.split("\n")
  need(oneLongLines.length === 3 && oneLongLines.every(l => l.length <= 200),
    `Expected 3 lines <= 200 chars per line, got ${oneLongLines.map(l => l.length).join(", ")}`)
  need(oneLongLines[0]!.startsWith("WorkspaceName: Quest 10 is delivered: Refactored ") && oneLongLines[0]!.endsWith("…") && !oneLongLines[0]!.endsWith(" …"),
    `Expected word-cut with ellipsis on line 1, got: ${oneLongLines[0]}`)
  need(oneLongLines[2]!.startsWith("Visit /history ") && oneLongLines[2]!.endsWith("…") && !oneLongLines[2]!.endsWith(" …"),
    `Expected word-cut with ellipsis on line 3, got: ${oneLongLines[2]}`)
})
