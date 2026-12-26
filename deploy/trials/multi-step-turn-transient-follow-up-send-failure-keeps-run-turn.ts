/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync, writeFileSync } from "node:fs"
import { need } from "../trial-root.ts"
import { t3Home, god, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("multi-step turn: transient follow-up send failure keeps run.turn and finishes on retry", async c => {
  const releaseSkill = "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD.\n"
  const homeBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n", "skills/release/SKILL.md": releaseSkill })
  setHomeUrl(homeBare)
  await homeMod.refresh()

  const owner = c.store.save("user", { id: "owner-ms-catch", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const p = c.project({ name: "MsCatchKeepTurn", push: "alone" })
  const harbor = c.project({ name: "MsCatchHarbor", push: "alone" })
  let godCalls = 0
  let failedOnce = false

  c.agent(byRole({
    god: t => {
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      if (t.title.includes("MsCatchHarbor")) {
        return json({ reply: "Got it.", asks: false, notes: [{ id: tag, became: "answer" }] })
      }
      godCalls++
      if (godCalls === 1) {
        return json({
          reply: "Telling Harbor and checking release skill.",
          asks: false,
          notes: [{ id: tag, became: "answer" }],
          tell: [{ god: harbor.name, text: "Webhook payload updates Monday." }],
          read: ["skills/release/SKILL.md"],
        })
      }
      if (!failedOnce) {
        failedOnce = true
        // Roll back FAKE_T3's pre-written turn state so the error simulates a send that failed before T3 accepted it.
        const tf = `${t3Home}/threads/${t.thread}.json`
        const d = JSON.parse(readFileSync(tf, "utf8"))
        d.runCount = 1
        d.status = "completed"
        d.messages.pop()
        writeFileSync(tf, JSON.stringify(d))
        throw new Error("Simulated transient send failure")
      }
      return json({
        reply: "Told Harbor; release tag format is rel-YYYY.MM.DD.",
        asks: false,
        notes: [{ id: tag, became: "answer" }],
      })
    },
  }))

  const note = god.wish(p, { text: `Tell ${harbor.name} about webhooks and check our release tag format.`, by: owner.id })
  // Turn 1 starts.
  await god.godStep(c.store.get("project", p.id)!)
  // Turn 1 completes -> applies tell -> sendFollowUp hits catch branch!
  await god.godStep(c.store.get("project", p.id)!)
  const afterCatch = c.store.get("project", p.id)!
  need(failedOnce, "Expected follow-up send to fail once and enter catch branch.")
  need(!!afterCatch.reading?.length && !!afterCatch.god?.turn?.pending && (afterCatch.god.turn.pending.tries ?? 0) === 1
    && (afterCatch.god.turn.done.tell?.length ?? 0) === 1,
    `Catch branch must keep run.turn, pending follow-up, and reading: ${JSON.stringify(afterCatch.god)}`)

  // Wait for retryAt backoff and let engine finish cleanly.
  await c.waitUntil("follow-up retry after catch finishes", () =>
    c.store.get("message", note.id)?.note === "done" && !c.store.get("project", p.id)?.reading?.length && !!c.store.get("project", p.id)?.god?.ended)

  const harborMsgs = c.store.all("message").filter(m => m.project === harbor.id && m.by === p.id)
  need(harborMsgs.length === 1, `Harbor must receive tell ONCE across catch retry, got ${harborMsgs.length}`)
  await c.waitUntil("MsCatchHarbor finishes reading", () =>
    c.store.get("message", harborMsgs[0]!.id)?.note === "done" && !c.store.get("project", harbor.id)?.reading?.length)
  const replyMsg = c.store.all("message").find(m => m.project === p.id && m.from === "god" && m.id.startsWith(`reply-${note.id}-`))
  need(!!replyMsg && replyMsg.text.includes("rel-YYYY.MM.DD"), `Expected final reply after catch retry: ${JSON.stringify(replyMsg)}`)
  c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now(), reading: undefined })
  c.store.save("project", { ...c.store.get("project", harbor.id)!, archived: Date.now(), reading: undefined })
})
