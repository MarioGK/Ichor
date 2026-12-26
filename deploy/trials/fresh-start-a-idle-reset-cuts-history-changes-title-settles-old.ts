/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole, type RecordedTurn } from "../trial-t3.ts"
import { god, quests, t3, refuseSettle, readFakeThread, scenario } from "../trial-kit.ts"

// --- Fresh start scenarios a to h ---

await scenario("fresh start a: idle reset cuts history, changes title, settles old thread and ignores double press", async c => {
  t3.stopTiming.pollMs = 40
  god.freshTiming.retryMs = 60
  god.freshTiming.giveUpMs = 5_000
  const p = c.project({ push: "alone" })
  const godTurns: RecordedTurn[] = []
  c.agent(byRole({
    god: t => {
      godTurns.push(t)
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      return json({
        reply: godTurns.length === 1 ? "OLD_GOD_REPLY_SECRET" : "FRESH_GOD_REPLY_OK",
        notes: tags.map(id => ({ id, became: "answer" })),
      })
    },
  }))

  const m1 = god.wish(p, { text: "OLD_OWNER_MESSAGE_SECRET" })
  await c.waitUntil("first God turn answered", () => c.store.get("message", m1.id)?.note === "done" && c.store.get("project", p.id)?.god?.ended)
  const oldRun = c.store.get("project", p.id)!.god!
  need(godTurns.length === 1 && godTurns[0]!.title === `[GOD] ${p.name}`, `Unexpected initial God title: ${godTurns[0]?.title}`)

  // Refuse settle once to verify 10-min retry (shortened via freshTiming.retryMs) keeps it in leaving then succeeds.
  refuseSettle(oldRun.thread, 1, "Busy settling")

  // Double press with the same `after` makes exactly one fresh start.
  const line1 = god.startFresh({ project: p.id, after: "" })
  const line2 = god.startFresh({ project: p.id, after: "" })
  need(!!line1 && line2 === undefined, `Double press must make one fresh start, got line1=${JSON.stringify(line1)} line2=${JSON.stringify(line2)}`)
  need(c.store.get("project", p.id)?.fresh?.length === 1, "Project.fresh must have 1 entry.")
  need(c.store.get("project", p.id)?.leaving?.some(r => r.thread === oldRun.thread), "Old thread must be in leaving.")

  // Wait for retry to settle old thread and remove it from leaving.
  await c.waitUntil("old thread settled and removed from leaving", () =>
    readFakeThread(oldRun.thread)?.settled === true && !c.store.get("project", p.id)?.leaving?.length)

  // Give-up after a day drops an expired leaving entry without hanging forever.
  const expiredRun = { server: "alpha", thread: "thr-expired", link: "t3://trial/expired", model: p.models.god, started: Date.now() - 10_000, ended: Date.now() - 10_000 }
  c.store.save("project", { ...c.store.get("project", p.id)!, leaving: [expiredRun] })
  await c.waitUntil("expired leaving run given up", () => !c.store.get("project", p.id)?.leaving?.length)

  // Write a post-line Ichor/quest notice and a new owner message; the fresh God sees post-line notice and NOTHING from before the line.
  quests.tellChat("post-fresh-notice", p.id, "POST_LINE_QUEST_UPDATE")
  const m2 = god.wish(c.store.get("project", p.id)!, { text: "FRESH_OWNER_MESSAGE" })
  await c.waitUntil("fresh God turn answered", () => c.store.get("message", m2.id)?.note === "done" && c.store.get("project", p.id)?.god?.ended)

  const turnCount = Number(godTurns.length)
  need(turnCount === 2, `Expected 2 God turns, saw ${turnCount}.`)
  const second = godTurns[1]!
  need(second.thread !== oldRun.thread, "Fresh start must create a new thread.")
  need(second.title.startsWith("[GOD] ") && second.title.endsWith(` #${line1!.id.slice(-6)}`) && second.title !== godTurns[0]!.title,
    `Fresh God title must differ and keep [GOD] prefix: ${second.title}`)
  need(!second.message.includes("OLD_OWNER_MESSAGE_SECRET") && !second.message.includes("OLD_GOD_REPLY_SECRET"),
    `Recorded first message of fresh thread leaked pre-line history:\n${second.message}`)
  need(second.message.includes("POST_LINE_QUEST_UPDATE") && second.message.includes("FRESH_OWNER_MESSAGE"),
    `Recorded first message of fresh thread missed post-line content:\n${second.message}`)
})
