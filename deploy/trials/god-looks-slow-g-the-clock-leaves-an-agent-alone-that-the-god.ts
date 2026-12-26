/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { KeptTask } from "../../src/quests.ts"
import { need } from "../trial-root.ts"
import { gitCmd, quests, clockMod, stuckMod, slowMod, finishFakeThread, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("god looks slow: g the clock leaves an agent alone that the god lets go on", async c => {
  stuckMod.slowHelp.on = true
  slowMod.slowTiming.lookMs = 20
  const MIN = 60_000
  slowMod.slowTiming.fixedMs.build = 1 * MIN
  clockMod.HOUR.write = 4 * MIN
  const p = c.project({ name: "ClockGoOn", push: "alone" })

  let builderStarts = 0
  let firstThread = "", firstWorktree = "", firstBranch = ""
  let stopped = false
  let godWakes = 0

  c.agent(byRole({
    leader: json({
      summary: "Write goon.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Slow build that goes on", brief: "Write goon.txt", role: "builder", done_means: "goon.txt exists", files: ["goon.txt"], after: [] }],
      tests: ["goon.txt exists"],
      ask: false,
    }),
    builder: t => {
      if (/Stop now/i.test(t.message)) {
        if (t.thread === firstThread) stopped = true
        return { text: "Stopped." }
      }
      builderStarts++
      if (!firstThread) {
        firstThread = t.thread
        firstWorktree = t.worktree
        firstBranch = t.branch
      }
      t.write("goon.txt", "still-going\n")
      return { text: "", status: "running" }
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered after god let it go on.", evidence: ["goon.txt ok"], problems: [] }),
    god: () => {
      godWakes++
      return json({
        reply: "It still writes, so it is right to wait.",
        fix: { do: "wait" },
      })
    },
  }))

  const q = c.post(p, { title: "Clock leaves waited builder alone", goal: "goon.txt says still-going" })
  const t1 = await c.waitUntil("builder running", () => {
    const t = c.tasks(q.id)[0]
    return t && t.state === "running" && t.run && !t.run.ended ? t : undefined
  })
  c.store.save("task", { ...t1, run: { ...t1.run!, started: Date.now() - 5 * MIN } })

  const waitMsg = await c.waitUntil("god wait message", () =>
    c.store.all("message").find(m => m.id.startsWith(`fix-${q.id}-`)),
  )
  need(waitMsg.text === "It still writes, so it is right to wait.", `Unexpected wait line: ${waitMsg.text}`)
  need(godWakes === 1, `Expected 1 god wake, got ${godWakes}`)
  need(c.store.get("quest", q.id)?.goOn?.includes(`build:${firstThread}`), `Quest goOn must record build:${firstThread}`)

  // Keep ticking for at least one second after the God answered wait: the clock must not replace or stop the builder.
  const until = Date.now() + 1_200
  while (Date.now() < until) {
    quests.tick()
    await Bun.sleep(40)
  }
  const curTask = c.tasks(q.id)[0] as KeptTask | undefined
  need(builderStarts === 1, `No second builder may start after god answered wait, got ${builderStarts}`)
  need(!stopped, "First builder must not be told to stop after god answered wait.")
  need(curTask?.state === "running" && !curTask.slow && curTask.run?.thread === firstThread,
    `First builder must still be running untouched: ${JSON.stringify(curTask)}`)

  gitCmd(["add", "-A"], firstWorktree)
  gitCmd(["commit", "-q", "-m", "Finish goon work"], firstWorktree)
  gitCmd(["push", "-q", "-u", "origin", `HEAD:${firstBranch}`], firstWorktree)
  finishFakeThread(firstThread, json({ done: true, result: "Wrote goon.txt.", summary: "Finished goon.txt." }))
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered" && c.mainFile(p, "goon.txt") === "still-going\n", "Quest must deliver after first builder finishes.")
  need(builderStarts === 1 && !stopped, `First builder must finish alone (starts=${builderStarts}, stopped=${stopped}).`)
})
