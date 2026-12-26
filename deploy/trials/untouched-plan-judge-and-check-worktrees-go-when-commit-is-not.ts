/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { need, root } from "../trial-root.ts"
import { t3Home, gitCmd, scenario } from "../trial-kit.ts"

await scenario("untouched plan, judge and check worktrees go when commit is not on origin while modified or builder ones stay", async c => {
  const p = c.project({ push: "alone" })
  const projDir = `${root}/ichor/projects/${p.id}`
  mkdirSync(dirname(projDir), { recursive: true })
  gitCmd(["clone", "-q", p.url, projDir])

  // Create a local commit C that is NOT on any origin branch (as happens when a quest/builder branch was already gone or force-pushed).
  gitCmd(["checkout", "-q", "--detach", "origin/main"], projDir)
  writeFileSync(join(projDir, "off-origin.txt"), "not on origin\n")
  gitCmd(["add", "off-origin.txt"], projDir)
  gitCmd(["commit", "-q", "-m", "Commit not on origin"], projDir)
  const offOrigin = gitCmd(["rev-parse", "HEAD"], projDir).trim()
  gitCmd(["checkout", "-q", "main"], projDir)

  // Worktrees that MUST be removed (clean, untouched plan/judge/check/task-check):
  const wtPlan = `${t3Home}/worktrees/q53-plan`
  const wtJudge = `${t3Home}/worktrees/q53-judge`
  const wtCheck = `${t3Home}/worktrees/q53-check`
  const wtTaskCheck = `${t3Home}/worktrees/q53-3-check`
  const wtCheckViaOrigin = `${t3Home}/worktrees/q53-4-check-jump`
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-plan-1", wtPlan, offOrigin], projDir)
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-judge-2", wtJudge, offOrigin], projDir)
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-check-1", wtCheck, offOrigin], projDir)
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-3-check-1si6m", wtTaskCheck, offOrigin], projDir)
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-4-check-jump", wtCheckViaOrigin, offOrigin], projDir)
  // Switching to an origin commit and back to start commit leaves only start + origin commits in HEAD log -> still removable.
  gitCmd(["reset", "-q", "--hard", "origin/main"], wtCheckViaOrigin)
  gitCmd(["reset", "-q", "--hard", offOrigin], wtCheckViaOrigin)

  // Worktrees that MUST STAY:
  const wtCheckCommitted = `${t3Home}/worktrees/q53-5-check-commit`
  const wtCheckResetBack = `${t3Home}/worktrees/q53-6-check-reset`
  const wtCheckNoLog = `${t3Home}/worktrees/q53-7-check-nolog`
  const wtCheckDirty = `${t3Home}/worktrees/q53-8-check-dirty`
  const wtBuilder = `${t3Home}/worktrees/q53-1-builder`
  const wtBadMiddle = `${t3Home}/worktrees/q53-1-bad-check`

  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-5-check-commit", wtCheckCommitted, offOrigin], projDir)
  writeFileSync(join(wtCheckCommitted, "extra.txt"), "local commit\n")
  gitCmd(["add", "extra.txt"], wtCheckCommitted)
  gitCmd(["commit", "-q", "-m", "Unpushed check commit"], wtCheckCommitted)

  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-6-check-reset", wtCheckResetBack, offOrigin], projDir)
  writeFileSync(join(wtCheckResetBack, "wip.txt"), "committed then reset\n")
  gitCmd(["add", "wip.txt"], wtCheckResetBack)
  gitCmd(["commit", "-q", "-m", "Dropped unpushed commit"], wtCheckResetBack)
  gitCmd(["reset", "-q", "--hard", offOrigin], wtCheckResetBack)

  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-7-check-nolog", wtCheckNoLog, offOrigin], projDir)
  const noLogGitDir = gitCmd(["rev-parse", "--git-dir"], wtCheckNoLog).trim()
  rmSync(join(noLogGitDir, "logs", "HEAD"), { force: true })

  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-8-check-dirty", wtCheckDirty, offOrigin], projDir)
  writeFileSync(join(wtCheckDirty, "dirty.txt"), "uncommitted\n")

  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-1-11oab", wtBuilder, offOrigin], projDir)
  gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-1-abc-check-xyz", wtBadMiddle, offOrigin], projDir)

  const q = c.store.save("quest", {
    id: c.store.newId(), n: 53, project: p.id, title: "Readonly rule 4 exception", goal: "Remove untouched readonly worktrees",
    state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
  })

  const done = await c.waitFor(q.id, x => !!x.cleaned)
  need(done.cleanup?.tries === 1 && done.cleanup.next === undefined, `Expected final cleanup on try 1, got ${JSON.stringify(done.cleanup)}`)

  for (const [label, wtPath] of [
    ["plan", wtPlan],
    ["judge", wtJudge],
    ["short check", wtCheck],
    ["task check", wtTaskCheck],
    ["check via origin", wtCheckViaOrigin],
  ] as const) {
    need(!existsSync(wtPath), `Untouched ${label} worktree should be removed: ${wtPath}`)
  }

  const kept = done.cleanup.left.filter(x => x.kind === "worktree")
  for (const [label, wtPath, match] of [
    ["check with new commit", wtCheckCommitted, /not on origin/i],
    ["check with unpushed commit in reflog", wtCheckResetBack, /not on origin/i],
    ["check with missing HEAD reflog", wtCheckNoLog, /not on origin/i],
    ["check with uncommitted changes", wtCheckDirty, /uncommitted/i],
    ["builder with commit not on origin", wtBuilder, /not on origin/i],
    ["non-numeric check branch", wtBadMiddle, /not on origin/i],
  ] as const) {
    need(existsSync(wtPath), `${label} worktree must stay on disk: ${wtPath}`)
    const rec = kept.find(x => x.path === wtPath)
    need(rec && rec.final === true && match.test(rec.why),
      `${label} worktree must be named in cleanup.left (${match}), got ${JSON.stringify(kept)}`)
  }
})
