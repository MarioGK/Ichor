/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, prompts, scenario } from "../trial-kit.ts"

await scenario("God prompts show built for delivered, push? and going quests, and plan.summary only for asking", async c => {
  const p = c.project({ name: "GodBuilt", push: "alone", live: "https://live.example.invalid/version" })
  c.probe.running = async () => ({ commit: "0000000" })
  const now = Date.now()
  const plan = (summary: string) => ({ summary, tests: [], risks: [], assumed: [] })
  c.store.save("quest", { id: c.store.newId(), n: 1, project: p.id, title: "Button", goal: "Add red button", state: "delivered", round: 1, at: now, ended: now, closed: true, cleaned: true, built: "Added the red button to the header.", plan: plan("PLAN_DELIVERED_MUST_NOT_APPEAR") })
  c.store.save("quest", { id: c.store.newId(), n: 2, project: p.id, title: "Legacy", goal: "Delivered earlier", state: "delivered", round: 1, at: now, ended: now, closed: true, cleaned: true, plan: plan("PLAN_LEGACY_MUST_NOT_APPEAR") })
  const q3 = c.store.save("quest", { id: c.store.newId(), n: 3, project: p.id, title: "Ready", goal: "Wait for push", state: "push?", round: 1, at: now, built: "Built the push-ready export.", plan: plan("PLAN_PUSH_MUST_NOT_APPEAR") })
  const q4 = c.store.save("quest", { id: c.store.newId(), n: 4, project: p.id, title: "Deploying", goal: "Go live", state: "going", round: 1, at: now, pushed: now, commit: c.mainCommit(p), built: "Built the live banner.", plan: plan("PLAN_GOING_MUST_NOT_APPEAR") })
  c.store.save("quest", { id: c.store.newId(), n: 5, project: p.id, title: "Proposal", goal: "Wait for go", state: "asking", round: 1, at: now, plan: plan("Plan for the asking quest.") })
  c.store.save("quest", { id: c.store.newId(), n: 6, project: p.id, title: "Ready old", goal: "Wait for push without built", state: "push?", round: 1, at: now, plan: plan("PLAN_PUSH_OLD_MUST_NOT_APPEAR") })

  const seen: { thread: string; turn: number; message: string }[] = []
  c.agent(byRole({
    god: [
      t => {
        seen.push({ thread: t.thread, turn: t.turn, message: t.message })
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "Turn 1 answer.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
      },
      t => {
        seen.push({ thread: t.thread, turn: t.turn, message: t.message })
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "Turn 2 answer.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
      },
    ],
  }))

  const note1 = god.wish(p, { text: "What was built in quest 1?" })
  await c.waitUntil("first God turn finishes", () => {
    const m = c.store.get("message", note1.id)
    const proj = c.store.get("project", p.id)
    return m?.note === "done" && !!proj?.god?.ended
  })

  // Change Q3 (still push?, updated built) and Q4 (delivered with built); leave Q1, Q2, Q5, Q6 untouched.
  c.store.save("quest", { ...c.store.get("quest", q3.id)!, built: "Built the improved push-ready export." })
  c.store.save("quest", { ...c.store.get("quest", q4.id)!, state: "delivered", why: undefined, ended: Date.now(), closed: true, cleaned: true, built: "Live banner is now delivered." })

  const note2 = god.wish(p, { text: "And what changed on the board?" })
  await c.waitUntil("second God turn finishes", () => {
    const m = c.store.get("message", note2.id)
    const proj = c.store.get("project", p.id)
    return m?.note === "done" && !!proj?.god?.ended && seen.length === 2
  })

  need(seen.length === 2, `Expected 2 God turns, saw ${seen.length}.`)
  const [first, second] = seen
  need(first!.turn === 1 && first!.message.includes('Workspace "GodBuilt"'), `Expected first turn to use prompts.god, got: ${first!.message.slice(0, 200)}`)
  need(second!.thread === first!.thread && second!.turn === 2 && second!.message.startsWith("New notes."),
    `Expected second turn to reuse thread via prompts.godOn, got thread=${second!.thread} turn=${second!.turn} head=${second!.message.slice(0, 120)}`)

  // Turn 1 sends every quest with status sentence, built / asking plan.summary, and proofLine() on delivered/going/push?/judging.
  const msg1 = first!.message
  need(msg1.includes(prompts.QUEST_PROOF_RULE), `prompts.god must include QUEST_PROOF_RULE beside quests.\n${msg1}`)
  need(msg1.includes("\n1. Button: delivered (This quest is live.) — Added the red button to the header. — Not proven: no proof checks were planned.\n"), `prompts.god: delivered quest must show status sentence, built and proofLine.\n${msg1}`)
  need(!msg1.includes("PLAN_DELIVERED_MUST_NOT_APPEAR"), `prompts.god: delivered quest must not show plan.summary.\n${msg1}`)
  need(msg1.includes("\n2. Legacy: delivered (This quest is live.) — Not proven: no proof checks were planned.\n"), `prompts.god: delivered quest without built must show status sentence and proofLine.\n${msg1}`)
  need(!msg1.includes("PLAN_LEGACY_MUST_NOT_APPEAR"), `prompts.god: legacy delivered quest must not show plan.summary.\n${msg1}`)
  need(msg1.includes("\n3. Ready: push? (The Angel passed this quest and it is ready. Check the proof and press Put it live.) — Built the push-ready export. — Not proven: no proof checks were planned.\n"), `prompts.god: push? quest must show status sentence, built and proofLine.\n${msg1}`)
  need(!msg1.includes("PLAN_PUSH_MUST_NOT_APPEAR"), `prompts.god: push? quest must not show plan.summary.\n${msg1}`)
  need(msg1.includes("\n4. Deploying: going (The work is added and the live site is updating. It will be marked delivered once the update is live.) — Built the live banner. — Not proven: no proof checks were planned.\n"), `prompts.god: going quest must show status sentence, built and proofLine.\n${msg1}`)
  need(!msg1.includes("live.example.invalid") && !msg1.includes("0000000"), `prompts.god: going quest must not leak raw why to God.\n${msg1}`)
  need(!msg1.includes("PLAN_GOING_MUST_NOT_APPEAR"), `prompts.god: going quest must not show plan.summary.\n${msg1}`)
  need(msg1.includes("\n5. Proposal: asking (The plan is ready for your review. Read the plan and press Go.) — Plan for the asking quest.\n"), `prompts.god: asking quest must show status sentence and keep plan.summary.\n${msg1}`)
  need(msg1.includes("\n6. Ready old: push? (The Angel passed this quest and it is ready. Check the proof and press Put it live.) — Not proven: no proof checks were planned.\n"), `prompts.god: push? quest without built must show status sentence and proofLine.\n${msg1}`)
  need(!msg1.includes("PLAN_PUSH_OLD_MUST_NOT_APPEAR"), `prompts.god: push? quest without built must not show plan.summary.\n${msg1}`)

  // Turn 2 sends ONLY the changed quests (Q3 and Q4) with status sentence, built and proofLine, and does NOT resend unchanged quests (Q1, Q2, Q5, Q6).
  const msg2 = second!.message
  need(msg2.includes(prompts.QUEST_PROOF_RULE), `prompts.godOn must include QUEST_PROOF_RULE beside changed quests.\n${msg2}`)
  need(msg2.includes("\n3. Ready: push? (The Angel passed this quest and it is ready. Check the proof and press Put it live.) — Built the improved push-ready export. — Not proven: no proof checks were planned.\n"), `prompts.godOn: changed push? quest must show status sentence, updated built and proofLine.\n${msg2}`)
  need(msg2.includes("\n4. Deploying: delivered (This quest is live.) — Live banner is now delivered. — Not proven: no proof checks were planned.\n"), `prompts.godOn: changed delivered quest must show status sentence, built and proofLine.\n${msg2}`)
  need(!msg2.includes("live.example.invalid") && !msg2.includes("0000000"), `prompts.godOn: must not leak raw why to God.\n${msg2}`)
  need(!msg2.includes("PLAN_PUSH_MUST_NOT_APPEAR") && !msg2.includes("PLAN_GOING_MUST_NOT_APPEAR"), `prompts.godOn must not show plan.summary for push?/delivered.\n${msg2}`)
  need(!msg2.includes("1. Button:") && !msg2.includes("2. Legacy:") && !msg2.includes("5. Proposal:") && !msg2.includes("6. Ready old:"),
    `prompts.godOn must not resend unchanged quests:\n${msg2}`)
})
