/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, quests, todosMod, scenario, deployDir } from "../trial-kit.ts"

await scenario("to-do: owner adds, changes, moves to top and ticks through setOwnerTodo without starting a turn", async c => {
  const owner = c.store.save("user", { id: "u-todo-7", name: "Alex", email: "alex7@test.invalid", role: "owner", at: 1 })
  const p = c.project({ push: "alone" })
  const mainSrc = readFileSync(join(deployDir, "../src/orders/todo.ts"), "utf8")
  const { ORDERS } = await import("../../src/rights.ts")
  need(mainSrc.includes("todo(x) { setOwnerTodo(x) }") && ORDERS.todo.who === "owner",
    "src/orders/todo.ts must route owner 'todo' order to setOwnerTodo and src/rights.ts must keep it owner-only.")

  let fakeNow = Date.UTC(2026, 7, 1, 10, 0, 0)
  todosMod.todoClock.now = () => fakeNow
  const godPrompts: string[] = []
  c.agent(byRole({
    god: t => {
      godPrompts.push(t.message)
      const tags = [...t.message.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      return json({ reply: "Got it.", asks: false, notes: tags.map(id => ({ id, became: "answer" })) })
    },
  }))

  // Initial ordinary turn so God thread exists.
  const m0 = god.wish(p, { text: "Hello God.", by: owner.id, at: fakeNow })
  await c.waitUntil("initial turn done", () => c.store.get("message", m0.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  need(godPrompts.length === 1, "Expected 1 initial turn.")

  // Owner adds, changes, moves to top, and ticks a to-do whose wake note is still open.
  const t1 = todosMod.setOwnerTodo({ project: p.id, text: "First owner item" }, fakeNow + 1_000)
  const t2 = todosMod.setOwnerTodo({ project: p.id, text: "Second owner item" }, fakeNow + 2_000)
  todosMod.setOwnerTodo({ id: t1.id, text: "Renamed owner item" }, fakeNow + 3_000)
  const t2Top = todosMod.setOwnerTodo({ id: t2.id, top: true }, fakeNow + 4_000)
  need(t2Top.order < c.store.get("todo", t1.id)!.order, "Moving to top must place t2 before t1.")

  const t3 = todosMod.setOwnerTodo({ project: p.id, text: "Due owner item", when: { at: fakeNow + 60_000 } }, fakeNow + 5_000)
  fakeNow += 120_000
  const wakes = todosMod.todosDue(fakeNow)
  need(wakes.length === 1 && wakes[0]!.todo?.id === t3.id && c.store.get("message", wakes[0]!.id)?.note === "open",
    "Expected open wake note for t3 before owner ticks it.")
  todosMod.setOwnerTodo({ id: t3.id, state: "done" }, fakeNow + 1_000)
  need(c.store.get("todo", t3.id)?.state === "done", "t3 must be marked done.")
  need(c.store.get("message", wakes[0]!.id)?.note === "done", "Ticking a due to-do must close its open wake note.")

  // Pump engine ticks: NO turn may start by itself!
  for (let i = 0; i < 6; i++) { quests.tick(); await Bun.sleep(25) }
  need(godPrompts.length === 1, `Owner to-do actions must not start a turn by themselves, got ${godPrompts.length} turns`)

  // Next ordinary turn hears all owner changes ONCE.
  const m1 = god.wish(p, { text: "Ordinary turn 1.", by: owner.id, at: fakeNow + 2_000 })
  await c.waitUntil("ordinary turn 1 done", () => c.store.get("message", m1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const p1 = godPrompts[1]!
  need(p1.includes('Owner renamed "First owner item" to "Renamed owner item"')
    && p1.includes('Owner moved to top: "Second owner item"')
    && p1.includes('Owner marked done: "Due owner item"'),
    `Next ordinary turn must hear all owner changes:\n${p1}`)

  // Subsequent ordinary turn must NOT repeat them.
  const m2 = god.wish(p, { text: "Ordinary turn 2.", by: owner.id, at: fakeNow + 3_000 })
  await c.waitUntil("ordinary turn 2 done", () => c.store.get("message", m2.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const p2 = godPrompts[2]!
  need(!p2.includes("To-do updates:") && !p2.includes("Owner renamed") && !p2.includes("Owner moved to top") && !p2.includes("Owner marked done"),
    `Owner changes must be told only once:\n${p2}`)
})
