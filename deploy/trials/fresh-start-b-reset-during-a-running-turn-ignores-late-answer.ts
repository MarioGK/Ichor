/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, t3, homeMod, setHomeUrl, readFakeThread, finishFakeThread, makeBareRepo, scenario } from "../trial-kit.ts"

await scenario("fresh start b: reset during a running turn ignores late answer and settles old thread", async c => {
  t3.stopTiming.pollMs = 40
  const homeRepo = makeBareRepo({ "README.md": "# Home\n" })
  setHomeUrl(homeRepo)
  await homeMod.refresh()

  const p = c.project({ push: "alone" })
  let runningThread = ""
  let godCalls = 0
  c.agent(byRole({
    god: t => {
      godCalls++
      if (godCalls === 1) {
        runningThread = t.thread
        // Stay running so reading() watches it.
        return { text: "", status: "running" }
      }
      if (t.thread === runningThread) {
        // STOP message arrives at the old thread.
        return "Stopped."
      }
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      return json({ reply: "Clean fresh reply", notes: tags.map(id => ({ id, became: "answer" })) })
    },
  }))

  const m1 = god.wish(p, { text: "Do something slow before reset" })
  await c.waitUntil("old God turn is reading", () => !!runningThread && !!c.store.get("project", p.id)?.reading?.length)

  // Reset while the turn is running (drop m1 so we can also test late answer makes zero side effects).
  const line = god.startFresh({ project: p.id, after: "", drop: [m1.id] })
  need(!!line, "Fresh start during running turn must succeed.")
  need(!c.store.get("project", p.id)?.god && !c.store.get("project", p.id)?.reading, "Running god and reading must be cleared.")

  // Simulate the old thread finishing with a rich late answer trying EVERY side effect.
  const lateTag = m1.id.slice(-6)
  finishFakeThread(runningThread, json({
    reply: "LATE_ANSWER_MUST_BE_IGNORED",
    notes: [{ id: lateTag, became: "quest" }],
    quests: [{ title: "Late quest", goal: "Must never be posted", notes: [lateTag] }],
    remember: ["LATE_MEMORY_MUST_BE_IGNORED"],
    routines: [{ when: "every monday at 09:00", text: "Late routine" }],
    save: [{ file: "god/INSTRUCTIONS.md", text: "LATE_FILE", why: "late" }],
  }))

  // Wait for old thread to be settled and leaving cleared.
  await c.waitUntil("old running thread settled", () =>
    readFakeThread(runningThread)?.settled === true && !c.store.get("project", p.id)?.leaving?.length)

  // Confirm ZERO side effects from the late answer.
  need(!c.store.all("message").some(m => m.text.includes("LATE_ANSWER_MUST_BE_IGNORED")), "Late answer wrote a reply message.")
  need(c.store.all("quest").filter(q => q.project === p.id).length === 0, "Late answer posted a quest.")
  need(!(c.store.get("project", p.id)?.memory ?? []).some(m => m.text.includes("LATE_MEMORY")), "Late answer wrote memory.")
  need(c.store.all("habit").filter(h => h.project === p.id).length === 0, "Late answer created a routine.")
  need(!c.store.all("message").some(m => m.saved?.length), "Late answer saved a file.")

  // A new message after reset gets a clean fresh turn.
  const m2 = god.wish(c.store.get("project", p.id)!, { text: "After running reset" })
  await c.waitUntil("new turn answered", () => c.store.get("message", m2.id)?.note === "done")
  const freshTurn = c.turns.find(t => t.thread !== runningThread && t.title.startsWith("[GOD]"))
  need(!!freshTurn && !freshTurn.message.includes("Do something slow before reset") && !freshTurn.message.includes("LATE_ANSWER"),
    `Fresh turn leaked pre-line content:\n${freshTurn?.message}`)
})
