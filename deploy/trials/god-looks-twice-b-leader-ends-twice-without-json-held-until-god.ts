/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, statusMod, stuckMod, slowMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("god looks twice: b leader ends twice without json, held until god repairs with text", async c => {
  stuckMod.slowHelp.on = true
  c.rawAnswers(true)
  const p = c.project({ name: "TwiceLeader", push: "alone" })

  let leaderStarts = 0
  let thirdLeaderSawText = false
  let godWakes = 0
  let nowMd = ""
  let saidMd = ""
  let godEntered = false
  let releaseGod!: () => void
  const godGate = new Promise<void>(r => { releaseGod = r })

  c.agent(byRole({
    leader: t => {
      if (t.turn === 1) leaderStarts++
      if (leaderStarts === 1) return "Read the repository on try one, forgot JSON."
      if (leaderStarts === 2) return "Still drafting the plan on try two, forgot JSON again."
      thirdLeaderSawText = t.message.includes("The God says:") && t.message.includes("End your plan with one valid JSON block.")
      return json({
        summary: "Write leader-ok.txt.",
        hard: 1,
        tasks: [{
          n: 1, title: "Write leader file", brief: "Write ok to leader-ok.txt", role: "builder",
          done_means: "leader-ok.txt says ok",
          proof: [{ run: "true", why: "trial mock" }],
          files: ["leader-ok.txt"], after: [],
        }],
        tests: ["leader-ok.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      t.write("leader-ok.txt", "ok\n")
      t.ship("Write leader-ok.txt")
      return json({ done: true, result: "Wrote leader-ok.txt.", summary: "Wrote leader-ok.txt." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered leader-ok.txt.", evidence: ["leader-ok.txt verified"], problems: [] }),
    god: async t => {
      godWakes++
      const m = /Files:\s+(\S+)/.exec(t.message)
      if (m) {
        const dir = m[1]!
        nowMd = existsSync(join(dir, "now.md")) ? readFileSync(join(dir, "now.md"), "utf8") : ""
        saidMd = existsSync(join(dir, "said", "leader.md")) ? readFileSync(join(dir, "said", "leader.md"), "utf8") : ""
      }
      godEntered = true
      await godGate
      return json({
        reply: "The Leader stopped twice without a plan JSON.\nRestarting planning with guidance.",
        fix: { do: "repair", text: "End your plan with one valid JSON block." },
      })
    },
  }))

  const q = c.post(p, { title: "Leader twice silent end", goal: "leader-ok.txt says ok" })
  await c.waitUntil("god enters leader twice wake", () => godEntered)

  for (let i = 0; i < 6; i++) {
    quests.tick()
    await Bun.sleep(30)
  }
  const qHeld = c.store.get("quest", q.id)!
  need(qHeld.state === "planning" && !qHeld.leader, `Leader must remain held in planning, got state=${qHeld.state} leader=${!!qHeld.leader}`)
  need(leaderStarts === 2, `No third Leader may start before God answers, got leaderStarts=${leaderStarts}`)
  need(statusMod.say(qHeld, []).now === slowMod.OWNER_ENDED_TWICE, `Unexpected owner status: ${statusMod.say(qHeld, []).now}`)

  releaseGod()
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered", "Quest must deliver after God repairs held Leader.")
  need(godWakes === 1, `Expected 1 God wake, got ${godWakes}`)
  need(Number(leaderStarts) === 3, `Expected 3 Leader starts total, got ${leaderStarts}`)
  need(thirdLeaderSawText, "Third Leader must receive the God's text under 'The God says:'.")
  need(nowMd.includes("Cause: answer") && nowMd.includes("The Leader made no plan"), `now.md must name causes and reasons:\n${nowMd}`)
  need(saidMd.includes("Still drafting the plan on try two, forgot JSON again."), `said/leader.md must hold last words:\n${saidMd}`)
  need(c.mainFile(p, "leader-ok.txt") === "ok\n", "Delivered file must land on main.")
})
