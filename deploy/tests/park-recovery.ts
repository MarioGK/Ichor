/** An Agent37 checkout keeps its original GitHub URL. Only Ichor's relay may expand it. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "park-recovery-"))
const relay = "https://ichor.example.invalid"
Object.assign(process.env, { ICHOR_TEST: "1", ICHOR_HOME: home, ICHOR_ORIGIN: relay })
const { writerSnapshot, park, parkedRef, PICKUP } = await import("../../src/park.ts")
const { terminal } = await import("../../src/worker-terminal-probe.ts")
const { save } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const s: Server = { id: "worker", on: true, ssh: null, rented: { instance: "test", project: "p", made: 1, state: "awake" } }
const env = { HOME: home, PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: "1" }
const checkout = home + "/ichor/projects/p", work = home + "/worker", branch = "ichor/q45-1-abc"
const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { env, encoding: "utf8", stdio: "pipe" }).trim()
byAgent.run = async (_, script, vars) => {
  const r = Bun.spawnSync(["bash", "-c", script], { env: { ...env, ...vars } })
  return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
}
try {
  mkdirSync(checkout, { recursive: true })
  git("init", "-qb", "main")
  writeFileSync(checkout + "/file", "base")
  git("add", "file")
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base")
  git("worktree", "add", "-qb", branch, work)
  const remote = "https://github.com/team/demo.git", expanded = relay + "/relay/git/team/demo.git"
  git("remote", "add", "origin", remote)
  const snapshot = (url = remote, server = s) => writerSnapshot(server, "p", url, branch, work)
  const failures: string[] = []
  for (const prefix of ["https://github.com/", "git@github.com:", "ssh://git@github.com/"]) {
    git("config", "--global", "--add", "url." + relay + "/relay/git/.insteadOf", prefix)
    const url = prefix + "team/demo.git"
    git("remote", "set-url", "origin", url)
    assert.equal(git("remote", "get-url", "origin"), expanded)
    if (!await snapshot(url)) failures.push("approved relay rejected " + prefix)
  }
  git("remote", "set-url", "origin", remote)
  assert.equal(await snapshot(remote, { ...s, rented: undefined }), undefined)
  assert.equal(await snapshot(remote, { ...s, rented: { ...s.rented!, project: "other" } }), undefined)
  git("remote", "set-url", "origin", expanded)
  assert.equal(await snapshot(), undefined)
  git("remote", "set-url", "origin", remote)
  git("config", "remote.origin.pushurl", "https://other.invalid/team/demo.git")
  assert.equal(await snapshot(), undefined)
  git("config", "--unset", "remote.origin.pushurl")
  git("config", "url.https://other.invalid/.insteadOf", "https://github.com/team/")
  assert.equal(await snapshot(), undefined)

  mkdirSync(home + "/.t3/userdata", { recursive: true })
  const db = new Database(home + "/.t3/userdata/statev2.sqlite", { create: true })
  db.exec(`CREATE TABLE projection_projects(project_id, workspace_root, deleted_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, deleted_at, payload_json);
    CREATE TABLE orchestration_v2_projection_runs(thread_id, status, run_id);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id, status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json);
    INSERT INTO orchestration_v2_projection_runs VALUES('old','failed','first');`)
  db.run("INSERT INTO projection_projects VALUES('project',?,NULL)", [checkout])
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES('old','project',NULL,?)", [JSON.stringify({ branch, worktreePath: work })])
  db.close()
  const revision = () => execFileSync("bash", ["-c", terminal], {
    env: { ...env, ID: "p", BRANCH: branch, THREAD: "old" }, encoding: "utf8",
  }).trim()
  const revisions = [revision()]
  writeFileSync(work + "/file", "first")
  revisions.push(revision())
  git("-C", work, "add", "file")
  revisions.push(revision())
  writeFileSync(work + "/file", "other")
  revisions.push(revision())
  writeFileSync(work + "/new\nfile", "untracked")
  revisions.push(revision())
  writeFileSync(work + "/new\nfile", "different")
  revisions.push(revision())
  assert.equal(revision(), revisions.at(-1))
  if (new Set(revisions).size !== revisions.length) failures.push("late edits reused the original pickup revision")
  assert.deepEqual(failures, [])
  const bare = home + "/copy.git"
  git("init", "--bare", "-q", bare)
  git("remote", "set-url", "origin", bare)
  git("push", "-q", "origin", "main")
  save("project", { id: "p", url: bare, name: "Example", branch: "main", servers: [], rule: "any", push: "ask",
    models: { god: "", leader: "", judge: "", party: "", helper: "" } })
  const run = { server: s.id, started: 1, branch, thread: "old", link: "", model: "fixture" }
  const keep = (token: string) => park(s, run, undefined, { project: "p", revision: token.split(" ")[1]! })
  const earlier = revision()
  const saved = await keep(earlier)
  assert.ok(saved.ok && saved.commit, saved.why)
  assert.equal(git("-C", bare, "show", saved.commit + ":file"), "other")
  assert.equal(git("-C", bare, "show", saved.commit + ":new\nfile"), "different")
  assert.equal((await keep(earlier)).commit, saved.commit)
  const pickup = (copy: string) => Bun.spawnSync(["bash", "-ec", PICKUP], { cwd: checkout,
    env: { ...env, B: "main", NEW: "retry-parked", OLD: branch, PARKED: parkedRef(run), EXPECTED_COPY: copy } })
  assert.ok(pickup(saved.commit).success)
  writeFileSync(work + "/file", "even later")
  assert.equal((await keep(earlier)).ok, false)
  assert.equal(git("-C", bare, "rev-parse", parkedRef(run)), saved.commit)
  const next = await keep(revision())
  assert.ok(next.ok && next.commit && next.commit !== saved.commit, next.why)
  assert.equal(pickup(saved.commit).success, false)
  assert.equal(pickup(next.commit).success, false)
  assert.equal(git("-C", bare, "show", parkedRef(run) + ":file"), "even later")
  assert.equal(git("-C", bare, "show", "retry-parked:file"), "other")
  assert.equal(git("-C", work, "show", ":file"), "first")
  console.log("A stale revision and two mismatched pickups failed closed. Both copies and the original index survived.")
  console.log("Three authorized GitHub rewrites accepted. Foreign fetch, push, project and raw origins rejected.")
  console.log("Six distinct terminal revisions for clean, staged, unstaged and untracked changes at one HEAD.")
} finally {
  byAgent.run = undefined
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
