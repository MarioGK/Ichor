/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { Kept } from "../../src/quests.ts"
import { need, root } from "../trial-root.ts"
import { t3Home, gitCmd, cleanupMod, t3, scenario } from "../trial-kit.ts"

await scenario("resuming a stopped quest during cleanup keeps its branches and parked refs", async c => {
  const p = c.project({ push: "alone" })
  const projDir = `${root}/ichor/projects/${p.id}`
  mkdirSync(dirname(projDir), { recursive: true })
  gitCmd(["clone", "-q", p.url, projDir])

  const parkedThread = `thr-q52-park-${c.store.newId()}`
  gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q52-1-keep"], projDir)
  gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q52-1-abc-parked"], projDir)
  gitCmd(["push", "-q", "origin", `origin/main:${t3.parkedRef({ thread: parkedThread })}`], projDir)

  const wt = `${t3Home}/worktrees/q52-stopped`
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q52-1-keep", wt, "origin/ichor/q52-1-keep"], projDir)

  const ended = Date.now() - 5_000
  const q = c.store.save("quest", {
    id: c.store.newId(), n: 52, project: p.id, title: "Stopped then resumed", goal: "Keep refs when resumed mid-cleanup",
    state: "stopped", round: 1, at: Date.now() - 10_000, ended, closed: true, cleaned: false, threads: [parkedThread],
  } as Kept)

  // Start cleanQuest with a deletion callback, and press Try again immediately while cleanQuest is awaiting the server.
  let deleteCalled = false
  const inFlight = cleanupMod.cleanQuest(q, { after: async () => { deleteCalled = true } })
  c.act(q, "again")
  await inFlight

  need(!deleteCalled, "Branch deletion must not run after a stopped quest is resumed with Try again.")
  const resumed = c.store.get("quest", q.id)!
  need((resumed.state === "posted" || resumed.state === "planning") && !resumed.cleaned && !resumed.ended, `Expected resumed quest active, got ${JSON.stringify(resumed)}`)
  need(existsSync(wt), "Worktree must stay when quest is resumed mid-cleanup.")
  const refs = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q52-*", t3.parkedRef({ thread: parkedThread })]).trim().split("\n").filter(Boolean)
  need(
    refs.includes("refs/heads/ichor/q52-1-keep")
    && refs.includes("refs/heads/ichor/q52-1-abc-parked")
    && refs.includes(t3.parkedRef({ thread: parkedThread })),
    `All refs must remain intact when quest is resumed, saw: ${JSON.stringify(refs)}`,
  )

  // Even if stopped a second time (new ended timestamp) while an older cleanup is in flight, stillOver() rejects it.
  const ended2 = Date.now()
  const qAgain = c.store.save("quest", { ...resumed, state: "stopped", ended: ended2, closed: true, cleaned: false, threads: [parkedThread] } as Kept)
  let deleteCalled2 = false
  const inFlight2 = cleanupMod.cleanQuest(qAgain, { after: async () => { deleteCalled2 = true } })
  c.store.save("quest", { ...qAgain, ended: ended2 + 1 })
  await inFlight2
  need(!deleteCalled2, "Branch deletion must not run when quest ended timestamp changed mid-cleanup.")

  // Once stopped for good, finish() removes the safe worktree and deletes only -parked branch + parked ref (keeps ichor/q52-1-keep).
  const stoppedDone = await c.waitFor(qAgain.id, x => !!x.cleaned)
  need(stoppedDone.cleanup?.left.length === 0 && !existsSync(wt), `Expected stopped quest worktree removed, got ${JSON.stringify(stoppedDone.cleanup)}`)
  const refsAfterStop = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q52-*", t3.parkedRef({ thread: parkedThread })]).trim().split("\n").filter(Boolean)
  need(refsAfterStop.length === 1 && refsAfterStop[0] === "refs/heads/ichor/q52-1-keep",
    `Stopped quest must delete only -parked branch and parked ref, still found: ${JSON.stringify(refsAfterStop)}`)
})
