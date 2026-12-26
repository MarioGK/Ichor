/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, quests, scenario } from "../trial-kit.ts"

await scenario("to-do: stopped quest brings tied to-do and promise back to the God once each", async c => {
  const owner = c.store.save("user", { id: "u-todo-3", name: "Alex", email: "alex3@test.invalid", role: "owner", at: 1 })
  const p = c.project({ push: "alone" })
  let godCalls = 0
  const wakePrompts: string[] = []

  c.agent(byRole({
    god: t => {
      godCalls++
      const openSection = t.message.split("Open notes (handle every one):")[1] ?? t.message
      const tags = [...openSection.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      if (godCalls === 1) {
        return json({
          reply: "Started billing rollout and tracked both items.",
          asks: false,
          notes: tags.map(id => ({ id, became: "quest" })),
          quests: [{ title: "Roll out billing", goal: "Create billing.txt", notes: tags }],
          todo: [
            { text: "Track billing rollout", when: "with Roll out billing" },
            { text: "Announce billing live", when: "after Roll out billing" },
          ],
        })
      }
      wakePrompts.push(t.message)
      // Drop the woken to-do cleanly in each wake turn.
      const tdTag = openSection.match(/To-do \[([0-9a-f]{6})\]:/)?.[1]
      return json({
        reply: "Noted that the quest was stopped.",
        asks: false,
        notes: tags.map(id => ({ id, became: "answer" })),
        ...(tdTag ? { todo: [{ id: tdTag, do: "drop", why: "Quest stopped" }] } : {}),
      })
    },
    leader: json({
      summary: "Create billing.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write billing.txt", brief: "Create billing.txt", role: "builder", done_means: "billing.txt exists", files: ["billing.txt"], after: [] }],
      tests: ["billing.txt exists"],
      ask: true,
    }),
  }))

  god.wish(p, { text: "Roll out billing, track it, and announce when live.", by: owner.id })
  await c.waitUntil("q1 planned and open (asking)", () => c.store.all("quest").find(q => q.project === p.id && q.title === "Roll out billing" && q.state === "asking"))
  const q1 = c.store.all("quest").find(q => q.project === p.id && q.title === "Roll out billing")!
  const tWith = c.store.all("todo").find(t => t.project === p.id && t.text === "Track billing rollout")!
  const tAfter = c.store.all("todo").find(t => t.project === p.id && t.text === "Announce billing live")!
  need(tWith?.when && "with" in tWith.when && tWith.when.with === q1.id, "tWith must be tied with q1.")
  need(tAfter?.when && "after" in tAfter.when && tAfter.when.after === q1.id, "tAfter must be after q1.")

  for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(20) }
  const wakesBeforeStop = wakePrompts.length
  need(wakesBeforeStop === 0, "Neither to-do may wake while quest is still open.")

  c.act(c.store.get("quest", q1.id)!, "stop")
  await c.waitFor(q1.id, x => x.state === "stopped" && !!x.cleaned)
  await c.waitUntil("both stopped wakes answered", () =>
    c.store.all("message").filter(m => m.project === p.id && m.todo).length === 2
    && c.store.all("message").filter(m => m.project === p.id && m.todo).every(m => m.note === "done")
    && !!c.store.get("project", p.id)?.god?.ended)

  // Pump extra ticks to ensure neither wakes a second time.
  for (let i = 0; i < 6; i++) { quests.tick(); await Bun.sleep(25) }

  need((wakePrompts.length as number) === 2, `Expected 2 wake turns (once each for tied and promise), got ${wakePrompts.length}`)
  need(c.store.get("todo", tWith.id)?.state === "dropped" && c.store.get("todo", tAfter.id)?.state === "dropped",
    `Both stopped to-dos must be dropped: with=${c.store.get("todo", tWith.id)?.state} after=${c.store.get("todo", tAfter.id)?.state}`)
  const wakeNotes = c.store.all("message").filter(m => m.project === p.id && m.todo)
  need(wakeNotes.length === 2 && wakeNotes.every(w => w.todo?.why === "stopped" && w.note === "done"),
    `Expected 2 closed stopped wake notes: ${JSON.stringify(wakeNotes)}`)
  const sawWith = wakePrompts.filter(m => {
    const open = m.split("Open notes (handle every one):")[1] ?? ""
    return open.includes("Track billing rollout") && !open.includes("Announce billing live") && open.includes(`quest ${q1.n} ("Roll out billing") was stopped`)
  })
  const sawAfter = wakePrompts.filter(m => {
    const open = m.split("Open notes (handle every one):")[1] ?? ""
    return open.includes("Announce billing live") && !open.includes("Track billing rollout") && open.includes(`quest ${q1.n} ("Roll out billing") was stopped`)
  })
  need(sawWith.length === 1 && sawAfter.length === 1,
    `Each to-do must wake alone once saying quest was stopped (with=${sawWith.length}, after=${sawAfter.length}):\n${wakePrompts.join("\n---\n")}`)
})
