/** A replacement can start even when the previous builder only pushed a branch. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const home = mkdtempSync("/tmp/ichor-pickup-")
Object.assign(process.env, { ICHOR_TEST: "1", ICHOR_HOME: join(home, "state") })
const { PICKUP } = await import("../../src/park.ts")
const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", B: "quest", OLD: "builder", NEW: "retry-parked", PARKED: "refs/ichor/parked/thread" }
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd: home, env })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString().trim()
}
function pickup(lookup: string, race = "", inputs: Record<string, string> = {}) {
  const script = `set -e
git() {
  ${race}
  if [ "$1" = ls-remote ]; then shift; ${lookup}; else command git "$@"; fi
}
${PICKUP}`
  return Bun.spawnSync(["bash", "-c", script], { cwd: home, env: { ...env, ...inputs } })
}
try {
  git("init", "--bare", "remote.git")
  git("init", "-b", "quest")
  git("config", "user.name", "Test")
  git("config", "user.email", "test@localhost")
  git("remote", "add", "origin", "remote.git")
  git("commit", "--allow-empty", "-m", "base")
  git("push", "origin", "quest", "HEAD:refs/heads/builder")

  // Simulate a silent failure on the filtered query only.
  const lookup = 'if [ "${!#}" = "$PARKED" ]; then return 1; fi; command git ls-remote "$@"'
  const merged = pickup(lookup)
  assert.equal(merged.exitCode, 0, merged.stderr.toString())
  assert.equal(merged.stdout.toString().trim(), "@none")
  git("commit", "--allow-empty", "-m", "unfinished")
  git("push", "origin", "HEAD:refs/heads/builder")
  const failed = pickup("return 128")
  assert.notEqual(failed.exitCode, 0)
  assert.match(failed.stderr.toString(), /ls-remote exited 128/)
  assert.equal(git("ls-remote", "origin", "refs/heads/retry-parked"), "")
  const pushed = pickup(lookup)
  assert.equal(pushed.exitCode, 0, pushed.stderr.toString())
  assert.equal(pushed.stdout.toString().trim(), "@from " + git("rev-parse", "HEAD"))
  assert.equal(git("--git-dir=remote.git", "rev-parse", "refs/heads/retry-parked"), git("rev-parse", "HEAD"))
  git("commit", "--allow-empty", "-m", "parked changes")
  git("push", "origin", "HEAD:refs/ichor/parked/thread")
  const stale = pickup(lookup)
  assert.notEqual(stale.exitCode, 0, "an existing pickup cannot swallow a newer parked change")
  assert.equal(git("--git-dir=remote.git", "rev-parse", env.PARKED), git("rev-parse", "HEAD"))
  git("push", "origin", "--delete", "retry-parked")
  const snapshot = pickup(lookup)
  assert.equal(snapshot.exitCode, 0, snapshot.stderr.toString())
  assert.equal(snapshot.stdout.toString().trim(), "@from " + git("rev-parse", "HEAD"))
  assert.equal(git("ls-remote", "origin", env.PARKED), "")
  // A later save may win between checking the old pickup and retiring its ref.
  git("push", "origin", "HEAD:" + env.PARKED)
  git("commit", "--allow-empty", "-m", "late parked work")
  const race = pickup(lookup, 'if [ "$1" = push ]; then command git push -q origin "HEAD:$PARKED"; fi')
  assert.notEqual(race.exitCode, 0)
  assert.equal(git("--git-dir=remote.git", "rev-parse", env.PARKED), git("rev-parse", "HEAD"))
  const remote = (...args: string[]) => git("--git-dir=remote.git", ...args)
  const tip = (ref: string) => remote("rev-parse", ref)
  const dest = "refs/heads/" + env.NEW
  const tracking = "refs/remotes/origin/" + env.NEW
  const base = tip("quest")
  const saved = tip(env.PARKED)
  const branch = tip("builder")
  const ok = (output: string, hook = "", inputs = {}) => {
    const r = pickup(lookup, hook, inputs)
    assert.equal(r.exitCode, 0, r.stderr.toString())
    assert.equal(r.stdout.toString().trim(), output)
  }
  const refuses = (reason: RegExp, hook = "", inputs = {}) => {
    const r = pickup(lookup, hook, inputs)
    assert.notEqual(r.exitCode, 0)
    assert.equal(r.stdout.toString(), "")
    assert.match(r.stderr.toString(), reason)
    assert.doesNotMatch(r.stderr.toString(), /PRIVATE/)
  }

  // Only the remote lost the retry. A stale tracking ref used to retire
  // the last saved copy without ever restoring the published branch.
  remote("update-ref", "-d", dest)
  git("update-ref", tracking, saved)
  const interrupted = pickup(lookup, 'if [ "$1" = push ]; then command git "$@" || exit 90; exit 91; fi')
  assert.equal(interrupted.exitCode, 91)
  assert.equal(tip(dest), saved)
  assert.equal(tip(env.PARKED), saved)
  git("update-ref", "-d", tracking)
  refuses(/destination/, 'if [ "$1" = push ]; then command git --git-dir=remote.git update-ref "refs/heads/$NEW" "$BASE"; fi', { BASE: base })
  assert.equal(tip(dest), base)
  assert.equal(tip(env.PARKED), saved)
  remote("update-ref", dest, saved)
  ok("@from " + saved)
  assert.equal(git("ls-remote", "origin", env.PARKED), "")
  ok("@from " + saved, 'if [ "$1" = push ]; then exit 92; fi')
  assert.equal(tip(dest), saved)

  remote("update-ref", "-d", dest)
  refuses(/required save missing/, "", { EXPECTED_COPY: saved })
  refuses(/snapshot missing/, "", { SNAPSHOT: saved })
  assert.equal(git("ls-remote", "origin", dest), "")
  remote("update-ref", env.PARKED, saved)
  refuses(/revision mismatch/, "", { SNAPSHOT: branch })
  refuses(/merge-base/, 'if [ "$1" = merge-base ]; then echo PRIVATE >&2; return 128; fi')
  refuses(/push failed/, 'if [ "$1" = push ]; then echo PRIVATE >&2; return 128; fi')
  assert.equal(tip(env.PARKED), saved)
  // Another publisher creates an ancestor which an ordinary push would
  // fast-forward. The losing process must not replace even this revision.
  refuses(/destination/, 'if [ "$1" = push ]; then command git push -q origin "$BASE:refs/heads/$NEW"; fi', { BASE: base })
  assert.equal(tip(dest), tip("quest"))
  assert.equal(tip(env.PARKED), saved)
  remote("update-ref", "-d", dest)
  ok("@from " + saved, 'if [ "$1" = push ]; then command git "$@" || exit 93; return 128; fi', { EXPECTED_COPY: saved })
  assert.equal(tip(env.PARKED), saved)
  assert.equal(tip(dest), saved)
  remote("update-ref", "-d", dest)

  // This object exists only at the remote. A failed fetch cannot silently
  // select the old branch, even though its commit is available locally.
  const unseen = remote("-c", "user.name=Test", "-c", "user.email=test@localhost",
    "commit-tree", tip(saved + "^{tree}"), "-p", saved, "-m", "remote only")
  remote("update-ref", env.PARKED, unseen)
  refuses(/fetch failed/, 'if [ "$1" = fetch ]; then echo PRIVATE >&2; return 128; fi')
  assert.equal(tip(env.PARKED), unseen)
  assert.equal(git("ls-remote", "origin", dest), "")
  ok("@from " + unseen)
  assert.equal(tip(dest), unseen)
  remote("update-ref", "-d", dest)

  // Two independent edits must merge even when a checkout would overwrite
  // local changes. Leave the original branch, staged and unstaged bytes alone.
  const edit = (file: string, contents: string) => {
    writeFileSync(join(home, file), contents)
    git("add", file)
    git("commit", "-m", contents)
    return git("rev-parse", "HEAD")
  }
  const left = edit("shared", "parked text")
  git("push", "origin", "HEAD:" + env.PARKED)
  git("checkout", "-b", "other", branch)
  const right = edit("separate", "branch text")
  git("push", "origin", "HEAD:refs/heads/builder")
  const path = join(home, "shared")
  writeFileSync(path, "index")
  git("add", "shared")
  writeFileSync(path, "working")
  refuses(/merge-tree/, 'if [ "$1" = merge-tree ]; then echo PRIVATE >&2; return 128; fi')
  assert.equal(tip(env.PARKED), left)
  const combined = pickup(lookup)
  assert.equal(combined.exitCode, 0, combined.stderr.toString())
  const joined = tip(dest)
  assert.equal(combined.stdout.toString().trim(), "@from " + joined)
  assert.equal(remote("show", "-s", "--format=%P", joined), left + " " + right)
  assert.equal(remote("show", joined + ":shared"), "parked text")
  assert.equal(remote("show", joined + ":separate"), "branch text")
  assert.equal(git("symbolic-ref", "--short", "HEAD"), "other")
  assert.equal(git("show", ":shared"), "index")
  assert.equal(readFileSync(path, "utf8"), "working")
  ok("@from " + joined, 'if [ "$1" = commit-tree ] || [ "$1" = push ]; then exit 94; fi')

  // Ichor's split-file preview returns success without a tree ID.
  remote("update-ref", "-d", dest)
  remote("update-ref", env.PARKED, left)
  ok("@from " + joined, 'if [ "$1" = merge-tree ]; then return 0; fi')
  assert.equal(tip(dest), joined)
  assert.equal(git("show", ":shared"), "index")
  assert.equal(readFileSync(path, "utf8"), "working")
  assert.equal(git("worktree", "list", "--porcelain").split("worktree ").length, 2)

  const clash = edit("shared", "other text")
  git("push", "origin", "HEAD:refs/heads/builder")
  remote("update-ref", "-d", dest)
  const immutable = "refs/ichor/parked/writer-" + left
  remote("update-ref", immutable, left)
  const snapshotInputs = { SNAPSHOT: left, PARKED: immutable }
  for (let i = 0; i < 2; i++) {
    ok("@conflict builder\n@from " + left, "", snapshotInputs)
    assert.equal(tip(dest), left)
    assert.equal(tip(immutable), left)
    assert.equal(tip("builder"), clash)
    assert.equal(remote("show", dest + ":shared"), "parked text")
    assert.equal(remote("show", "builder:shared"), "other text")
  }
  console.log("Interrupted and repeated pickup kept the published commit. Concurrent publication preserved both tips.")
  console.log("Merged independent files without checkout. Conflicting versions, immutable snapshot and original index survived.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
