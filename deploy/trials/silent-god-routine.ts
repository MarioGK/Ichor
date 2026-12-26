import type { Project } from "../../src/types.ts"
import { god, habitsMod, needsMod, rig, scenario, store, stuckMod, waitsMod } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"

function due(p: Project) {
  store.save("user", { id: "owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const h = habitsMod.setHabit({
    project: p.id, text: "Review yesterday's alerts.", tz: "UTC",
    when: { days: [0, 1, 2, 3, 4, 5, 6], every: 15 },
  }, "owner")
  const [note] = habitsMod.habitsDue(h.next!)
  need(note && note.habit === h.id && note.id === habitsMod.habitMessageId(h.id, h.next!), "Expected one scheduled routine note.")
  return note
}

const needs = () => needsMod.openNeeds({
  projects: store.all("project"), messages: store.all("message"), quests: store.all("quest"), users: store.all("user"),
})
const alerts = () => store.all("message").filter(m => m.asks)

await scenario("silent god: routine ahead of an owner note leaves both visible once", async c => {
  const p = c.project({ models: { ...rig.defaultModels, god: "" } })
  const first = due(p)
  const second = god.wish(p, { by: "owner", text: "Check the release date.", at: first.at + 1 })
  await god.godStep(p)
  await god.godStep(p)
  for (const m of [first, second]) {
    need(alerts().filter(a => a.about === m.id).length === 1, `Expected one model repair request for ${m.id}.`)
    need(store.get("message", m.id)?.note === "open", "Waiting must not consume a note.")
  }
})

await scenario("silent god: routine skips pending and exhausted runs without another wish or alert", async c => {
  const p = c.project()
  const note = due(p)
  const habit = () => store.get("habit", note.habit!)!
  const skip = () => {
    const slot = habit().next!
    need(!habitsMod.habitsDue(slot).length && habit().next! > slot, "Skip only the blocked slot.")
    need(store.all("message").length === 1 && !needs().length, "A skip must create no message or need.")
    return habit().skipped ?? ""
  }
  const pending = skip()
  need(/open/i.test(pending) && !/failed/i.test(pending), pending)
  store.save("message", { ...note, missed: 3, state: "failed" })
  const failed = skip()
  need(/failed/i.test(failed) && /start fresh/i.test(failed), failed)
  god.startFresh({ project: p.id, after: "" })
  const kept = store.get("message", note.id)!
  need(kept.habit === note.habit && kept.text === note.text && kept.missed === 0 && !kept.state, "Retry must keep the routine's identity.")
  need(!habitsMod.habitsDue(habit().next!).length, "The retry still owns the open run.")
  store.save("message", { ...kept, note: "done" })
  need(habitsMod.habitsDue(habit().next!).length === 1 && !habit().skipped, "Resume at the next slot after closure.")
})

await scenario("silent god: routine needs a model once and resumes after owner repair", async c => {
  const p = c.project({ models: { ...rig.defaultModels, god: "" } })
  const note = due(p)
  await god.godStep(p)
  need(alerts().length === 1 && /model/i.test(alerts()[0]!.text), "Missing configuration needs immediate repair.")
  await god.godStep(p)
  need(alerts().length === 1, "Repeated checks must not ask again.")
  c.agent(byRole({ god: json({ reply: "No alerts.", notes: [{ id: note.id.slice(-6), became: "answer" }] }) }))
  store.save("project", { ...store.get("project", p.id)!, models: { ...rig.defaultModels } })
  await c.waitUntil("the original routine finishes", () => store.get("message", note.id)?.note === "done")
  need(!needs().length && c.turns.length === 1, "Repair should clear the need and run once.")
})

await scenario("silent god: routine recovers from a temporary outage without an owner alert", async c => {
  const p = c.project()
  const note = due(p)
  rig.offlineServers = true
  rig.syncServerLoads()
  waitsMod.waitTiming.delayMs = 20
  await god.godStep(p)
  need(store.all("message").length === 1, "Temporary wait was reported immediately.")
  await Bun.sleep(30)
  await god.godStep(p)
  await god.godStep(p)
  need(store.all("message").filter(m => m.from === "god").length === 1, "Expected one delayed explanation.")
  need(!alerts().length && !needs().length, "Temporary wait must not ask the owner.")
  rig.offlineServers = false
  rig.syncServerLoads()
  c.agent(byRole({ god: json({ reply: "All clear.", notes: [{ id: note.id.slice(-6), became: "answer" }] }) }))
  await c.waitUntil("automatic routine recovery", () => store.get("message", note.id)?.note === "done")
  need(c.turns.length === 1 && !alerts().length, "Recovery must run once without an alert.")
})

await scenario("silent god: routine wait leaves a queued repair wake on its own fallback path", async c => {
  const p = c.project()
  const note = due(p)
  const q = store.save("quest", {
    id: store.newId(), n: 1, project: p.id, title: "Repair", goal: "Fix the build", state: "stuck", round: 3, at: Date.now(),
    help: { state: "looking", n: 1, reasons: [], total: 0 },
  })
  const wake = store.save("message", {
    id: stuckMod.wakeNoteId(q.id, 1), project: p.id, from: "you", text: "Private repair context", at: note.at + 1,
    note: "open", wake: { quest: q.id, n: 1 },
  })
  rig.offlineServers = true
  rig.syncServerLoads()
  await god.godStep(p)
  need(store.get("quest", q.id)?.help?.blocked?.ticks === 1, "Wake must count the blocked attempt.")
  need(!alerts().length, "A short outage must not ask for repair.")
  store.save("project", { ...store.get("project", p.id)!, models: { ...p.models, god: "" } })
  await god.godStep(p)
  need(store.get("quest", q.id)?.help?.state === "asked" && store.get("message", wake.id)?.note === "done", "Only the wake should fall back.")
  need(store.get("message", note.id)?.note === "open", "The routine must remain queued.")
  need(!store.all("message").some(m => m.from === "god" && (m.about === wake.id || m.text.includes(wake.text))), "Wake leaked into a note notice.")
})
