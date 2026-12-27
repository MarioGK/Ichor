/** A released quest can compile while its reversal breaks a later test. Use real Git and the locked compiler. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compilerPath } from "../tests.ts"

const home = mkdtempSync("/tmp/ichor-takeback-tsc-")
const tools = compilerPath()
const work = join(home, "work"), bare = join(home, "origin.git")
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8" }).trim()
const write = (path: string, body: string) => writeFileSync(join(work, path), body)
const main = () => git("--git-dir", bare, "rev-parse", "main")
function publish(title: string) {
  git("add", ".")
  git("commit", "-qm", title)
  git("push", "-q", "origin", "main")
  return main()
}
try {
  process.env.BUN_INSTALL_CACHE_DIR ??= join(process.env.HOME!, ".bun/install/cache")
  Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_REPO: bare, ICHOR_TEST: "1",
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" })
  for (const k of ["TS_KEY", "TS_KEY_FILE", "ICHOR_RENTED"]) delete process.env[k]
  await import("../../src/quests.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { save } = await import("../../src/store.ts")
  const { takeBack } = await import("../../src/takeback.ts")
  const { shopJobs, takeShop } = await import("../../src/shop.ts")
  mkdirSync(join(work, "src"), { recursive: true })
  mkdirSync(join(work, "deploy/tests"), { recursive: true })
  git("init", "-q", "--bare", "--object-format=sha256", "-b", "main", bare)
  git("init", "-q", "--object-format=sha256", "-b", "main")
  git("remote", "add", "origin", bare)
  const lock = Bun.JSONC.parse(readFileSync(join(import.meta.dir, "../../bun.lock"), "utf8")) as {
    lockfileVersion: number; configVersion: number; packages: { typescript: unknown }
    workspaces: { "": { devDependencies: { typescript: string } } }
  }
  const manifest = { name: "rollback", devDependencies: { typescript: lock.workspaces[""].devDependencies.typescript } }
  write("package.json", JSON.stringify({ ...manifest, scripts: { starts: "bun deploy/starts.ts" } }))
  write("bun.lock", JSON.stringify({ lockfileVersion: lock.lockfileVersion, configVersion: lock.configVersion,
    workspaces: { "": manifest }, packages: { typescript: lock.packages.typescript } }))
  write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, types: [] }, include: ["src", "deploy"] }))
  write("deploy/starts.ts", "console.log('started')")
  write("src/api.ts", 'export const value = "old"')
  const from = publish("base")
  write("src/api.ts", "export const value = 1")
  const commit = publish("release")
  write("deploy/tests/late.ts", 'import { value } from "../../src/api"; export const quantity: number = value')
  const late = publish("relies on the release")
  const p = save("project", { id: "rollback", name: "Ichor", url: bare, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  save("server", { id: "local", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  const undo = () => takeBack(p, { from, commit, n: 1, title: "release" })
  const checked: string[] = [], started: string[] = []
  let offline = false, advance = false
  byAgent.run = async (_, __, vars) => {
    vars.HOME = home
    vars.PATH = tools
    if (vars.CMD?.includes("starts")) started.push(vars.CHECKOUT!)
    if (vars.COVERAGE) {
      assert.equal(vars.CMD, "bun x tsc --noEmit")
      checked.push(vars.CHECKOUT!)
      if (offline) return { ok: false, out: "", err: "Worker disconnected" }
      if (advance) {
        advance = false
        write("concurrent", "keep me")
        publish("main moved during the check")
      }
    }
    return undefined
  }
  const broken = await undo()
  assert.equal(main(), late, "A rollback with a deploy/tests TypeScript error reached main")
  assert("why" in broken && broken.why === "failed", JSON.stringify(broken))
  assert.match(broken.err ?? "", /late\.ts.*TS2322/)
  console.log("Main stayed at", late, broken.err)
  write("deploy/tests/late.ts", 'import { value } from "../../src/api"; export const quantity = Number(value)')
  write("deploy/starts.ts", 'throw new Error("startup failed")')
  const unstartable = publish("startup failure")
  const stopped = await undo()
  assert("why" in stopped && stopped.why === "failed", JSON.stringify(stopped))
  assert.equal(main(), unstartable)
  write("deploy/starts.ts", "console.log('started')")
  const repaired = publish("permit rollback")
  offline = true
  const interrupted = await undo()
  assert("why" in interrupted && interrupted.why === "waits", JSON.stringify(interrupted))
  assert.equal(main(), repaired)
  offline = false
  advance = true
  checked.length = started.length = 0
  const result = await undo()
  assert("back" in result, JSON.stringify(result))
  assert.equal(checked.length, 2)
  assert.notEqual(checked[0], checked[1])
  assert.deepEqual(started, checked)
  assert.equal(result.back, checked[1])
  assert.equal(main(), result.back)
  assert.equal(git("--git-dir", bare, "show", "main:concurrent"), "keep me")
  assert.equal(git("--git-dir", bare, "show", "main:src/api.ts"), 'export const value = "old"')
  const busy = takeShop(p, "another quest", "own")
  assert(busy)
  try { assert.deepEqual(await undo(), result) } finally { busy.leave() }
  assert.equal(checked.length, 2)
  assert.equal(shopJobs().length, 0)
  assert.equal(git("--git-dir", bare, "for-each-ref", "--format=%(refname)"), "refs/heads/main")
  console.log("Disconnected worker waited. Main moved during", checked[0], "and only the rechecked rollback reached main", main())
  console.log("Startup failure blocked the push. A busy workshop still recovered the existing rollback.")
} finally { rmSync(home, { recursive: true, force: true }) }
