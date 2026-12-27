/** A replacement can start even when the previous builder only pushed a branch. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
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
function pickup(lookup: string, race = "") {
  const script = `set -e
git() {
  ${race}
  if [ "$1" = ls-remote ]; then shift; ${lookup}; else command git "$@"; fi
}
${PICKUP}`
  return Bun.spawnSync(["bash", "-c", script], { cwd: home, env })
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
  console.log("Recovered merged, pushed and parked work. A failed remote, stale pickup and concurrent save all preserved the later ref.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
