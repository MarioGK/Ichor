/** Exercise the real save script against a local bare remote, including older versions of the same file. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const home = mkdtempSync("/tmp/ichor-park-")
Object.assign(process.env, { ICHOR_TEST: "1", ICHOR_HOME: join(home, "state") })
const { park } = await import("../../src/park.ts")
const { byAgent } = await import("../../src/servers.ts")
const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" }
const repo = join(home, "ichor/projects/test"), work = join(home, "task"), remote = join(home, "remote.git")
function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, env })
  if (r.exitCode) throw Error(r.stderr.toString())
  return r.stdout.toString().trim()
}
byAgent.run = async (_, script, vars) => {
  const r = Bun.spawnSync(["bash", "-c", script], { env: { ...env, ...vars }, cwd: home })
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() }
}
const save = () => park({ id: "test", on: true, ssh: null })
try {
  mkdirSync(repo, { recursive: true })
  git(home, "init", "--bare", remote)
  git(repo, "init", "-b", "main")
  git(repo, "config", "user.name", "Test")
  git(repo, "config", "user.email", "test@localhost")
  git(repo, "commit", "--allow-empty", "-m", "base")
  git(repo, "remote", "add", "origin", remote)
  git(repo, "push", "origin", "main")
  git(repo, "worktree", "add", "-b", "task", work)
  const file = join(work, "deploy/smoke.ts"), fixture = readFileSync("deploy/smoke.ts", "utf8")
  mkdirSync(join(work, "deploy"))
  const commit = (text: string) => {
    writeFileSync(file, text)
    git(work, "add", ".")
    git(work, "commit", "-m", "change")
  }
  commit(fixture)
  commit(fixture + "// second\n")
  writeFileSync(file, fixture + "// third\n")
  const before = git(work, "status", "--porcelain"), ref = "refs/ichor/parked/task"
  const first = await save()
  if (!first.ok) throw Error(first.why)
  const saved = git(remote, "rev-parse", ref)
  if (!git(remote, "show", ref + ":deploy/smoke.ts").endsWith("// third") || git(work, "status", "--porcelain") !== before) throw Error("Snapshot or working tree changed.")
  writeFileSync(join(work, "copy.ts"), fixture)
  if ((await save()).ok) throw Error("Fixtures outside the smoke test must still block a push.")
  rmSync(join(work, "copy.ts"))
  const extra = "ghp_" + "z".repeat(36)
  writeFileSync(file, fixture.replace("before", "before " + extra))
  if ((await save()).ok) throw Error("Changing a fixture line must block a push.")
  commit(fixture + extra)
  commit(fixture + "// another\n" + extra)
  writeFileSync(file, fixture)
  const blocked = await save()
  if (blocked.ok || blocked.why?.split("deploy/smoke.ts").length !== 2 || blocked.why.includes(extra) || git(remote, "rev-parse", ref) !== saved)
    throw Error("The intermediate credential must block the push and name the file once.")
  console.log("Saved three fixture versions. Blocked two historical credential matches, reported once. Remote snapshot unchanged.")
} finally {
  byAgent.run = undefined
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
