/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, stuckMod, slowMod, finishFakeThread, scenario, passCheck } from "../trial-kit.ts"

await scenario("god looks twice: f restart while a step is held keeps it held and wakes god once", async c => {
  stuckMod.slowHelp.on = true
  c.rawAnswers(true)
  const p = c.project({ name: "TwiceRestart", push: "alone" })

  let leaderStarts = 0
  let builderStarts = 0
  let thirdSawText = false
  let godWakes = 0
  let godThread = ""

  c.agent(byRole({
    leader: () => {
      leaderStarts++
      return json({
        summary: "Write resumed.txt.",
        hard: 1,
        tasks: [{
          n: 1, title: "Restart held task", brief: "Write resumed.txt", role: "builder",
          done_means: "resumed.txt exists",
          proof: [{ run: "true", why: "trial mock" }],
          files: ["resumed.txt"], after: [],
        }],
        tests: ["resumed.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      if (t.turn === 1) builderStarts++
      if (builderStarts <= 2) return `Silent end try ${builderStarts} without JSON.`
      thirdSawText = t.message.includes(stuckMod.OVERRIDE_LINE) && t.message.includes("Return the final JSON block.")
      t.write("resumed.txt", "after-restart\n")
      t.ship("Finish after restart")
      return json({ done: true, result: "Wrote resumed.txt.", summary: "Wrote resumed.txt." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered resumed.txt.", evidence: ["resumed.txt ok"], problems: [] }),
    god: t => {
      godWakes++
      godThread = t.thread
      return { text: "", status: "running" }
    },
  }))

  const q = c.post(p, { title: "Restart while held", goal: "resumed.txt says after-restart" })
  await c.waitUntil("god woken once and running", () => godWakes === 1 && !!godThread)

  // Simulate a restart: reset in-memory watch state and verify hold purely from JSON-cloned stored quest data.
  const storedQ = JSON.parse(JSON.stringify(c.store.get("quest", q.id)!)) as Quest
  need(storedQ.help?.case?.what === "twice", `Expected persisted twice case, got ${JSON.stringify(storedQ.help)}`)
  need(!!slowMod.heldStep(storedQ, "task", 1), "Pure heldStep on JSON-reloaded quest must remain true across restart.")
  need(stuckMod.stepIsHeld(storedQ, "task", 1), "stepIsHeld on JSON-reloaded quest must remain true across restart.")

  stuckMod.resetSlowWatch()
  stuckMod.slowWatchTick(() => {})
  stuckMod.resetSlowWatch()
  stuckMod.slowWatchTick(() => {})
  for (let i = 0; i < 6; i++) {
    quests.tick()
    await Bun.sleep(30)
  }

  const wakes = c.store.all("message").filter(m => m.wake?.quest === q.id)
  need(wakes.length === 1, `Expected exactly 1 wake note across restart, got ${wakes.length}`)
  need(godWakes === 1, `Expected God woken exactly once across restart, got ${godWakes}`)
  need(builderStarts === 2 && leaderStarts === 1, `Step must remain held across restart (b=${builderStarts}, l=${leaderStarts})`)
  need(c.store.get("quest", q.id)?.state === "working", "Quest must remain working while held across restart.")

  // Now the God finishes answering -> held step restarts and delivers.
  finishFakeThread(godThread, json({
    reply: "Task 1 ended twice without JSON.\nRestarting with reminder.",
    fix: { do: "repair", text: "Return the final JSON block." },
  }))
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered", "Quest must deliver after God answers post-restart.")
  need(godWakes === 1, `God must still have been woken only once, got ${godWakes}`)
  need(Number(builderStarts) === 3 && thirdSawText, "Third builder must run with God's repair text after restart.")
  need(c.mainFile(p, "resumed.txt") === "after-restart\n", "Delivered file must land on main.")
})
