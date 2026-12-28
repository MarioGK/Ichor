/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, quests, todosMod, scenario } from "../trial-kit.ts"

await scenario("to-do: undated item older than three days is asked once and kept forever; ended items vanish after a week", async c => {
  const owner = c.store.save("user", { id: "u-todo-8", name: "Alex", email: "alex8@test.invalid", role: "owner", at: 1 })
  const p = c.project({ push: "alone" })
  const DAY = 86_400_000
  const HOUR = 3_600_000
  let fakeNow = Date.UTC(2026, 8, 1, 9, 0, 0)
  todosMod.todoClock.now = () => fakeNow

  let godCalls = 0
  const oldWakePrompts: string[] = []
  c.agent(byRole({
    god: t => {
      godCalls++
      const tags = [...t.message.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      if (godCalls === 1) {
        return json({
          reply: "Added both items.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          todo: [
            { text: "Review legacy config" },
            { text: "Send welcome packet" },
          ],
        })
      }
      if (godCalls === 2) {
        const endId = c.store.all("todo").find(x => x.project === p.id && x.text === "Send welcome packet")!.id
        return json({
          reply: "Finished welcome packet.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          todo: [{ id: todosMod.todoTag(endId), do: "done", why: "Confirmed by owner" }],
        })
      }
      // Wake for 3-day undated item -> keep!
      oldWakePrompts.push(t.message)
      const oldId = c.store.all("todo").find(x => x.project === p.id && x.text === "Review legacy config")!.id
      return json({
        reply: "Keeping legacy config review on the list.",
        asks: false,
        notes: tags.map(id => ({ id, became: "answer" })),
        todo: [{ id: todosMod.todoTag(oldId), do: "keep" }],
      })
    },
  }))

  const m1 = god.wish(p, { text: "Track legacy config and welcome packet.", by: owner.id, at: fakeNow })
  await c.waitUntil("turn 1 done", () => c.store.get("message", m1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const m2 = god.wish(p, { text: "Mark Send welcome packet done.", by: owner.id, at: fakeNow + 1_000 })
  await c.waitUntil("turn 2 done", () => c.store.get("message", m2.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)

  const tOld = c.store.all("todo").find(x => x.project === p.id && x.text === "Review legacy config")!
  const tEnd = c.store.all("todo").find(x => x.project === p.id && x.text === "Send welcome packet")!
  need(tOld.state === "open" && tOld.when === undefined, "tOld must be open without a date.")
  need(tEnd.state === "done", "tEnd must be done.")

  // Just before 3 days -> NOT asked yet.
  fakeNow += 3 * DAY - HOUR
  for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(20) }
  const wakesBeforeThreeDays = oldWakePrompts.length
  need(wakesBeforeThreeDays === 0 && !c.store.get("todo", tOld.id)?.due, "Must not ask before 3 days.")

  // Past 3 days -> asked ONCE, God says "keep", stays open with asked set!
  fakeNow += 2 * HOUR
  await c.waitUntil("3-day old wake answered", () => oldWakePrompts.length === 1 && !c.store.get("todo", tOld.id)?.due && !!c.store.get("project", p.id)?.god?.ended)
  const kept = c.store.get("todo", tOld.id)!
  need(kept.state === "open" && kept.asked !== undefined && kept.when === undefined,
    `Keep must leave undated to-do open with asked set: ${JSON.stringify(kept)}`)
  need(oldWakePrompts[0]!.includes("open for 3 days without a date"), `Unexpected old-wake prompt:\n${oldWakePrompts[0]}`)

  // At 6 days 23 hours: tOld is NOT asked again, and tEnd is STILL kept under Done!
  fakeNow = Date.UTC(2026, 8, 1, 9, 0, 0) + 7 * DAY - HOUR
  for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(20) }
  need((oldWakePrompts.length as number) === 1 && c.store.all("message").filter(m => m.todo?.id === tOld.id).length === 1,
    "Kept undated to-do must never be asked again before 7 days.")
  need(!!c.store.get("todo", tEnd.id), "Ended to-do must remain under Done until a full week has passed.")

  // Past 7 days (and past 10 days): tEnd is GONE, and tOld is STILL open and NEVER asked again!
  fakeNow = Date.UTC(2026, 8, 1, 9, 0, 0) + 7 * DAY + HOUR
  for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(20) }
  need(c.store.get("todo", tEnd.id) === undefined, "Ended to-do must be removed after a week.")
  fakeNow = Date.UTC(2026, 8, 1, 9, 0, 0) + 12 * DAY
  for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(20) }
  need(c.store.get("todo", tOld.id)?.state === "open" && (oldWakePrompts.length as number) === 1 && c.store.all("message").filter(m => m.todo?.id === tOld.id).length === 1,
    "Kept undated to-do must stay open and never be asked a second time.")
})
