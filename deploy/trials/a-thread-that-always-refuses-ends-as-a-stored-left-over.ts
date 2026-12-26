/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync } from "node:fs"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { cleanupMod, refuseSettle, scenario, passCheck } from "../trial-kit.ts"

await scenario("a thread that always refuses ends as a stored left-over", async c => {
  cleanupMod.cleanupTiming.waits = [30, 30, 30]
  const p = c.project({ push: "alone" })
  let builderThread = "", builderWorktree = ""
  c.agent(byRole({
    leader: json({
      summary: "Write stuck-thread.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write file", brief: "Create stuck-thread.txt", role: "builder", done_means: "stuck-thread.txt exists", files: ["stuck-thread.txt"], after: [] }],
      tests: ["stuck-thread.txt exists"],
      ask: false,
    }),
    builder: t => {
      builderThread = t.thread
      builderWorktree = t.worktree
      refuseSettle(t.thread, -1)
      t.write("stuck-thread.txt", "ok\n")
      t.ship("Add stuck-thread.txt")
      return json({ done: true, summary: "Created stuck-thread.txt", checks: [{ what: "cat stuck-thread.txt", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["stuck-thread.txt exists"], problems: [] }),
  }))

  const q = c.post(p, { title: "Always refused thread", goal: "stuck-thread.txt exists" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.cleanup?.tries === 4 && done.cleanup.next === undefined, `Expected 4 tries and no next, got ${JSON.stringify(done.cleanup)}`)
  const leftThread = done.cleanup.left.find(x => x.kind === "thread" && x.thread === builderThread)
  need(leftThread?.kind === "thread" && leftThread.why.includes("still running background agents or commands") && !!leftThread.link && !!leftThread.title?.startsWith(`[Q${q.n}]`),
    `Expected stored left-over thread with link and title, got ${JSON.stringify(done.cleanup.left)}`)
  need(existsSync(builderWorktree), "Worktree of a thread that never settled must remain on disk.")
  const chatMsgs = c.store.all("message").filter(m => m.quest === q.id && /left over|not settled/i.test(m.text))
  need(chatMsgs.length === 0, `Cleanup left-overs must not post chat messages, saw: ${JSON.stringify(chatMsgs)}`)
})
