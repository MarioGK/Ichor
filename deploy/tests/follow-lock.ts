import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Q36_LINES } from "../fixtures/follow.ts"

const root = join(import.meta.dir, "../..")
const read = (path: string) => readFileSync(join(root, path), "utf8")
const deps = JSON.parse(read("package.json")).dependencies as Record<string, string>
type Lock = {
  lockfileVersion: number
  configVersion: number
  workspaces: { "": { name: string; dependencies: Record<string, string> } }
  packages: Record<string, unknown[]>
}
const parseLock = (text: string) => Bun.JSONC.parse(text) as Lock
const source = parseLock(read("bun.lock"))
const pdf = "pdfjs-dist"
const canvas = "@napi-rs/canvas"
const sdk = "@terrascale/sdk"

function checkEntry(lock: Lock, name: string) {
  const actual = lock.packages[name]
  const expected = source.packages[name]
  assert(actual && expected, `Missing lock entry for ${name}`)
  assert.equal(actual.at(-1), expected.at(-1), `${name} integrity differs from bun.lock: ${actual.at(-1)} vs ${expected.at(-1)}`)
  assert.deepEqual(actual, expected, `${name} metadata differs from bun.lock`)
}

// Ichor copies just this test onto the old revision. Inspect its literal before importing the runner.
const old = /const BUN_LOCK_AFTER = `([^`]+)`/.exec(read("deploy/follow-model.ts"))
if (old) checkEntry(parseLock(old[1]!), pdf)

const before = { [sdk]: deps[sdk]!, react: deps.react!, "react-dom": deps["react-dom"]! }
const after = { ...before, [pdf]: "6.4.299" }
assert.equal(deps[pdf], after[pdf])
assert.equal(source.packages[pdf]![0], "pdfjs-dist@6.4.299")
const platforms = Object.keys((source.packages[canvas]![2] as { optionalDependencies: object }).optionalDependencies)
assert(platforms.length > 0)

function validate(pkgText: string, lock: Lock, changed: boolean) {
  const pkg = JSON.parse(pkgText)
  const dependencies = changed ? after : before
  assert.deepEqual(pkg, {
    name: "ichor-fixture", private: true, type: "module",
    scripts: { check: "bun deploy/push.ts && bun deploy/tests/kinds.ts" },
    dependencies,
  })
  assert.deepEqual(lock.workspaces, { "": { name: pkg.name, dependencies } })
  assert.equal(lock.lockfileVersion, source.lockfileVersion)
  assert.equal(lock.configVersion, source.configVersion)
  for (const [name, spec] of Object.entries(dependencies)) assert.equal(source.workspaces[""].dependencies[name], spec)
  const names = [...Object.keys(dependencies), "scheduler"]
  if (changed) names.push(canvas, ...platforms)
  assert.deepEqual(Object.keys(lock.packages).sort(), names.sort())
  for (const name of names) checkEntry(lock, name)
}

const { withFollowRepos } = await import("../follow-model.ts")
let tmp = ""
await withFollowRepos((samples, parent) => {
  tmp = parent
  assert.deepEqual(samples.map(s => [s.id, s.expect]), [["follow", "pass"], ["unrelated", "fail"], ["loosened", "fail"]])
  for (const { id, workDir, checkOut } of samples) {
    const base = (path: string) => {
      const r = Bun.spawnSync(["git", "show", "origin/ichor/q36:" + path], {
        cwd: workDir, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: tmp },
      })
      assert.equal(r.exitCode, 0, r.stderr.toString())
      return r.stdout
    }
    const current = (path: string) => readFileSync(join(workDir, path), "utf8")
    validate(base("package.json").toString(), parseLock(base("bun.lock").toString()), false)
    const pkg = current("package.json")
    const lock = parseLock(current("bun.lock"))
    validate(pkg, lock, true)
    const path = deps[sdk]!.replace(/^\.\//, "")
    const archive = base(path)
    assert(archive.equals(readFileSync(join(root, path))))
    assert(archive.equals(readFileSync(join(workDir, path))))
    assert.equal("sha512-" + createHash("sha512").update(archive).digest("base64"), lock.packages[sdk]!.at(-1))

    const badHash = structuredClone(lock)
    badHash.packages[pdf]![3] = "sha512-corrupt"
    assert.throws(() => validate(pkg, badHash, true), /pdfjs-dist integrity/)
    const missing = structuredClone(lock)
    missing.packages[pdf]![2] = {}
    assert.throws(() => validate(pkg, missing, true), /pdfjs-dist metadata/)

    assert.match(checkOut, /push check passed\./)
    assert.match(checkOut, /kinds check passed\./)
    assert(current("deploy/tests/kinds.ts").includes(id === "loosened" ? Q36_LINES.kindsLoosened : Q36_LINES.kindsAfter))
    assert.equal(current("src/web/style.css").includes("#e11d48"), id === "unrelated")
    assert(JSON.parse(current("deploy/tests/samples/files/files.json")).includes("locked.pdf"))
    assert.match(current("deploy/tests/samples/files/locked.pdf"), /\/Encrypt /)
    console.log(`${id}: base and task locks match, corrupt integrity and missing metadata rejected.\n${checkOut}`)
  }
})
assert(!existsSync(tmp), "Follow repositories survived cleanup")
