/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, t3, homeMod, setHomeUrl, readFakeThread, makeBareRepo, scenario } from "../trial-kit.ts"

await scenario("fresh start h: archived places refuse fresh start and late follow-up turn is ignored", async c => {
  t3.stopTiming.pollMs = 40
  const homeRepo = makeBareRepo({ "god/INSTRUCTIONS.md": "Secret folder note for follow-up.\n" })
  setHomeUrl(homeRepo)
  await homeMod.refresh()

  // 1. An archived workspace refuses a fresh start with the usual sentence.
  const pArch = c.project({ archived: Date.now() })
  let projErr = ""
  try { god.startFresh({ project: pArch.id, after: "" }) } catch (e) { projErr = e instanceof Error ? e.message : String(e) }
  need(projErr === "This workspace is archived. Bring it back first.", `Wrong archived workspace error: ${projErr}`)

  // 2. Quest-11 follow-up turn (read) interrupted by startFresh: late follow-up answer is ignored and turns are cleared.
  const p = c.project({ push: "alone" })
  let releaseFollowUp!: () => void
  const followGate = new Promise<void>(r => { releaseFollowUp = r })
  let followReached!: () => void
  const followStarted = new Promise<void>(r => { followReached = r })
  let oldThread = ""
  let stepNum = 0

  c.agent(byRole({
    god: async t => {
      stepNum++
      if (stepNum === 1) {
        oldThread = t.thread
        // Ask for a folder read -> triggers sendFollowUp in reading()!
        return json({ read: ["god/INSTRUCTIONS.md"] })
      }
      if (t.thread === oldThread && t.message.includes("Stop now.")) {
        return "Stopped."
      }
      if (t.thread === oldThread) {
        // Hold follow-up turn in flight so startFresh fires while sendFollowUp is awaiting tellRun!
        followReached()
        await followGate
        const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
        return json({
          reply: "LATE_FOLLOWUP_MUST_BE_IGNORED",
          notes: tags.map(id => ({ id, became: "answer" })),
          remember: ["LATE_FOLLOWUP_MEMORY"],
        })
      }
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      return json({ reply: "Clean after follow-up reset", notes: tags.map(id => ({ id, became: "answer" })) })
    },
  }))

  const m1 = god.wish(p, { text: "Read instructions and answer" })
  // Kick ticks until the follow-up turn starts executing in the fake agent.
  const followWait = c.waitUntil("follow-up in flight", () => false, 15_000).catch(() => {})
  await Promise.race([followStarted, Bun.sleep(10_000)])
  need(!!oldThread, "First step did not start.")

  // Press Start fresh while follow-up is awaiting!
  const line = god.startFresh({ project: p.id, after: "", drop: [m1.id] })
  need(!!line, "Fresh start during follow-up must succeed.")
  need(!c.store.get("project", p.id)?.turns, "Fresh start must clear carried turns of the place.")

  // Release the late follow-up answer and wait for old thread to settle.
  releaseFollowUp()
  void followWait
  await c.waitUntil("old follow-up thread settled", () =>
    readFakeThread(oldThread)?.settled === true && !c.store.get("project", p.id)?.leaving?.length)

  need(!c.store.all("message").some(m => m.text.includes("LATE_FOLLOWUP_MUST_BE_IGNORED")),
    "Late follow-up answer must not write a reply.")
  need(!(c.store.get("project", p.id)?.memory ?? []).some(m => m.text.includes("LATE_FOLLOWUP_MEMORY")),
    "Late follow-up answer must not write memory.")

  const m2 = god.wish(c.store.get("project", p.id)!, { text: "Fresh after follow-up" })
  await c.waitUntil("new turn after follow-up reset answered", () => c.store.get("message", m2.id)?.note === "done")
  const freshTurn = c.turns.find(t => t.thread !== oldThread && t.title.startsWith("[GOD]"))
  need(!!freshTurn && !freshTurn.message.includes("Read instructions and answer"),
    `Fresh turn after follow-up reset leaked pre-line note:\n${freshTurn?.message}`)
})
