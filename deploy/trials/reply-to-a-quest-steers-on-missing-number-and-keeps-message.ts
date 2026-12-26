/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, sharedMod, scenario } from "../trial-kit.ts"

await scenario("reply to a quest steers on missing number and keeps message.quest on answer", async c => {
  const p = c.project({ name: "QuestReplyApp", push: "ask" })
  const now = Date.now()
  c.store.save("user", { id: "owner", name: "Mario", email: "owner@example.com", role: "owner", at: now - 50_000 })
  const q = c.store.save("quest", {
    id: "q-reply-target", n: 3, project: p.id, title: "Build sidebar", goal: "Add a clean sidebar",
    state: "paused", before: "planning", round: 1, at: now - 30_000,
  })

  const godPrompts: string[] = []
  c.agent(byRole({
    god: [
      t => {
        godPrompts.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        // Intentionally omit valid quest number (0) -> server must enforce re.quest!
        return json({
          reply: "Added your note to quest 3.", asks: false,
          notes: [{ id: tag, became: "steer", quest: 0 }],
          steer: [], quests: [],
        })
      },
      t => {
        godPrompts.push(t.message)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({
          reply: "It is paused while waiting for you.", asks: false,
          notes: [{ id: tag, became: "answer" }],
          steer: [], quests: [],
        })
      },
    ],
  }))

  const reQ = sharedMod.resolveReply({ id: "owner", owner: true, session: "" }, { quest: q.id }, p.id)!
  const steerNote = god.wish(p, { id: "620000000000000000000001", text: "Keep it narrow on phones.", by: "owner", re: reQ })
  await c.waitUntil("steer note processed", () => c.store.get("message", steerNote.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)

  const updatedQ = c.store.get("quest", q.id)!
  need(updatedQ.words?.some(w => w.includes("Keep it narrow on phones.") && w.includes('[In reply to quest 3 "Build sidebar":')),
    `Steered quest must get words + bracketed quote: ${JSON.stringify(updatedQ.words)}`)
  const closedSteer = c.store.get("message", steerNote.id)!
  need(closedSteer.became?.kind === "steer" && closedSteer.became.quest === q.id && closedSteer.quest === q.id,
    `Steer note must point to quest 3: ${JSON.stringify(closedSteer)}`)
  need(godPrompts[0]!.includes('quest 3 "Build sidebar" (paused:') && godPrompts[0]!.includes("Steer that quest or answer"),
    `God prompt must show quest status and steer instruction.\n${godPrompts[0]}`)

  const ansNote = god.wish(c.store.get("project", p.id)!, { id: "620000000000000000000002", text: "Why is it waiting?", by: "owner", re: reQ })
  await c.waitUntil("answer note processed", () => c.store.get("message", ansNote.id)?.note === "done" && godPrompts.length === 2)
  const closedAns = c.store.get("message", ansNote.id)!
  need(closedAns.became?.kind === "answer" && closedAns.became.quest === undefined && closedAns.quest === q.id,
    `Answered quest reply must keep message.quest without setting became.quest: ${JSON.stringify(closedAns)}`)
})
