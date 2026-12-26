/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, statusMod, stuckMod, slowMod, needsMod, glanceMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("god looks twice: a builder ends twice without json, held until god repairs from pushed work", async c => {
  stuckMod.slowHelp.on = true
  c.rawAnswers(true)
  const p = c.project({ name: "TwiceBuilder", push: "alone" })

  let leaderStarts = 0
  let builderStarts = 0
  let thirdSawPushed = false
  let thirdSawGodText = false
  let godWakes = 0
  let wakePrompt = ""
  let startMd = ""
  let nowMd = ""
  let saidMd = ""
  let godEntered = false
  let releaseGod!: () => void
  const godGate = new Promise<void>(r => { releaseGod = r })

  c.agent(byRole({
    leader: () => {
      leaderStarts++
      return json({
        summary: "Write wip.txt with part-one and part-two.",
        hard: 1,
        tasks: [{
          n: 1, title: "Build feature file", brief: "Write part-one and part-two to wip.txt", role: "builder",
          done_means: "wip.txt has both parts",
          proof: [{ run: "true", why: "trial mock" }],
          files: ["wip.txt"], after: [],
        }],
        tests: ["wip.txt has both parts"],
        ask: false,
      })
    },
    builder: t => {
      if (t.turn === 1) builderStarts++
      if (builderStarts === 1) {
        return "Looked at the workspace, forgot the JSON block on try one."
      }
      if (builderStarts === 2) {
        if (t.turn === 1) {
          t.write("wip.txt", "part-one\n")
          t.ship("Push part-one before silent end")
        }
        return "Pushed part-one to the branch, forgot the JSON block on try two."
      }
      thirdSawPushed = existsSync(join(t.worktree, "wip.txt")) && readFileSync(join(t.worktree, "wip.txt"), "utf8") === "part-one\n"
      thirdSawGodText = t.message.includes(stuckMod.OVERRIDE_LINE) && t.message.includes("Continue from wip.txt, add part-two, and end with the JSON block.")
      t.write("wip.txt", "part-one\npart-two\n")
      t.ship("Finish part-two")
      return json({ done: true, result: "Finished wip.txt.", summary: "Added part-two to wip.txt." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered wip.txt with both parts.", evidence: ["wip.txt verified"], problems: [] }),
    god: async t => {
      godWakes++
      wakePrompt = t.message
      const m = /Files:\s+(\S+)/.exec(t.message)
      if (m) {
        const dir = m[1]!
        startMd = existsSync(join(dir, "00-start.md")) ? readFileSync(join(dir, "00-start.md"), "utf8") : ""
        nowMd = existsSync(join(dir, "now.md")) ? readFileSync(join(dir, "now.md"), "utf8") : ""
        saidMd = existsSync(join(dir, "said", "task-1.md")) ? readFileSync(join(dir, "said", "task-1.md"), "utf8") : ""
      }
      godEntered = true
      await godGate
      return json({
        reply: "Task 1 stopped twice without JSON after pushing part-one.\nRestarting from its pushed branch now.",
        fix: { do: "repair", text: "Continue from wip.txt, add part-two, and end with the JSON block." },
      })
    },
  }))

  const q = c.post(p, { title: "Builder twice silent end", goal: "wip.txt has part-one and part-two" })
  await c.waitUntil("god enters twice wake", () => godEntered)

  // Hold check: run several ticks before God answers — no new plan and no 3rd builder may start.
  for (let i = 0; i < 6; i++) {
    quests.tick()
    await Bun.sleep(30)
  }
  const qHeld = c.store.get("quest", q.id)!
  const curTasks = c.tasks(q.id)
  need(qHeld.state === "working", `Quest must stay working while task 1 is held, got ${qHeld.state}`)
  need(leaderStarts === 1, `No new plan may start while task 1 is held, got leaderStarts=${leaderStarts}`)
  need(builderStarts === 2, `No third builder may start before God answers, got builderStarts=${builderStarts}`)
  need(curTasks[0]?.state === "stuck", `Held task after 2 ends must be stuck as a task, got ${curTasks[0]?.state}`)
  need(statusMod.say(qHeld, curTasks).now === slowMod.OWNER_ENDED_TWICE, `Unexpected owner status: ${statusMod.say(qHeld, curTasks).now}`)
  need(glanceMod.questGlance(qHeld, { tasks: curTasks, project: p, now: Date.now() }).why === slowMod.OWNER_ENDED_TWICE, "Glance must show ended-twice sentence.")
  need(!needsMod.needsYou(qHeld), "No notification/need while God is looking.")

  releaseGod()
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered", "Quest must deliver after God repairs held builder.")
  need(godWakes === 1, `Expected God woken exactly once, got ${godWakes}`)
  need(leaderStarts === 1, `No replan should have happened, got leaderStarts=${leaderStarts}`)
  need(Number(builderStarts) === 3, `Expected 3 builder starts total, got ${builderStarts}`)
  need(wakePrompt.includes("read 00-start.md first") && !wakePrompt.includes("It ended without a result."),
    `Wake prompt must point to files and keep reasons out of prompt:\n${wakePrompt}`)
  need(startMd.includes("- now.md") && nowMd.includes("Cause: answer") && nowMd.includes("It ended without a result."),
    `now.md must give step, causes and reasons:\n${nowMd}`)
  need(saidMd.includes("Pushed part-one to the branch, forgot the JSON block on try two."),
    `said/task-1.md must hold last words:\n${saidMd}`)
  need(thirdSawPushed, "Third builder must continue from the pushed wip.txt work.")
  need(thirdSawGodText, "Third builder must receive God's repair text under OVERRIDE_LINE.")
  need(c.mainFile(p, "wip.txt") === "part-one\npart-two\n", "Combined pushed + repaired work must land on main.")
})
