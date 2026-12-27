/** Run the real batch against a local repository, including old main after a grouped delivery. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import type { Quest, Task } from "../../src/types.ts"
import { spawnGroup, tracker } from "../side.ts"

const root = process.env.ICHOR_DELIVERED_TEST
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-delivered-")
  track.addDir(tmp)
  const child = spawnGroup([process.execPath, import.meta.path], { inherit: true, env: {
    PATH: process.env.PATH!, HOME: tmp, ICHOR_HOME: tmp + "/ichor", T3CODE_HOME: tmp + "/t3",
    ICHOR_TEST: "1", ICHOR_DELIVERED_TEST: tmp,
  } })
  track.addChild(child)
  const code = await child.exited
  track.dropChild(child)
  assert(track.cleanDir(tmp))
  process.exit(code)
}
assert(root.startsWith("/tmp/ichor-delivered-") && root === process.env.HOME)
writeFileSync(root + "/.gitconfig", "[user]\n name = Ichor\n email = proof@localhost\n[init]\n defaultBranch = main\n")
const { save } = await import("../../src/store.ts")
const { comparisonMain } = await import("../../src/engine/comparison-main.ts")
const { proveAll, joinAll } = await import("../../src/engine/together.ts")
const server = save("server", { id: "local", on: true, ssh: null,
  load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 100 } })
const p = save("project", { id: "delivery", name: "Delivery", branch: "main", url: root + "/origin.git",
  rule: "any", servers: [], push: "alone", models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" } })
const cwd = root + "/work"
mkdirSync(cwd)
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString().trim()
}
function add(file: string) {
  writeFileSync(cwd + "/" + file, file)
  git("add", ".")
  git("commit", "-qm", file)
  return git("rev-parse", "HEAD")
}
git("init", "--bare", p.url)
git("init")
git("remote", "add", "origin", p.url)
const initial = add("initial")
const partial = add("fast")
const fast = add("finished")
git("checkout", "-qb", "ichor/q19")
const tip = add("feature")
git("checkout", "main")
const prior = add("another-quest")
git("merge", "--no-ff", "-m", "Quest 19", tip)
const grouped = git("rev-parse", "HEAD")
const later = add("later")
git("checkout", "-qb", "ichor/q48")
mkdirSync(cwd + "/deploy/tests", { recursive: true })
const test = "deploy/tests/feature.ts"
writeFileSync(cwd + "/" + test, 'process.exit(await Bun.file("feature").exists() ? 0 : 1)\n')
const candidate = add("repair")
git("push", "origin", "--all")

const shared = { run: process.execPath + " " + test, before: true, files: [test] }
function quest(n: number, commit: string, fields: Partial<Quest> = {}) {
  return save("quest", { id: "q" + n, n, commit, title: "Quest " + n, project: p.id,
    goal: "Check delivery", state: "judging", round: 1, at: Date.now(), ...fields })
}
function task(q: Quest, run: string, fields: Partial<Task> = {}) {
  save("task", { id: q.id + "-" + (fields.n ?? 1), quest: q.id, title: run, brief: run, n: 1,
    after: [], state: "done", tries: 1, role: "builder", commit: q.commit, prove: [{ run, before: true }], ...fields })
}
const delivered = quest(19, grouped, { tip, base: grouped, proofs: [{ id: "P9", what: shared, state: "bad" }] })
task(delivered, shared.run, { commit: tip, prove: [shared] })
const fresh = quest(48, candidate)
task(fresh, shared.run, { prove: [shared] })
// The reviewed branch disappeared, but its builder commit is still in the grouped merge.
const repaired = quest(49, candidate, { tip: "a".repeat(40), base: later })
task(repaired, "test -f feature", { commit: tip, base: fast })
task(repaired, "test -f repair", { n: 2, role: "repair", base: later })
const ff = quest(26, fast, { base: partial })
task(ff, "test -f fast", { base: initial })
const unknown = quest(50, initial, { base: later })
task(unknown, "test -f initial")
const group = [delivered, fresh, repaired, ff, unknown]
const joined = await joinAll(p, group)
assert(!("wait" in joined))
assert.equal(joined.head, candidate)
assert.equal(joined.main, later)
assert(joined.there.includes(19) && !joined.there.includes(49))
// Without the builder evidence, the missing tip must still block comparison.
assert.equal(await comparisonMain(p, repaired, [], joined), "")
const batch = await proveAll(p, server, group, joined, () => false)
assert(batch instanceof Map)
const old = batch.get(delivered.id)![0]!
const current = batch.get(fresh.id)![0]!
assert.equal(old.id, "P9")
assert.equal(old.state, "ok", JSON.stringify(old))
assert.equal(old.before?.commit, prior)
assert.equal(old.before?.code, 1)
assert.deepEqual(old.before?.files?.map(f => f.path), [test])
assert.equal(old.now?.commit, candidate)
assert.equal(old.now?.code, 0)
assert.equal(current.before?.commit, later)
assert.notEqual(current.before?.key, old.before?.key)
assert.equal(current.before?.code, 0)
assert.equal(current.state, "bad")
assert.match(current.why!, /also passes/)
const [original, repair] = batch.get(repaired.id)!
assert.equal(original?.before?.commit, fast)
assert.equal(original?.before?.code, 1)
assert.equal(original?.now?.code, 0)
assert.equal(original?.state, "ok")
assert.equal(repair?.before?.commit, later)
assert.equal(repair?.state, "ok")
assert.equal(batch.get(ff.id)![0]!.before?.commit, initial)
const missing = batch.get(unknown.id)![0]!
assert.equal(missing.what.before, true)
assert.equal(missing.now?.code, 0)
assert.equal(missing.state, "bad")
assert.match(missing.why!, /Not proven/)
console.log("Grouped, fast-forward, fresh and repair comparisons kept separate. Passing and unverifiable old versions blocked.")
