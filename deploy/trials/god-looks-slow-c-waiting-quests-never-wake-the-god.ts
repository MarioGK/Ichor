/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, stuckMod, slowMod, syncServerLoads, defaultModels, scenario, world } from "../trial-kit.ts"

await scenario("god looks slow: c waiting quests never wake the god", async c => {
  stuckMod.slowHelp.on = true
  slowMod.slowTiming.lookMs = 10
  for (const k of Object.keys(slowMod.slowTiming.fixedMs) as (keyof typeof slowMod.slowTiming.fixedMs)[]) {
    slowMod.slowTiming.fixedMs[k] = 500
  }
  const p = c.project({ name: "OnlyWaits", push: "alone" })
  const oldAt = Date.now() - 3 * 60 * 60_000
  let godCalled = 0

  c.agent(byRole({
    god: () => {
      godCalled++
      return json({ reply: "Should never be called", fix: { do: "wait" } })
    },
    any: () => ({ text: "", status: "running" }),
  }))

  // 1. Waiting for another quest
  const qBlocker = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "Blocker quest", goal: "g", state: "paused", before: "working", round: 1, at: oldAt,
  })
  const qBehind = c.store.save("quest", {
    id: c.store.newId(), n: 2, project: p.id, title: "Behind another", goal: "g", state: "working", round: 1, at: oldAt,
    behind: [qBlocker.n], events: [{ at: oldAt, what: "waits", cause: "quest", why: "Waits for quest 1" }],
  })

  // 2. Waiting for a free server (fullServers)
  world.fullServers = true
  syncServerLoads()
  const qRoom = c.store.save("quest", {
    id: c.store.newId(), n: 3, project: p.id, title: "Waits for server", goal: "g", state: "planning", round: 1, at: oldAt,
    events: [{ at: oldAt, what: "waits", cause: "room", why: "All servers are full." }],
  })

  // 3. Waiting for owner in asking
  const qAsking = c.store.save("quest", {
    id: c.store.newId(), n: 4, project: p.id, title: "Asking plan", goal: "g", state: "asking", round: 1, at: oldAt,
    plan: { summary: "Plan", tests: ["ok"], risks: [], assumed: [] },
    events: [{ at: oldAt, what: "planned" }],
  })

  // 4. Paused quest with an old running task
  const qPaused = c.store.save("quest", {
    id: c.store.newId(), n: 5, project: p.id, title: "Paused quest", goal: "g", state: "paused", before: "working", round: 1, at: oldAt,
    events: [{ at: oldAt, what: "paused" }],
  })
  c.store.save("task", {
    id: `${qPaused.id}-1`, quest: qPaused.id, n: 1, title: "Paused build", brief: "b", role: "builder", after: [], state: "running", tries: 1,
    run: { server: "alpha", thread: "thr-paused", link: "t3://p", model: defaultModels.party, started: oldAt },
  })

  for (let i = 0; i < 6; i++) {
    quests.tick()
    await Bun.sleep(25)
  }

  const wakeNotes = c.store.all("message").filter(m => !!m.wake)
  const fixMsgs = c.store.all("message").filter(m => m.id.startsWith("fix-"))
  need(wakeNotes.length === 0, `Waiting/asking/paused quests must create 0 wake notes, got ${wakeNotes.length}: ${JSON.stringify(wakeNotes)}`)
  need(fixMsgs.length === 0, `Waiting/asking/paused quests must create 0 chat lines, got ${fixMsgs.length}`)
  need(godCalled === 0, `God must not be woken for waiting quests, called ${godCalled} times`)
  for (const q of [qBlocker, qBehind, qRoom, qAsking, qPaused]) {
    need(!c.store.get("quest", q.id)?.help?.case, `Quest ${q.n} must not have help.case`)
  }
})
