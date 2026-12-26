/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { need, root } from "../trial-root.ts"
import { t3Home, gitCmd, cleanupMod, t3, refuseSettle, readFakeThread, scenario } from "../trial-kit.ts"

await scenario("a settle that fails with command not found does not count as settled", async c => {
  cleanupMod.cleanupTiming.waits = [120, 120, 120]
  const p = c.project({ push: "alone" })
  const projDir = `${root}/ichor/projects/${p.id}`
  mkdirSync(dirname(projDir), { recursive: true })
  gitCmd(["clone", "-q", p.url, projDir])

  const wt = `${t3Home}/worktrees/q45-cmd-not-found`
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q45-1-cmd", wt, "origin/main"], projDir)
  const tid = `thr-q45-${c.store.newId()}`
  mkdirSync(`${t3Home}/threads`, { recursive: true })
  writeFileSync(`${t3Home}/threads/${tid}.json`, JSON.stringify({
    threadId: tid, projectDir: projDir, title: "[Q45][T1][BUILDER] Command missing", status: "completed",
    link: `t3://trial/${tid}`, branch: "ichor/q45-1-cmd", worktree: wt, updatedAt: new Date().toISOString(), settled: false,
  }))

  // Direct check: "command not found" must fail settle, while "Thread ... is no longer available" counts as settled.
  refuseSettle(tid, 2, "bash: line 1: t3: command not found")
  const direct = await t3.settle({ server: "alpha", thread: tid })
  need(!direct.ok && /command not found/i.test(direct.why ?? ""), `Expected settle to fail on 'command not found', got ${JSON.stringify(direct)}`)
  need(readFakeThread(tid)?.settled === false, "Thread must stay unsettled when settle fails with 'command not found'.")
  const goneRes = await t3.settle({ server: "alpha", thread: "thr-never-existed" })
  need(goneRes.ok, `Missing thread ('no longer available') should count as settled, got ${JSON.stringify(goneRes)}`)

  // End-to-end check: cleanQuest must retry after 'command not found' instead of marking cleaned.
  const q = c.store.save("quest", {
    id: c.store.newId(), n: 45, project: p.id, title: "Command not found settle", goal: "Do not treat command not found as settled",
    state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
  })
  const try1 = await c.waitFor(q.id, x => (x.cleanup?.tries ?? 0) === 1)
  need(!try1.cleaned && !!try1.cleanup?.next, `Quest must not be cleaned after 'command not found', got ${JSON.stringify(try1.cleanup)}`)
  need(try1.cleanup.left.some(x => x.kind === "thread" && x.thread === tid && /command not found/i.test(x.why)),
    `Expected 'command not found' thread in cleanup.left, got ${JSON.stringify(try1.cleanup.left)}`)
  need(existsSync(wt), "Worktree must stay while its thread failed with 'command not found'.")

  const done = await c.waitFor(q.id, x => !!x.cleaned)
  need((done.cleanup?.tries ?? 0) === 2 && done.cleanup?.left.length === 0, `Expected settle to succeed on try 2, got ${JSON.stringify(done.cleanup)}`)
  need(readFakeThread(tid)?.settled === true && !existsSync(wt), "Thread must settle and worktree must go on try 2.")
})
