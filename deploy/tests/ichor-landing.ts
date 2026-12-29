/** A late main change breaks an already reviewed branch. Only the corrected merge can leave the workshop. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { compilerPath } from "../tests.ts"
import type { Kept } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-release-")
const tools = compilerPath()
const work = join(home, "work"), bare = join(home, "release.git")
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8" }).trim()
const write = (path: string, body: string) => writeFileSync(join(work, path), body)
const head = () => git("rev-parse", "HEAD")
const main = () => git("--git-dir", bare, "rev-parse", "main")
const commit = (label: string) => { git("add", "."); git("commit", "-qm", label); return head() }
try {
  process.env.BUN_INSTALL_CACHE_DIR ??= join(process.env.HOME!, ".bun/install/cache")
  Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_REPO: bare, ICHOR_TEST: "1",
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" })
  for (const k of ["TS_KEY", "TS_KEY_FILE", "ICHOR_RENTED"]) delete process.env[k]
  await import("../../src/quests.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { land } = await import("../../src/engine/land.ts")
  const { validIchorTypecheck, runIchorTypecheck } = await import("../../src/ichor-typecheck.ts")
  mkdirSync(join(work, "src"), { recursive: true })
  mkdirSync(join(work, "deploy/tests"), { recursive: true })
  git("init", "-q", "--bare", "--object-format=sha256", "-b", "main", bare)
  git("init", "-q", "--object-format=sha256", "-b", "main")
  git("remote", "add", "origin", bare)
  const lock = Bun.JSONC.parse(readFileSync(join(import.meta.dir, "../../bun.lock"), "utf8")) as {
    lockfileVersion: number; configVersion: number; packages: { typescript: unknown }
    workspaces: { "": { devDependencies: { typescript: string } } }
  }
  const manifest = { name: "release", devDependencies: { typescript: lock.workspaces[""].devDependencies.typescript } }
  write("package.json", JSON.stringify(manifest))
  write("bun.lock", JSON.stringify({ lockfileVersion: lock.lockfileVersion, configVersion: lock.configVersion,
    workspaces: { "": manifest }, packages: { typescript: lock.packages.typescript } }))
  write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, types: [] }, include: ["src", "deploy"] }))
  write("src/api.ts", "export const value = 1")
  write("deploy/tests/base.ts", "export {}")
  write("deploy/tests/admin-coverage.ts", "export {}")
  const base = commit("base")
  git("push", "-q", "origin", "main")
  git("switch", "-qc", "quest")
  write("deploy/tests/late.ts", 'import { value } from "../../src/api"; export const quantity: number = value')
  const tip = commit("reviewed test")
  git("push", "-q", "origin", "quest")
  const p = save("project", { id: "release-" + crypto.randomUUID(), name: "Ichor", url: bare, branch: "main", rule: "any",
    servers: [], push: "alone", live: "https://example.invalid", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const on = save("server", { id: "local", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  let offline = false, checks = 0
  byAgent.run = async (_, __, vars) => {
    vars.HOME = home
    vars.PATH = tools
    if (vars.COVERAGE) {
      checks++
      if (offline) return { ok: false, out: "", err: "Worker disconnected" }
    }
    return undefined
  }
  const tree = git("rev-parse", "HEAD^{tree}")
  const prior = await runIchorTypecheck(p, on, tip, tree)
  assert(!("wait" in prior) && validIchorTypecheck([prior], tip, tree), JSON.stringify(prior))
  const q: Kept = { id: "reviewed", project: p.id, n: 1, title: "Test", goal: "Test", state: "pushing",
    round: 1, at: Date.now(), commit: tip, passed: tip, proofs: [prior], tested: { commit: tip, tree, with: [1] } }
  git("switch", "-q", "main")
  write("src/api.ts", 'export const value = "incompatible"')
  const late = commit("concurrent change")
  git("push", "-q", "origin", "main")
  save("quest", q)
  offline = true
  await land(p)
  assert.equal(main(), late, "An unavailable compiler let the merged commit through")
  assert.equal(get("quest", q.id)?.state, "pushing")
  offline = false
  await land(p)
  assert.equal(main(), late, "A merged TypeScript error reached main")
  const failed = get("quest", q.id)!
  assert.notEqual(failed.state, "pushing", failed.why)
  assert.match(JSON.stringify(failed), /late\.ts.*TS2322/)
  console.log("A worker outage waited. The merged deploy/tests error blocked release and returned TS2322 for repair.")
  git("switch", "-q", "quest")
  write("deploy/tests/late.ts", 'import { value } from "../../src/api"; export const quantity: number = Number(value)')
  const fixed = commit("repair")
  git("push", "-q", "origin", "quest")
  const before = checks
  save("quest", { ...q, commit: fixed, passed: fixed, tested: { commit: base, tree: git("rev-parse", "HEAD^{tree}"), with: [1] } } as Kept)
  await land(p)
  const released = get("quest", q.id) as Kept
  assert.equal(released.state, "going", released.why)
  assert.equal(released.commit, main())
  assert(checks > before && validIchorTypecheck(released.proofs, main(), released.tested?.tree))
  assert(released.proofs?.some(pr => pr.what.run === "bun deploy/tests/admin-coverage.ts" && pr.state === "ok" && pr.now?.commit === main()))
  console.log("Pushed the checked SHA-256 merge", main())

  // A fully matching compiler receipt and tested range alone must never authorize the fast path.
  const live = main()
  git("fetch", "-q", "origin", "main")
  git("switch", "-qc", "missing-guard", live)
  write("deploy/tests/admin-coverage.ts", 'throw new Error("missing setting")')
  const broken = commit("broken administration contract")
  git("push", "-q", "origin", "missing-guard")
  const brokenTree = git("rev-parse", "HEAD^{tree}")
  const compiler = await runIchorTypecheck(p, on, broken, brokenTree)
  assert(!("wait" in compiler) && validIchorTypecheck([compiler], broken, brokenTree))
  save("quest", { ...q, id: "missing-guard", n: 2, commit: broken, passed: broken, proofs: [compiler],
    tested: { commit: broken, tree: brokenTree, base: live, with: [2] } } as Kept)
  const counted = checks
  await land(p)
  assert.equal(main(), live)
  assert(get("quest", "missing-guard")?.proofs?.some(pr => pr.what.run === "bun deploy/tests/admin-coverage.ts" &&
    pr.state === "bad" && pr.now?.commit === broken))
  console.log("Extra compiler calls for the identical signed release", checks - counted)
  assert.equal(checks, counted)
  console.log("A failed administration check blocked the compiler-verified commit", broken)
} finally { rmSync(home, { recursive: true, force: true }) }
