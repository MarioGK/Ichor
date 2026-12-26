/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { need, root } from "../trial-root.ts"
import { t3Home, gitCmd, quests, readFakeThread, scenario } from "../trial-kit.ts"

await scenario("an old cleaned quest is done once and not twice", async c => {
  const p = c.project({ push: "alone" })
  const projDir = `${root}/ichor/projects/${p.id}`
  mkdirSync(dirname(projDir), { recursive: true })
  gitCmd(["clone", "-q", p.url, projDir])

  // Push a remote branch for an old stopped quest; sweepOld must NOT delete it.
  gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q42-1-keep"], projDir)
  const wtOld = `${t3Home}/worktrees/q42-old-safe`
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q42-1-keep", wtOld, "origin/ichor/q42-1-keep"], projDir)

  const tOld = `thr-q42-${c.store.newId()}`
  mkdirSync(`${t3Home}/threads`, { recursive: true })
  writeFileSync(`${t3Home}/threads/${tOld}.json`, JSON.stringify({
    threadId: tOld, projectDir: projDir, title: "[Q42][T1][BUILDER] Old work", status: "completed",
    link: `t3://trial/${tOld}`, branch: "ichor/q42-1-keep", worktree: wtOld, updatedAt: new Date().toISOString(), settled: false,
  }))

  const qOld = c.store.save("quest", {
    id: c.store.newId(), n: 42, project: p.id, title: "Old stopped quest", goal: "Swept once",
    state: "stopped", round: 1, at: Date.now() - 86_400_000, ended: Date.now() - 80_000_000, closed: true, cleaned: true,
  })

  const swept = await c.waitFor(qOld.id, x => !!x.cleanup)
  need(swept.cleaned === true && swept.cleanup?.tries === 1 && swept.cleanup.next === undefined,
    `Expected old quest cleaned once with record, got ${JSON.stringify(swept.cleanup)}`)
  need(readFakeThread(tOld)?.settled === true, "Old quest's unsettled thread must be settled.")
  need(!existsSync(wtOld), "Old quest's safe worktree must be removed.")
  const remoteRef = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q42-1-keep"]).trim()
  need(remoteRef === "refs/heads/ichor/q42-1-keep", `Remote branch of old stopped quest must NOT be deleted, got: ${remoteRef}`)

  // Add another safe worktree afterwards and tick repeatedly: the cleanup record must prevent a second run.
  const wtLater = `${t3Home}/worktrees/q42-later`
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q42-2-later", wtLater, "origin/main"], projDir)
  let saves = 0
  const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === qOld.id) saves++ })
  for (let i = 0; i < 6; i++) { quests.tick(); await Bun.sleep(40) }
  off()
  need(saves === 0, `Old cleaned quest must not be cleaned twice (saw ${saves} saves).`)
  need(existsSync(wtLater), "Second pass must not run once cleanup record exists.")
})
