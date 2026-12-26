/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { need, root } from "../trial-root.ts"
import { t3Home, gitCmd, cleanupMod, syncServerLoads, readFakeThread, scenario, world } from "../trial-kit.ts"

await scenario("an old quest is tried again when its server was away", async c => {
  cleanupMod.cleanupTiming.waits = [120, 120, 120]
  const p = c.project({ push: "alone" })
  const projDir = `${root}/ichor/projects/${p.id}`
  mkdirSync(dirname(projDir), { recursive: true })
  gitCmd(["clone", "-q", p.url, projDir])

  const hero = c.store.save("leader", {
    id: c.store.newId(), project: p.id, name: "Mira", field: "Cleanup", avatar: 1,
    xp: 40, level: 2, delivered: 1, memory: [], skills: [], at: Date.now() - 100_000,
  })

  // Old stopped quest with a remote branch that must stay, plus an old delivered quest without closed:true.
  gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q43-1-keep"], projDir)
  const wtStop = `${t3Home}/worktrees/q43-old-stop`
  const wtDone = `${t3Home}/worktrees/q44-old-done`
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q43-1-keep", wtStop, "origin/ichor/q43-1-keep"], projDir)
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q44-1-done", wtDone, "origin/main"], projDir)

  const tStop = `thr-q43-${c.store.newId()}`
  const tDone = `thr-q44-${c.store.newId()}`
  mkdirSync(`${t3Home}/threads`, { recursive: true })
  writeFileSync(`${t3Home}/threads/${tStop}.json`, JSON.stringify({
    threadId: tStop, projectDir: projDir, title: "[Q43][T1][BUILDER] Old stopped", status: "completed",
    link: `t3://trial/${tStop}`, branch: "ichor/q43-1-keep", worktree: wtStop, updatedAt: new Date().toISOString(), settled: false,
  }))
  writeFileSync(`${t3Home}/threads/${tDone}.json`, JSON.stringify({
    threadId: tDone, projectDir: projDir, title: "[Q44][T1][BUILDER] Old delivered", status: "completed",
    link: `t3://trial/${tDone}`, branch: "ichor/q44-1-done", worktree: wtDone, updatedAt: new Date().toISOString(), settled: false,
  }))

  // First pass finds all servers not answering.
  world.offlineServers = true
  syncServerLoads()

  const qStop = c.store.save("quest", {
    id: c.store.newId(), n: 43, project: p.id, title: "Old stopped away", goal: "Retry when server returns",
    hero: hero.id, state: "stopped", round: 1, at: Date.now() - 86_400_000, ended: Date.now() - 80_000_000, cleaned: true,
  })
  const qDone = c.store.save("quest", {
    id: c.store.newId(), n: 44, project: p.id, title: "Old delivered away", goal: "Retry without extra points",
    hero: hero.id, state: "delivered", round: 1, at: Date.now() - 86_400_000, ended: Date.now() - 79_000_000, cleaned: true,
  })

  const stopTry1 = await c.waitFor(qStop.id, x => (x.cleanup?.tries ?? 0) === 1)
  const doneTry1 = await c.waitFor(qDone.id, x => (x.cleanup?.tries ?? 0) === 1)
  for (const [label, q1] of [["stopped", stopTry1], ["delivered", doneTry1]] as const) {
    need(q1.closed === true && q1.cleaned === false, `${label} old quest must set closed:true and cleaned:false on retryable first pass, got ${JSON.stringify(q1)}`)
    need(!!q1.cleanup?.next && q1.cleanup.left.some(x => x.kind === "server"), `${label} old quest must record next retry and server left-over, got ${JSON.stringify(q1.cleanup)}`)
  }
  need(existsSync(wtStop) && existsSync(wtDone), "Worktrees must stay while server is away.")
  need(readFakeThread(tStop)?.settled === false && readFakeThread(tDone)?.settled === false, "Threads must stay unsettled while server is away.")

  // Server comes back: normal finish() retries settle the threads and remove the worktrees.
  world.offlineServers = false
  syncServerLoads()

  const stopFinal = await c.waitFor(qStop.id, x => !!x.cleaned)
  const doneFinal = await c.waitFor(qDone.id, x => !!x.cleaned)
  need((stopFinal.cleanup?.tries ?? 0) >= 2 && stopFinal.cleanup?.next === undefined && stopFinal.cleanup?.left.length === 0,
    `Expected old stopped quest cleaned on retry, got ${JSON.stringify(stopFinal.cleanup)}`)
  need((doneFinal.cleanup?.tries ?? 0) >= 2 && doneFinal.cleanup?.next === undefined && doneFinal.cleanup?.left.length === 0,
    `Expected old delivered quest cleaned on retry, got ${JSON.stringify(doneFinal.cleanup)}`)
  need(readFakeThread(tStop)?.settled === true && readFakeThread(tDone)?.settled === true, "Threads must be settled after server returns.")
  need(!existsSync(wtStop) && !existsSync(wtDone), "Safe worktrees must be removed after server returns.")

  const heroAfter = c.store.get("leader", hero.id)!
  need(heroAfter.xp === 40 && heroAfter.delivered === 1, `Leader points must not change on old quest retry, got xp=${heroAfter.xp} delivered=${heroAfter.delivered}`)
  const remoteRef = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q43-1-keep"]).trim()
  need(remoteRef === "refs/heads/ichor/q43-1-keep", `Remote branch of old stopped quest must stay on origin, got: ${remoteRef}`)
})
