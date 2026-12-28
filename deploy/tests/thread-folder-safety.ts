import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { spawnGroup, tracker } from "../side.ts"
import type { Server } from "../../src/types.ts"

const root = process.env.ICHOR_FOLDER_FIXTURE
if (!root) {
  const track = tracker()
  const tmp = realpathSync(mkdtempSync("/tmp/ichor-folder-"))
  track.addDir(tmp)
  const child = spawnGroup([process.execPath, import.meta.path], {
    inherit: true,
    env: {
      PATH: process.env.PATH!, HOME: tmp, T3CODE_HOME: tmp + "/t3", ICHOR_HOME: tmp + "/data",
      ICHOR_FOLDER_FIXTURE: tmp, ICHOR_TEST: "1", GIT_CONFIG_NOSYSTEM: "1",
    },
  })
  track.addChild(child)
  const code = await child.exited
  track.dropChild(child)
  assert(track.cleanDir(tmp))
  process.exit(code)
}
assert(root.startsWith("/tmp/ichor-folder-") && process.env.HOME === root && process.env.T3CODE_HOME === root + "/t3")
assert(!process.env.TS_KEY && !process.env.TS_KEY_FILE)
const { runWorktreeCleanup } = await import("../../src/cleanup.ts")
const server: Server = { id: "local", on: true, ssh: null }
const repo = root + "/ichor/projects/example"
const remote = root + "/origin.git"
const wt = root + "/t3/worktrees/task"
const branch = "ichor/q59-2-example"
const sweep = (unsettled: string[] = []) => runWorktreeCleanup(server, "example", { mode: "quest", questN: 59, unsettled })
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
mkdirSync(repo, { recursive: true })
mkdirSync(root + "/t3/worktrees", { recursive: true })
writeFileSync(root + "/.gitconfig", "[user]\nname = Fixture\nemail = fixture@localhost\n")
git(root, "init", "-q", "--bare", "-b", "main", remote)
git(repo, "init", "-q", "-b", "main")
git(repo, "remote", "add", "origin", remote)
writeFileSync(repo + "/file", "saved")
git(repo, "add", "file")
git(repo, "commit", "-qm", "base")
const base = git(repo, "rev-parse", "HEAD")
git(repo, "commit", "-q", "--allow-empty", "-m", "saved")
git(repo, "push", "-q", "origin", "main")
git(repo, "worktree", "add", "-q", "-b", branch, wt)
const head = git(wt, "rev-parse", "HEAD")

// Exercise the original API before loading the new helper. A server-side
// upload-pack changes HEAD to another clean, published commit during fetch.
const hook = root + "/upload"
function duringRemote(command: string) {
  writeFileSync(hook, `#!/bin/sh
set -e
unset GIT_DIR GIT_WORK_TREE
${command}
exec git upload-pack "$@"
`, { mode: 0o755 })
  git(repo, "config", "remote.origin.uploadpack", hook)
}
duringRemote(`git -C "${wt}" reset -q --hard ${base}`)
const changed = await sweep()
assert.equal(git(repo, "rev-parse", branch), base, "fixture must move HEAD during fetch")
assert(existsSync(wt) && !changed.removed.length, "cleanup removed a checkout whose HEAD changed during inspection")
git(repo, "config", "--unset", "remote.origin.uploadpack")
git(wt, "reset", "-q", "--hard", head)
console.log("Changed HEAD during fetch preserved the worktree")

const { checkSavedThread } = await import("../../src/thread-safety.ts")
const saved = (commit = head) => checkSavedThread(server, "example", branch, wt, commit)
assert.deepEqual(await saved(), { ok: true })
assert(existsSync(wt))
git(remote, "update-ref", "refs/heads/main", base)
assert(!(await saved()).ok, "stale origin/main cannot prove HEAD is still saved")
git(remote, "update-ref", "refs/heads/main", head)
assert(!(await checkSavedThread(server, "example", branch, wt + "-wrong", head)).ok)
assert(!(await checkSavedThread(server, "example", branch + "-wrong", wt, head)).ok)
assert.equal((await sweep([branch])).kept[0]?.final, false)
async function protectedWork() {
  assert(!(await saved()).ok)
  const r = await sweep()
  assert(r.ok && !r.removed.length && r.kept.length === 1 && existsSync(wt), JSON.stringify(r))
}
writeFileSync(wt + "/draft", "local")
await protectedWork()
unlinkSync(wt + "/draft")
writeFileSync(wt + "/file", "local")
await protectedWork()
git(wt, "restore", "file")
const admin = git(wt, "rev-parse", "--absolute-git-dir")
for (const name of ["MERGE_HEAD", "index.lock"]) {
  writeFileSync(admin + "/" + name, head + "\n")
  await protectedWork()
  unlinkSync(admin + "/" + name)
}
git(repo, "worktree", "lock", wt)
await protectedWork()
git(repo, "worktree", "unlock", wt)
git(wt, "commit", "-q", "--allow-empty", "-m", "local only")
const local = git(wt, "rev-parse", "HEAD")
await protectedWork()
git(wt, "reset", "-q", "--hard", head)
assert(!(await saved(local)).ok, "a published HEAD cannot vouch for a local task commit")
console.log("Dirty, locked, protected and unpublished work survived")

renameSync(admin + "/gitdir", admin + "/interrupted")
assert(!(await sweep()).ok && !(await saved()).ok && existsSync(wt))
renameSync(admin + "/interrupted", admin + "/gitdir")
duringRemote(`if [ -e "${root}/fetched" ]; then touch "${admin}/index.lock"; else touch "${root}/fetched"; fi`)
const late = await sweep()
assert(late.ok && late.kept.length === 1 && existsSync(admin + "/index.lock"), JSON.stringify(late))
unlinkSync(admin + "/index.lock")
git(repo, "config", "--unset", "remote.origin.uploadpack")
const first = await sweep()
assert.deepEqual(first.removed, [{ path: wt, branch }])
assert(!existsSync(wt) && (await saved()).ok)
assert.deepEqual(await sweep(), { ok: true, kept: [], removed: [] })
assert.equal(git(repo, "rev-parse", branch), head)
git(repo, "update-ref", "refs/heads/" + branch, local)
assert(!(await saved()).ok, "missing checkout still has unpublished work")
assert(!(await checkSavedThread(server, "example", branch + "-missing", null)).ok)
console.log("Interrupted inspection and late lock preserved work, retry removed once and preserved the branch")
const paths = new Map<number, string>()
for (const n of [1, 10, 11, 12]) {
  const path = root + "/t3/worktrees/q" + n
  paths.set(n, path)
  git(repo, "worktree", "add", "-q", "-b", "ichor/q" + n + "-work", path)
}
writeFileSync(paths.get(11)! + "/draft", "unsaved")
const batch = await runWorktreeCleanup(server, "example", {
  mode: "batch", quests: [1, 11, 12], unsettled: ["refs/heads/ichor/q12-work"],
})
assert(batch.ok, JSON.stringify(batch))
assert.deepEqual(batch.removed, [{ questN: 1, branch: "ichor/q1-work", path: paths.get(1)! }])
assert.deepEqual(batch.kept.map(x => x.questN).sort(), [11, 12])
assert(!existsSync(paths.get(1)!))
for (const n of [10, 11, 12]) assert(existsSync(paths.get(n)!))
assert(!(await checkSavedThread(server, "different", "ichor/q10-work", paths.get(10)!, head)).ok)
console.log("Batch removed q1 only, preserving q10, dirty q11 and protected q12. A different project could not verify the checkout.")
process.exit(0)
