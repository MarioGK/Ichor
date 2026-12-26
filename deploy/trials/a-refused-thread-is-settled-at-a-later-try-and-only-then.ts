/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync } from "node:fs"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { cleanupMod, quests, refuseSettle, readFakeThread, scenario, passCheck } from "../trial-kit.ts"

await scenario("a refused thread is settled at a later try and only then cleaned is true", async c => {
  cleanupMod.cleanupTiming.waits = [180, 180, 180]
  const p = c.project({ push: "alone" })
  let builderThread = "", builderWorktree = ""
  c.agent(byRole({
    leader: json({
      summary: "Write late.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write late", brief: "Create late.txt", role: "builder", done_means: "late.txt exists", files: ["late.txt"], after: [] }],
      tests: ["late.txt exists"],
      ask: false,
    }),
    builder: t => {
      builderThread = t.thread
      builderWorktree = t.worktree
      // Keep builder thread unsettled during mergeAndFinish too.
      refuseSettle(t.thread, 5)
      t.write("late.txt", "late\n")
      t.ship("Add late.txt")
      return json({ done: true, summary: "Created late.txt", checks: [{ what: "cat late.txt", passed: true, saw: "late" }] })
    },
    check: passCheck,
    judge: () => {
      // Set exact remaining refusals for finish() tries 1 and 2; try 3 will succeed.
      refuseSettle(builderThread, 2)
      return json({ passed: true, evidence: ["late.txt exists"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Late settle", goal: "late.txt exists" })
  const afterTry1 = await c.waitFor(q.id, x => x.state === "delivered" && (x.cleanup?.tries ?? 0) === 1)
  need(!afterTry1.cleaned, "cleaned must remain false while a refused thread is waiting to retry.")
  need(!!afterTry1.cleanup?.next && afterTry1.cleanup.next > Date.now(), `Expected future next retry time, got ${JSON.stringify(afterTry1.cleanup)}`)
  need(afterTry1.cleanup.left.some(x => x.kind === "thread" && x.thread === builderThread && x.why.includes("still running background agents or commands")),
    `Expected refused thread in cleanup.left, got ${JSON.stringify(afterTry1.cleanup.left)}`)
  need(existsSync(builderWorktree), "Worktree of an unsettled thread must not be removed yet.")

  // Ticking before cleanup.next must not run finish() again.
  for (let i = 0; i < 3; i++) { quests.tick(); await Bun.sleep(15) }
  need(c.store.get("quest", q.id)?.cleanup?.tries === 1, "finish() must not run before cleanup.next.")

  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.cleanup?.tries === 3, `Expected 3 cleanup tries, saw ${done.cleanup?.tries}.`)
  need(done.cleanup.next === undefined && done.cleanup.left.length === 0, `Expected empty left and no next after settling, got ${JSON.stringify(done.cleanup)}`)
  need(readFakeThread(builderThread)?.settled === true, "Refused thread must now be settled.")
  need(!existsSync(builderWorktree), "Builder worktree must be removed once its thread settles.")
})
