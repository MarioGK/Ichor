/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { need, root } from "../trial-root.ts"
import { t3Home, gitCmd, cleanupMod, refuseSettle, scenario } from "../trial-kit.ts"

await scenario("finish removes builder worktree before deleting origin branches and keeps them during retries", async c => {
  cleanupMod.cleanupTiming.waits = [120, 120, 120]
  const p = c.project({ push: "alone" })
  const projDir = `${root}/ichor/projects/${p.id}`
  mkdirSync(dirname(projDir), { recursive: true })
  gitCmd(["clone", "-q", p.url, projDir])

  // Seed two builder branches on origin whose commits are NOT on origin/main (like a rebased/squashed builder branch).
  const wtA = `${t3Home}/worktrees/q50-builder-a`
  const wtB = `${t3Home}/worktrees/q50-builder-b`
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q50-1-aaa", wtA, "origin/main"], projDir)
  writeFileSync(join(wtA, "a.txt"), "only-on-builder-a\n")
  gitCmd(["add", "a.txt"], wtA)
  gitCmd(["commit", "-q", "-m", "Builder A commit"], wtA)
  gitCmd(["push", "-q", "-u", "origin", "HEAD:ichor/q50-1-aaa"], wtA)

  gitCmd(["worktree", "add", "-q", "-b", "ichor/q50-2-bbb", wtB, "origin/main"], projDir)
  writeFileSync(join(wtB, "b.txt"), "only-on-builder-b\n")
  gitCmd(["add", "b.txt"], wtB)
  gitCmd(["commit", "-q", "-m", "Builder B commit"], wtB)
  gitCmd(["push", "-q", "-u", "origin", "HEAD:ichor/q50-2-bbb"], wtB)
  gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q50"], projDir)

  const tidB = `thr-q50-b-${c.store.newId()}`
  mkdirSync(`${t3Home}/threads`, { recursive: true })
  writeFileSync(`${t3Home}/threads/${tidB}.json`, JSON.stringify({
    threadId: tidB, projectDir: projDir, title: "[Q50][T2][BUILDER] Second", status: "completed",
    link: `t3://trial/${tidB}`, branch: "ichor/q50-2-bbb", worktree: wtB, updatedAt: new Date().toISOString(), settled: false,
  }))
  refuseSettle(tidB, 1)

  const q = c.store.save("quest", {
    id: c.store.newId(), n: 50, project: p.id, title: "Look before deleting", goal: "Remove worktrees before deleting branches",
    state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
  })

  // Try 1: wtA is removed (commit is still on origin/ichor/q50-1-aaa), wtB waits for its thread, and origin branches STAY.
  const try1 = await c.waitFor(q.id, x => (x.cleanup?.tries ?? 0) === 1)
  need(!try1.cleaned && !!try1.cleanup?.next, `Expected retry scheduled on try 1, got ${JSON.stringify(try1)}`)
  need(!existsSync(wtA), "Settled builder worktree whose commit is only on its branch must be removed on try 1.")
  need(existsSync(wtB), "Unsettled builder worktree must stay until its thread settles.")
  const refsAfterTry1 = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q50", "refs/heads/ichor/q50-*"]).trim().split("\n").filter(Boolean)
  need(refsAfterTry1.includes("refs/heads/ichor/q50-2-bbb") && refsAfterTry1.includes("refs/heads/ichor/q50"),
    `Origin branches must remain while cleanup retries are planned, saw: ${JSON.stringify(refsAfterTry1)}`)

  // Try 2: tidB settles, wtB is removed (still finds commit on origin!), and THEN all q50 origin branches are deleted.
  const done = await c.waitFor(q.id, x => !!x.cleaned)
  need(done.cleanup?.tries === 2 && done.cleanup.left.length === 0, `Expected clean finish on try 2, got ${JSON.stringify(done.cleanup)}`)
  need(!existsSync(wtB), "Builder worktree B must be removed on try 2 while its branch is still on origin.")
  const refsAfterDone = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q50", "refs/heads/ichor/q50-*"]).trim()
  need(!refsAfterDone, `Expected all q50 origin branches deleted after final cleanup, still found: ${refsAfterDone}`)

  // Failed branch deletion must NOT save cleaned: true, and retrying must succeed harmlessly.
  const p2 = c.project({ push: "alone" })
  const projDir2 = `${root}/ichor/projects/${p2.id}`
  mkdirSync(dirname(projDir2), { recursive: true })
  gitCmd(["clone", "-q", p2.url, projDir2])
  const wtFail = `${t3Home}/worktrees/q51-fail-del`
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q51-1-aaa", wtFail, "origin/main"], projDir2)
  writeFileSync(join(wtFail, "f.txt"), "only-on-q51\n")
  gitCmd(["add", "f.txt"], wtFail)
  gitCmd(["commit", "-q", "-m", "q51 commit"], wtFail)
  gitCmd(["push", "-q", "-u", "origin", "HEAD:ichor/q51-1-aaa"], wtFail)

  const marker = `${root}/q51-hook-failed-once`
  const hook = join(p2.url, "hooks", "pre-receive")
  writeFileSync(hook, `#!/usr/bin/env bash\nif [ ! -f "${marker}" ]; then touch "${marker}"; echo "temporary push failure" >&2; exit 1; fi\n`)
  chmodSync(hook, 0o755)

  const q2 = c.store.save("quest", {
    id: c.store.newId(), n: 51, project: p2.id, title: "Failed branch delete retries", goal: "Do not mark cleaned if branch delete fails",
    state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
  })
  await c.waitUntil("pre-receive hook rejected first delete", () => existsSync(marker))
  await Bun.sleep(150)
  const afterErr = c.store.get("quest", q2.id)!
  need(!afterErr.cleaned, "cleaned must remain false when branch deletion throws.")
  need(!existsSync(wtFail), "Worktree was already removed before branch deletion failed.")
  const refsStillThere = gitCmd(["--git-dir", p2.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q51-*"]).trim()
  need(refsStillThere === "refs/heads/ichor/q51-1-aaa", `Expected branch still on origin after failed delete, got: ${refsStillThere}`)

  const q2Done = await c.waitFor(q2.id, x => !!x.cleaned, 15_000)
  need(q2Done.cleaned === true, "Quest must become cleaned once retried branch deletion succeeds.")
  const refsGone = gitCmd(["--git-dir", p2.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q51-*"]).trim()
  need(!refsGone, `Expected q51 branch deleted after retry, still found: ${refsGone}`)
})
