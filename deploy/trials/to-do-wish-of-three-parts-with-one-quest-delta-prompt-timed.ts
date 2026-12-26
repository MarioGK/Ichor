/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, habitsMod, todosMod, scenario, passCheck } from "../trial-kit.ts"
import { lookPlan, scoutTask, scoutSays } from "../trial-help.ts"

await scenario("to-do: wish of three parts with one quest, delta prompt, timed wake to quest with original words", async c => {
  const owner = c.store.save("user", { id: "u-todo-2", name: "Alex", email: "alex2@test.invalid", role: "owner", at: 1 })
  const p = c.project({ push: "alone" })
  const HOUR = 3_600_000
  let fakeNow = Date.UTC(2026, 6, 10, 12, 0, 0)
  todosMod.todoClock.now = () => fakeNow
  // Pin workspace default timezone to UTC for deterministic YYYY-MM-DD HH:MM parsing.
  habitsMod.setHabit({ project: p.id, text: "Pin UTC", tz: "UTC", when: { days: [1], at: "08:00" }, on: false }, owner.id, fakeNow)

  const wishText = "First add alpha.txt, second ship the schedule digest at 14:00, and third review the footer copy later."
  const godPrompts: string[] = []
  let godCalls = 0

  c.agent(byRole({
    god: t => {
      godCalls++
      godPrompts.push(t.message)
      const tags = [...t.message.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      if (godCalls === 1) {
        return json({
          reply: "Started alpha.txt and noted the other two parts.",
          asks: false,
          notes: tags.map(id => ({ id, became: "quest" })),
          quests: [{ title: "Add alpha file", goal: "Create alpha.txt", notes: tags }],
          todo: [
            { text: "Ship the schedule digest", when: "2026-07-10 14:00" },
            { text: "Review the footer copy" },
          ],
        })
      }
      if (godCalls === 2 || godCalls === 3) {
        return json({
          reply: `Status ${godCalls}.`,
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
        })
      }
      // Turn 4: timed wake becomes quest 2!
      return json({
        reply: "Started the schedule digest quest.",
        asks: false,
        notes: tags.map(id => ({ id, became: "quest" })),
        quests: [{ title: "Ship schedule digest", goal: "Create digest.txt", notes: tags }],
      })
    },
    leader: t => {
      const isDigest = t.message.includes("Ship schedule digest")
      if (!isDigest) return lookPlan(scoutTask(1, "alpha check"))
      return json({
        summary: "Create digest.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write digest.txt", brief: "Create digest.txt", role: "builder", done_means: "digest.txt exists", files: ["digest.txt"], after: [] }],
        tests: ["digest.txt exists"],
        ask: false,
      })
    },
    scout: scoutSays("Alpha checked.", "Checked alpha."),
    builder: t => {
      t.write("digest.txt", "digest.txt\n")
      t.ship("Add digest.txt")
      return json({ done: true, summary: "Created digest.txt" })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered digest.", evidence: ["digest.txt exists"], problems: [] }),
  }))

  const mWish = god.wish(p, { text: wishText, by: owner.id, at: fakeNow })
  await c.waitUntil("q1 posted", () => c.store.all("quest").find(q => q.project === p.id && q.title === "Add alpha file"))
  const q1 = c.store.all("quest").find(q => q.project === p.id && q.title === "Add alpha file")!
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)

  const open1 = c.store.all("todo").filter(t => t.project === p.id && t.state === "open")
  need(open1.length === 2 && open1.every(t => t.from === mWish.id), `Expected 2 open to-dos from mWish: ${JSON.stringify(open1)}`)
  const tTimed = open1.find(t => t.text === "Ship the schedule digest")!
  const tLater = open1.find(t => t.text === "Review the footer copy")!
  need(tTimed.when && "at" in tTimed.when && tTimed.when.at === fakeNow + 2 * HOUR, `Expected timed at +2h: ${JSON.stringify(tTimed.when)}`)
  need(tLater.when === undefined, `Expected undated second to-do: ${JSON.stringify(tLater.when)}`)

  // Turn 2: next turn's prompt shows both open to-dos with their tags.
  const m2 = god.wish(p, { text: "Quick status?", by: owner.id, at: fakeNow + 1_000 })
  await c.waitUntil("turn 2 done", () => c.store.get("message", m2.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const p2 = godPrompts[1]!
  need(p2.includes(`[${todosMod.todoTag(tTimed.id)}] Ship the schedule digest`) && p2.includes(`[${todosMod.todoTag(tLater.id)}] Review the footer copy`),
    `Turn 2 prompt must show both to-dos with tags:\n${p2}`)

  // Turn 3: later turn without changes does NOT repeat them.
  const m3 = god.wish(p, { text: "Anything else?", by: owner.id, at: fakeNow + 2_000 })
  await c.waitUntil("turn 3 done", () => c.store.get("message", m3.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
  const p3 = godPrompts[2]!
  need(!p3.includes("To-do changes:") && !p3.includes(todosMod.todoTag(tTimed.id)) && !p3.includes(todosMod.todoTag(tLater.id)) && !p3.includes("Ship the schedule digest") && !p3.includes("Review the footer copy"),
    `Turn 3 without to-do changes must not repeat open to-dos:\n${p3}`)

  // Advance controlled clock past 14:00 -> tTimed wakes and becomes quest 2!
  fakeNow += 3 * HOUR
  await c.waitUntil("q2 posted from timed wake", () => c.store.all("quest").find(q => q.project === p.id && q.title === "Ship schedule digest"))
  const q2 = c.store.all("quest").find(q => q.project === p.id && q.title === "Ship schedule digest")!
  const q2Words = (q2.words ?? []).join("\n")
  need(q2.by === owner.id, `q2 must carry original author, got ${q2.by}`)
  need(q2Words.includes(wishText) && q2Words.includes("Ship the schedule digest"),
    `q2 must carry person's original words and to-do text:\n${q2Words}`)
  need(!q2Words.includes("Why now:") && !q2Words.includes("From message:"),
    `q2 must not carry internal wake formatting:\n${q2Words}`)

  const tTimedDuring = c.store.get("todo", tTimed.id)!
  need(tTimedDuring.when && "with" in tTimedDuring.when && tTimedDuring.when.with === q2.id && !tTimedDuring.due,
    `Timed to-do must be tied with q2 once quest is posted: ${JSON.stringify(tTimedDuring)}`)

  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
  await c.waitUntil("tied to-do closes at q2 delivery", () => c.store.get("todo", tTimed.id)?.state === "done")
  const tTimedDone = c.store.get("todo", tTimed.id)!
  need(tTimedDone.closed?.includes(`Quest ${q2.n}`), `Expected quest delivery close reason, got ${tTimedDone.closed}`)
  need(c.store.get("todo", tLater.id)?.state === "open", "Unrelated second to-do must remain open.")
})
