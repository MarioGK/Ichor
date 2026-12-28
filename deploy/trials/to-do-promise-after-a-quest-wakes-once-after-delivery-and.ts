/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, quests, todosMod, todowordsMod, scenario, passCheck } from "../trial-kit.ts"

// --- To-do list scenarios (run with: bun run trial to-do) ---

await scenario("to-do: promise after a quest wakes once after delivery and closes under Done", async c => {
  const owner = c.store.save("user", { id: "u-todo-1", name: "Alex", email: "alex1@test.invalid", role: "owner", at: 1 })
  const p = c.project({ push: "alone" })
  const wakePrompts: string[] = []
  let godCalls = 0
  let checkedBeforeDelivery = 0

  const assertNoWakeYet = () => {
    const td = c.store.all("todo").find(t => t.project === p.id && t.text === "Remind me to send the schedules")
    need(td && td.state === "open" && !td.due, `To-do must stay open and not due before delivery: ${JSON.stringify(td)}`)
    need(godCalls === 1 && wakePrompts.length === 0, `No wake may happen before delivery (godCalls=${godCalls}, wakes=${wakePrompts.length})`)
    need(!c.store.all("message").some(m => m.project === p.id && m.todo?.id === td.id), "No wake note may exist before delivery.")
    checkedBeforeDelivery++
  }

  c.agent(byRole({
    god: t => {
      godCalls++
      const openSection = t.message.split("Open notes (handle every one):")[1] ?? t.message
      const tags = [...openSection.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      if (godCalls === 1) {
        return json({
          reply: "Starting dark mode and will remind you to send the schedules once it is live.",
          asks: false,
          notes: tags.map(id => ({ id, became: "quest" })),
          quests: [{ title: "Add dark mode", goal: "Create dark.txt", notes: tags }],
          todo: [{ text: "Remind me to send the schedules", when: "after Add dark mode" }],
        })
      }
      wakePrompts.push(t.message)
      return json({
        reply: "Reminder: Send the schedules.",
        asks: false,
        notes: tags.map(id => ({ id, became: "answer" })),
      })
    },
    leader: () => {
      assertNoWakeYet()
      return json({
        summary: "Create dark.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write dark.txt", brief: "Create dark.txt", role: "builder", done_means: "dark.txt exists", files: ["dark.txt"], after: [] }],
        tests: ["dark.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      assertNoWakeYet()
      t.write("dark.txt", "dark\n")
      t.ship("Add dark.txt")
      return json({ done: true, summary: "Created dark.txt" })
    },
    check: passCheck,
    judge: () => {
      assertNoWakeYet()
      return json({ passed: true, built: "Added dark.txt.", evidence: ["dark.txt exists"], problems: [] })
    },
  }))

  const mWish = god.wish(p, { text: "Add dark mode, and remind me to send the schedules once it is live.", by: owner.id })
  await c.waitUntil("q1 posted", () => c.store.all("quest").find(q => q.project === p.id && q.title === "Add dark mode"))
  const q1 = c.store.all("quest").find(q => q.project === p.id && q.title === "Add dark mode")!
  const td = c.store.all("todo").find(t => t.project === p.id && t.text === "Remind me to send the schedules")!
  need(td && td.when && "after" in td.when && td.when.after === q1.id,
    `To-do must point after q1 by title: ${JSON.stringify(td)}`)
  need(td.from === mWish.id, `To-do must record originating message id: ${JSON.stringify(td)}`)

  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
  need(checkedBeforeDelivery >= 3, `Expected pre-delivery checks during leader, builder, and judge, got ${checkedBeforeDelivery}`)
  await c.waitUntil("to-do woken and closed under Done", () =>
    c.store.get("todo", td.id)?.state === "done" && !!c.store.get("project", p.id)?.god?.ended)

  // Pump more ticks to confirm no second wake occurs.
  for (let i = 0; i < 6; i++) { quests.tick(); await Bun.sleep(25) }

  const wakeNotes = c.store.all("message").filter(m => m.project === p.id && m.todo?.id === td.id)
  need(wakeNotes.length === 1 && wakeNotes[0]!.note === "done" && wakeNotes[0]!.todo?.why === "live",
    `Expected exactly 1 closed live wake note, got ${JSON.stringify(wakeNotes)}`)
  need(wakePrompts.length === 1 && godCalls === 2, `Expected exactly 1 wake turn (2 God calls total), got wakes=${wakePrompts.length}, calls=${godCalls}`)
  const openSection = wakePrompts[0]!.split("Open notes (handle every one):")[1] ?? ""
  const openNoteLines = openSection.trim().split("\n").filter(l => /^\[[0-9a-f]{6}\]/.test(l))
  need(openNoteLines.length === 1 && openSection.includes(`To-do [${todosMod.todoTag(td.id)}]: Remind me to send the schedules`) && openSection.includes(`quest ${q1.n} ("Add dark mode") is live`),
    `Wake turn note must hold exactly that to-do:\n${openSection}`)

  const allTodos = c.store.all("todo").filter(t => t.project === p.id)
  need(todowordsMod.openTodos(allTodos).length === 0 && todowordsMod.doneTodos(allTodos).some(t => t.id === td.id),
    `To-do must be under Done and not Open: ${JSON.stringify(allTodos)}`)
})
