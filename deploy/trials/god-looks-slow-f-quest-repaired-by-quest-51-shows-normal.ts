/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, statusMod, stuckMod, slowMod, glanceMod, finishFakeThread, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("god looks slow: f quest repaired by quest 51 shows normal sentence and still detects slow step", async c => {
  stuckMod.stuckHelp.on = true
  stuckMod.slowHelp.on = true
  slowMod.slowTiming.lookMs = 20
  const MIN = 60_000
  slowMod.slowTiming.fixedMs.build = 10 * MIN
  const p = c.project({ name: "AfterQ51", push: "alone" })

  let bThread = "", bWorktree = "", bBranch = ""
  let godWakes = 0

  c.agent(byRole({
    leader: json({
      summary: "Write after51.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Work after repair", brief: "Write after51.txt", role: "builder", done_means: "after51.txt exists", files: ["after51.txt"], after: [] }],
      tests: ["after51.txt exists"],
      ask: false,
    }),
    builder: t => {
      bThread = t.thread
      bWorktree = t.worktree
      bBranch = t.branch
      t.write("after51.txt", "ok\n")
      return { text: "", status: "running" }
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered after51.txt.", evidence: ["ok"], problems: [] }),
    god: () => {
      godWakes++
      return json({ reply: "Still working normally after the earlier repair.", fix: { do: "wait" } })
    },
  }))

  const q = c.post(p, { title: "After quest 51 repair", goal: "after51.txt says ok" })
  const t1 = await c.waitUntil("builder running", () => {
    const t = c.tasks(q.id)[0]
    return t && t.state === "running" && t.run && !t.run.ended ? t : undefined
  })

  // Attach the exact stale help shape left behind by quest 51 after a repair (state: "looking", NO case!).
  const staleHelp = {
    state: "looking" as const,
    n: 2,
    reasons: [{ key: "plans:fault|after51.txt", tries: 1 }],
    total: 1,
    tried: [{ n: 1, do: "repair", text: "Earlier quest 51 repair", at: Date.now() - 5 * MIN }],
  }
  const qWithStale = c.store.save("quest", { ...c.store.get("quest", q.id)!, help: staleHelp })
  const curTasks = c.tasks(q.id)

  // Before going over the limit: status and glance must show the NORMAL working sentence, NOT looking!
  const normalStatus = statusMod.say(qWithStale, curTasks)
  const normalGlance = glanceMod.questGlance(qWithStale, { tasks: curTasks, project: p, now: Date.now() })
  need(!normalStatus.now.includes("looking into it"), `Stale quest-51 help must show normal sentence, got: ${normalStatus.now}`)
  need(normalGlance.state !== "Looking" && !normalGlance.why?.includes("looking into it"),
    `Stale quest-51 help must not show Looking in glance: ${JSON.stringify({ state: normalGlance.state, why: normalGlance.why })}`)

  // Now make the build slow (>10m): slow step MUST STILL BE FOUND, preserving reasons/total/tried!
  c.store.save("task", { ...t1, run: { ...t1.run!, started: Date.now() - 15 * MIN } })
  const waitMsg = await c.waitUntil("slow wake after quest 51", () =>
    c.store.all("message").find(m => m.id === stuckMod.fixChatId(q.id, 3)),
  )
  need(godWakes === 1, `Expected 1 slow wake even with stale quest-51 help, got ${godWakes}`)
  need(waitMsg.text === "Still working normally after the earlier repair.", `Unexpected wait line: ${waitMsg.text}`)
  const qAfter = c.store.get("quest", q.id)!
  need(qAfter.help?.total === 1 && qAfter.help.reasons.some(r => r.key === "plans:fault|after51.txt") && (qAfter.help.tried?.length ?? 0) >= 2,
    `Earlier quest-51 reasons, total and tried must be preserved: ${JSON.stringify(qAfter.help)}`)

  gitCmd(["add", "-A"], bWorktree)
  gitCmd(["commit", "-q", "-m", "Finish after51"], bWorktree)
  gitCmd(["push", "-q", "-u", "origin", `HEAD:${bBranch}`], bWorktree)
  finishFakeThread(bThread, json({ done: true, result: "Wrote after51.txt.", summary: "Done." }))
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered" && c.mainFile(p, "after51.txt") === "ok\n", "Quest must deliver.")
})
