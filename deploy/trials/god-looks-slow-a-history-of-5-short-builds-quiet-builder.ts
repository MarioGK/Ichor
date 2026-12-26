/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { gitCmd, stuckMod, slowMod, defaultModels, touchFakeThread, ageFilesRecursive, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("god looks slow: a history of 5 short builds, quiet builder restarted from pushed work and delivered", async c => {
  stuckMod.slowHelp.on = true
  slowMod.slowTiming.leastMs = 100
  slowMod.slowTiming.lookMs = 20
  const p = c.project({ name: "SlowHist", push: "alone" })

  // Seed 5 short finished builds (2 minutes each -> median 2m, limit 6m).
  const MIN = 60_000
  const baseAt = Date.now() - 120 * MIN
  const qHist = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "History quest", goal: "g", state: "delivered", round: 1, at: baseAt, ended: baseAt + 20 * MIN, cleaned: true,
  })
  for (let i = 1; i <= 5; i++) {
    const s = baseAt + i * 5 * MIN
    c.store.save("task", {
      id: `${qHist.id}-${i}`, quest: qHist.id, n: i, title: `Past build ${i}`, brief: "b", role: "builder", after: [], state: "done", tries: 1,
      run: { server: "alpha", thread: `past-${i}`, link: `t3://past-${i}`, model: defaultModels.party, started: s, ended: s + 2 * MIN },
    })
  }

  let builderStarts = 0
  let firstBuilderThread = ""
  let firstBuilderStopped = false
  let secondSawPushed = false
  let secondSawGodText = false
  let godWakes = 0
  let wakePrompt = ""
  let nowMd = ""
  let startMd = ""

  c.agent(byRole({
    leader: json({
      summary: "Write wip.txt with part-one and part-two.",
      hard: 1,
      tasks: [{ n: 1, title: "Build feature file", brief: "Write part-one and part-two to wip.txt", role: "builder", done_means: "wip.txt has both parts", files: ["wip.txt"], after: [] }],
      tests: ["wip.txt has both parts"],
      ask: false,
    }),
    builder: t => {
      if (/Stop now/i.test(t.message)) {
        if (t.thread === firstBuilderThread) firstBuilderStopped = true
        return { text: "Stopped." }
      }
      builderStarts++
      if (builderStarts === 1) {
        firstBuilderThread = t.thread
        t.write("wip.txt", "part-one\n")
        const oldSec = Math.floor((Date.now() - 40 * MIN) / 1000)
        gitCmd(["add", "-A"], t.worktree)
        const r = Bun.spawnSync(["git", "commit", "-q", "-m", "WIP part one"], {
          cwd: t.worktree,
          env: { ...process.env, GIT_AUTHOR_DATE: `${oldSec} +0000`, GIT_COMMITTER_DATE: `${oldSec} +0000` },
        })
        need(r.exitCode === 0, "Backdated commit failed")
        gitCmd(["push", "-q", "-u", "origin", `HEAD:${t.branch}`], t.worktree)
        ageFilesRecursive(t.worktree, new Date(Date.now() - 40 * MIN))
        return { text: "", status: "running" }
      }
      secondSawPushed = existsSync(join(t.worktree, "wip.txt")) && readFileSync(join(t.worktree, "wip.txt"), "utf8") === "part-one\n"
      secondSawGodText = t.message.includes(stuckMod.OVERRIDE_LINE) && t.message.includes("Continue from wip.txt and add part-two.")
      t.write("wip.txt", "part-one\npart-two\n")
      t.ship("Finish part two")
      return json({ done: true, result: "Finished wip.txt.", summary: "Added part-two to wip.txt." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Built wip.txt with both parts.", evidence: ["wip.txt verified"], problems: [] }),
    god: t => {
      godWakes++
      wakePrompt = t.message
      const m = /Files:\s+(\S+)/.exec(t.message)
      if (m) {
        const dir = m[1]!
        startMd = existsSync(join(dir, "00-start.md")) ? readFileSync(join(dir, "00-start.md"), "utf8") : ""
        nowMd = existsSync(join(dir, "now.md")) ? readFileSync(join(dir, "now.md"), "utf8") : ""
      }
      return json({
        reply: "Task 1 stalled after pushing part-one.\nRestarting from its pushed commit now.",
        fix: { do: "repair", text: "Continue from wip.txt and add part-two." },
      })
    },
  }))

  const q = c.post(p, { title: "Slow build with history", goal: "wip.txt has part-one and part-two" })
  const runningTask = await c.waitUntil("first builder running", () => {
    const t = c.tasks(q.id)[0]
    return t && t.state === "running" && t.run && !t.run.ended ? t : undefined
  })
  // Age the running thread's updatedAt and started timestamp so it exceeds 3x 2m = 6m and is quiet (>20m).
  touchFakeThread(runningTask.run!.thread, new Date(Date.now() - 40 * MIN).toISOString())
  c.store.save("task", { ...runningTask, run: { ...runningTask.run!, started: Date.now() - 10 * MIN } })

  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered", "Quest must deliver after God repairs quiet slow build.")
  need(godWakes === 1, `Expected God woken exactly once, got ${godWakes}`)
  need(wakePrompt.includes("read 00-start.md first") && !wakePrompt.includes("usual here:"),
    `Wake prompt must hold folder path and NOT the timing/reasons:\n${wakePrompt}`)
  need(!startMd.includes("# Stuck Quest") && startMd.includes("- now.md"),
    `00-start.md must not call quest stuck and must name now.md:\n${startMd.slice(0, 300)}`)
  need(nowMd.includes("usual here: 2 minutes, from 5 runs"),
    `now.md must name the usual time from 5 runs:\n${nowMd}`)
  need(secondSawPushed, "Next builder must continue from the pushed wip.txt commit.")
  need(secondSawGodText, "Next builder must receive the God's repair text under OVERRIDE_LINE.")
  const finalTries = c.tasks(q.id)[0]?.tries ?? 0
  need(finalTries === 1, `Restarting quiet slow builder must not count up tries; got ${finalTries}`)
  need(firstBuilderStopped, "Old stalled builder thread must be told to stop.")
  need(c.mainFile(p, "wip.txt") === "part-one\npart-two\n", "Combined pushed + repaired work must land on main.")
})
