/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { gitCmd, quests, statusMod, stuckMod, slowMod, needsMod, glanceMod, defaultModels, finishFakeThread, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("god looks slow: d too little history uses fixed limit and shows no minutes to owner", async c => {
  stuckMod.slowHelp.on = true
  slowMod.slowTiming.lookMs = 20
  const MIN = 60_000
  slowMod.slowTiming.fixedMs.build = 20 * MIN
  const p = c.project({ name: "ThinHist", push: "alone" })

  // Only 3 past builds (1m each -> under minSamples=5 -> fixed 20m limit must apply, NOT 3x1m=3m).
  const baseAt = Date.now() - 100 * MIN
  const qHist = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "Short hist", goal: "g", state: "delivered", round: 1, at: baseAt, ended: baseAt + 10 * MIN, cleaned: true,
  })
  for (let i = 1; i <= 3; i++) {
    const s = baseAt + i * 2 * MIN
    c.store.save("task", {
      id: `${qHist.id}-${i}`, quest: qHist.id, n: i, title: `Short ${i}`, brief: "b", role: "builder", after: [], state: "done", tries: 1,
      run: { server: "alpha", thread: `short-${i}`, link: `t3://s-${i}`, model: defaultModels.party, started: s, ended: s + 1 * MIN },
    })
  }

  let bThread = "", bWorktree = "", bBranch = ""
  let godNowMd = ""
  let godEntered = false
  let releaseGod!: () => void
  const godGate = new Promise<void>(r => { releaseGod = r })

  c.agent(byRole({
    leader: json({
      summary: "Write thin.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Thin history build", brief: "Write thin.txt", role: "builder", done_means: "thin.txt exists", files: ["thin.txt"], after: [] }],
      tests: ["thin.txt exists"],
      ask: false,
    }),
    builder: t => {
      if (/Stop now/i.test(t.message)) return { text: "Stopped." }
      bThread = t.thread
      bWorktree = t.worktree
      bBranch = t.branch
      t.write("thin.txt", "ok\n")
      return { text: "", status: "running" }
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered thin.txt.", evidence: ["ok"], problems: [] }),
    god: async t => {
      const m = /Files:\s+(\S+)/.exec(t.message)
      if (m) godNowMd = readFileSync(join(m[1]!, "now.md"), "utf8")
      godEntered = true
      await godGate
      return json({ reply: "Still working, waiting for it to finish.", fix: { do: "wait" } })
    },
  }))

  const q = c.post(p, { title: "Thin history quest", goal: "thin.txt says ok" })
  const t1 = await c.waitUntil("thin builder running", () => {
    const t = c.tasks(q.id)[0]
    return t && t.state === "running" && t.run && !t.run.ended ? t : undefined
  })

  // 10m elapsed: over 3x1m=3m, but under 20m fixed limit -> MUST NOT WAKE!
  c.store.save("task", { ...t1, run: { ...t1.run!, started: Date.now() - 10 * MIN } })
  for (let i = 0; i < 4; i++) {
    quests.tick()
    await Bun.sleep(25)
  }
  need(!c.store.get("quest", q.id)?.help?.case, "With only 3 runs (<5), 10m must not wake before 20m fixed limit.")

  // 25m elapsed: over 20m fixed limit -> wakes God!
  const t1Cur = c.tasks(q.id)[0]!
  c.store.save("task", { ...t1Cur, run: { ...t1Cur.run!, started: Date.now() - 25 * MIN } })
  await c.waitUntil("god enters wake", () => godEntered)

  const qLooking = c.store.get("quest", q.id)!
  const curTasks = c.tasks(q.id)
  const st = statusMod.say(qLooking, curTasks)
  const gl = glanceMod.questGlance(qLooking, { tasks: curTasks, project: p, now: Date.now() })
  need(st.now === "This takes long, and the God is looking into it." && !/\d/.test(st.now),
    `Owner status must show fixed slow sentence with no numbers: ${st.now}`)
  need(gl.why === "This takes long, and the God is looking into it." && !/\d/.test(gl.why),
    `Glance must show fixed slow sentence with no numbers: ${gl.why}`)
  need(!needsMod.needsYou(qLooking), "No need while God is looking into slow step.")
  need(godNowMd.includes("There is too little history here to say what is usual; the fixed limit of 20 minutes has passed"),
    `now.md must explain fixed limit:\n${godNowMd}`)

  releaseGod()
  await c.waitUntil("thin wait message", () => c.store.all("message").find(m => m.id.startsWith(`fix-${q.id}-`)))
  gitCmd(["add", "-A"], bWorktree)
  gitCmd(["commit", "-q", "-m", "Finish thin"], bWorktree)
  gitCmd(["push", "-q", "-u", "origin", `HEAD:${bBranch}`], bWorktree)
  finishFakeThread(bThread, json({ done: true, result: "Wrote thin.txt.", summary: "Done." }))
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered", "Thin history quest must deliver.")
})
