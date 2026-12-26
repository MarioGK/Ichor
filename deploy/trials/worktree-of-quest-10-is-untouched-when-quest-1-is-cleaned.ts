/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { need, root } from "../trial-root.ts"
import { t3Home, gitCmd, readFakeThread, scenario } from "../trial-kit.ts"

await scenario("worktree of quest 10 is untouched when quest 1 is cleaned", async c => {
  const p = c.project({ push: "alone" })
  const projDir = `${root}/ichor/projects/${p.id}`
  mkdirSync(dirname(projDir), { recursive: true })
  gitCmd(["clone", "-q", p.url, projDir])

  const wtQ1 = `${t3Home}/worktrees/q1-safe-only`
  const wtQ10 = `${t3Home}/worktrees/q10-safe-other`
  const wtGod = `${t3Home}/worktrees/god-keep`
  const wtCare = `${t3Home}/worktrees/care-keep`
  const wtDetached = `${t3Home}/worktrees/detached-keep`
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q1-1-safe", wtQ1, "origin/main"], projDir)
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q10-1-safe", wtQ10, "origin/main"], projDir)
  gitCmd(["worktree", "add", "-q", "-b", "ichor/god-1", wtGod, "origin/main"], projDir)
  gitCmd(["worktree", "add", "-q", "-b", "ichor/care-1", wtCare, "origin/main"], projDir)
  gitCmd(["worktree", "add", "-q", "--detach", wtDetached, "origin/main"], projDir)

  // Seed an unsettled [Q1] thread and an unsettled [Q10] thread on this project.
  const tQ1 = `thr-q1-${c.store.newId()}`
  const tQ10 = `thr-q10-${c.store.newId()}`
  mkdirSync(`${t3Home}/threads`, { recursive: true })
  writeFileSync(`${t3Home}/threads/${tQ1}.json`, JSON.stringify({
    threadId: tQ1, projectDir: projDir, title: "[Q1][T1][BUILDER] First", status: "completed",
    link: `t3://trial/${tQ1}`, branch: "ichor/q1-1-safe", worktree: wtQ1, updatedAt: new Date().toISOString(), settled: false,
  }))
  writeFileSync(`${t3Home}/threads/${tQ10}.json`, JSON.stringify({
    threadId: tQ10, projectDir: projDir, title: "[Q10][T1][BUILDER] Tenth", status: "completed",
    link: `t3://trial/${tQ10}`, branch: "ichor/q10-1-safe", worktree: wtQ10, updatedAt: new Date().toISOString(), settled: false,
  }))

  const q1 = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "Quest one", goal: "Clean only q1",
    state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
  })
  const done = await c.waitFor(q1.id, x => !!x.cleaned)
  need(!existsSync(wtQ1), "Quest 1 safe worktree must be removed.")
  need(readFakeThread(tQ1)?.settled === true, "Quest 1 thread must be settled.")
  need(existsSync(wtQ10), "Quest 10 worktree must be untouched when quest 1 is cleaned.")
  need(readFakeThread(tQ10)?.settled === false, "Quest 10 thread must remain unsettled when quest 1 is cleaned.")
  need(existsSync(wtGod) && existsSync(wtCare) && existsSync(wtDetached), "God, care and detached worktrees must stay untouched.")
  need(done.cleanup?.left.length === 0, `Quest 1 cleanup.left must not list other quests or god/care/detached, got ${JSON.stringify(done.cleanup?.left)}`)
})
