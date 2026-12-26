/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, stuckMod, slowMod, readFakeThread, finishFakeThread, touchFakeThread, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("god looks slow: b alive thread is never stopped on repair and wait posts one line", async c => {
  stuckMod.slowHelp.on = true
  slowMod.slowTiming.lookMs = 20
  slowMod.slowTiming.fixedMs.build = 60_000
  const p = c.project({ name: "SlowAlive", push: "alone" })
  const MIN = 60_000

  // Part 1: Thread still has fresh updatedAt -> God says repair -> NOT stopped, NOT settled, nobody else starts, Ichor's own line posted, agent finishes & delivers.
  let builderStarts = 0
  let aliveThread = ""
  let aliveWorktree = ""
  let aliveBranch = ""
  let aliveStopped = false

  c.agent(byRole({
    leader: json({
      summary: "Write alive.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Long live build", brief: "Write alive.txt", role: "builder", done_means: "alive.txt exists", files: ["alive.txt"], after: [] }],
      tests: ["alive.txt exists"],
      ask: false,
    }),
    builder: t => {
      if (/Stop now/i.test(t.message)) {
        if (t.thread === aliveThread) aliveStopped = true
        return { text: "Stopped." }
      }
      builderStarts++
      aliveThread = t.thread
      aliveWorktree = t.worktree
      aliveBranch = t.branch
      t.write("alive.txt", "still-working\n")
      return { text: "", status: "running" }
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered alive build.", evidence: ["alive.txt ok"], problems: [] }),
    god: () => {
      // Move updatedAt right before God answers so readLife() at action time sees fresh signs of life!
      touchFakeThread(aliveThread, new Date().toISOString())
      return json({
        reply: "This looks stuck, restarting it now.",
        fix: { do: "repair", text: "Restart the slow build." },
      })
    },
  }))

  const q1 = c.post(p, { title: "Alive slow build", goal: "alive.txt says still-working" })
  const t1 = await c.waitUntil("alive builder running", () => {
    const t = c.tasks(q1.id)[0]
    return t && t.state === "running" && t.run && !t.run.ended ? t : undefined
  })
  c.store.save("task", { ...t1, run: { ...t1.run!, started: Date.now() - 5 * MIN } })

  const liveMsg = await c.waitUntil("still-works chat line", () =>
    c.store.all("message").find(m => m.id.startsWith(`fix-${q1.id}-`)),
  )
  need(liveMsg.text === `Quest ${q1.n}: Long live build takes long but still works, so it goes on.`,
    `Expected Ichor's still-works line replacing God's reply, got: ${liveMsg.text}`)
  const threadDoc = readFakeThread(aliveThread)
  need(!aliveStopped && !threadDoc?.settled, `Alive thread must neither be stopped nor settled: stopped=${aliveStopped} settled=${threadDoc?.settled}`)
  need(builderStarts === 1, `No second builder may start for an alive step; got ${builderStarts}`)

  // Now the alive builder finishes and delivers!
  gitCmd(["add", "-A"], aliveWorktree)
  gitCmd(["commit", "-q", "-m", "Finish alive work"], aliveWorktree)
  gitCmd(["push", "-q", "-u", "origin", `HEAD:${aliveBranch}`], aliveWorktree)
  finishFakeThread(aliveThread, json({ done: true, result: "Wrote alive.txt.", summary: "Finished alive.txt." }))
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered")
  need(done1.state === "delivered" && c.mainFile(p, "alive.txt") === "still-working\n", "Alive quest must finish and deliver.")

  // Part 2: God answers wait -> exactly ONE line (first line only), after/minutes ignored, does not count as a try.
  let waitThread = "", waitWorktree = "", waitBranch = ""
  c.agent(byRole({
    leader: json({
      summary: "Write wait.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Slow build wait", brief: "Write wait.txt", role: "builder", done_means: "wait.txt exists", files: ["wait.txt"], after: [] }],
      tests: ["wait.txt exists"],
      ask: false,
    }),
    builder: t => {
      waitThread = t.thread
      waitWorktree = t.worktree
      waitBranch = t.branch
      t.write("wait.txt", "waited\n")
      return { text: "", status: "running" }
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered after wait.", evidence: ["wait.txt ok"], problems: [] }),
    god: () => json({
      reply: "Large test suite is still running, right to wait.\nThis second line must not appear.",
      fix: { do: "wait", after: q1.n, minutes: 30 },
    }),
  }))

  const q2 = c.post(p, { title: "Wait slow build", goal: "wait.txt says waited" })
  const t2 = await c.waitUntil("wait builder running", () => {
    const t = c.tasks(q2.id)[0]
    return t && t.state === "running" && t.run && !t.run.ended ? t : undefined
  })
  c.store.save("task", { ...t2, run: { ...t2.run!, started: Date.now() - 5 * MIN } })

  const waitMsg = await c.waitUntil("wait chat line", () =>
    c.store.all("message").find(m => m.id.startsWith(`fix-${q2.id}-`)),
  )
  need(!waitMsg.text.includes("\n") && waitMsg.text === "Large test suite is still running, right to wait.",
    `wait must post exactly ONE line (first line of reply): ${JSON.stringify(waitMsg.text)}`)
  const q2After = c.store.get("quest", q2.id)!
  need(!q2After.help?.case && (q2After.help?.total ?? 0) === 0, "wait must drop case and not count as a try.")
  gitCmd(["add", "-A"], waitWorktree)
  gitCmd(["commit", "-q", "-m", "Finish wait work"], waitWorktree)
  gitCmd(["push", "-q", "-u", "origin", `HEAD:${waitBranch}`], waitWorktree)
  finishFakeThread(waitThread, json({ done: true, result: "Wrote wait.txt.", summary: "Finished wait.txt." }))
  const done2 = await c.waitFor(q2.id, x => x.state === "delivered")
  need(done2.state === "delivered" && c.mainFile(p, "wait.txt") === "waited\n", "Waited quest must deliver.")
})
