/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { t3Home, gitCmd, quests, setPause, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("a pause is no end: builder pauses and goes on by itself", async c => {
  setPause(8_000, 50)
  const p = c.project({ push: "alone" })
  let firstBuilder: { thread: string; branch: string; worktree: string } | undefined
  c.agent(byRole({
    leader: json({
      summary: "Write resumed.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write resumed", brief: "Create resumed.txt", role: "builder", done_means: "resumed.txt says continued", files: ["resumed.txt"], after: [] }],
      tests: ["resumed.txt says continued"],
      ask: false,
    }),
    builder: t => {
      if (!firstBuilder) {
        firstBuilder = { thread: t.thread, branch: t.branch, worktree: t.worktree }
        // In-between text containing unrelated JSON (no boolean "done"): must wait, not end the try.
        return 'Inspecting the captured timeline... {"step":1}'
      }
      // Fallback if old code lost try 1 and started a second thread, so old code fails fast on assertions.
      t.write("resumed.txt", "continued\n")
      t.ship("Fallback try 2")
      return json({ done: true, summary: "Wrote resumed.txt on fallback try." })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["resumed.txt says continued"], problems: [] }),
  }))

  const q = c.post(p, { title: "Builder pauses and resumes itself", goal: "resumed.txt says continued" })
  // Wait until taskStep has saved the running builder thread (t3.start has returned) so Phase 2 actually looks at it.
  await c.waitUntil("first builder running in Phase 2", () => {
    const t1 = c.tasks(q.id)[0]
    return !!firstBuilder && t1?.state === "running" && t1.run?.thread === firstBuilder.thread
  })
  // Tick for ~2s (well inside pauseTiming.ms = 8s, well above one real t3.look). On old code, try 1 is lost right away.
  const fb = firstBuilder!
  for (const end = Date.now() + 2_000; Date.now() < end;) {
    quests.tick()
    const t1 = c.tasks(q.id)[0]
    if (t1?.state !== "running" || t1.run?.thread !== fb.thread) break
    await Bun.sleep(50)
  }

  // Now the same thread goes on by itself (new runCount + final JSON answer) without Ichor asking.
  if (c.tasks(q.id)[0]?.run?.thread === fb.thread && c.tasks(q.id)[0]?.state === "running") {
    writeFileSync(join(fb.worktree, "resumed.txt"), "continued\n")
    gitCmd(["add", "-A"], fb.worktree)
    gitCmd(["commit", "-q", "-m", "Self-continued work"], fb.worktree)
    gitCmd(["push", "-q", "-u", "origin", `HEAD:${fb.branch}`], fb.worktree)
    const threadPath = `${t3Home}/threads/${fb.thread}.json`
    const doc = JSON.parse(readFileSync(threadPath, "utf8"))
    doc.runCount = (doc.runCount ?? 1) + 1
    doc.status = "completed"
    doc.messages = [...(doc.messages ?? []), { role: "assistant", text: json({ done: true, summary: "Finished resumed.txt after self-continuation." }) }]
    doc.updatedAt = new Date().toISOString()
    const tmp = `${threadPath}.self.${Math.random().toString(36).slice(2)}`
    writeFileSync(tmp, JSON.stringify(doc))
    renameSync(tmp, threadPath)
  }

  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  const builderTurns = c.turns.filter(t => t.title.includes("[BUILDER]"))
  const builderThreads = new Set(builderTurns.map(t => t.thread))
  const t1 = c.tasks(q.id).find(t => t.n === 1)
  const againEvents = (done.events ?? []).filter(e => e.what === "again")
  need(builderThreads.size === 1, `Expected 1 builder thread (no lost try), saw ${builderThreads.size}.`)
  need(builderTurns.length === 1, `Expected no question sent to builder (1 turn total), saw ${builderTurns.length}.`)
  need(t1?.tries === 1, `Expected tries === 1, saw ${t1?.tries}.`)
  need(againEvents.length === 0, `Expected no 'again' event, saw ${JSON.stringify(againEvents)}.`)
  need(c.mainFile(p, "resumed.txt") === "continued\n", "Self-continued work must reach main.")
})
