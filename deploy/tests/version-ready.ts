import { $ } from "bun"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-version-"))
process.env.ICHOR_HOME = home
process.env.TS_KEY = ""
try {
  const { get, save } = await import("../../src/store.ts")
  const { defaults } = await import("../../src/elastic.ts")
  const { noteVersion } = await import("../../src/about.ts")
  await $`git init -q`.cwd(home)
  await $`git -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m "Local news"`.cwd(home)

  const history = Array.from({ length: 10 }, (_, i) => ({ version: String(10 - i), at: 10 - i }))
  save("settings", { id: "main", rent: { ...defaults }, stars: ["one"], versions: history })
  const settings = () => get("settings", "main")!
  const versions = () => settings().versions!
  const started = Promise.withResolvers<[string | undefined, string]>()
  const delayed = Promise.withResolvers<string[]>()
  const start = Date.now()
  const pending = noteVersion("11", home, (before, version) => {
    started.resolve([before, version])
    return delayed.promise
  })
  const first = versions()[0]!
  assert.equal(first.version, "11", "The running version must be saved before waiting for Git")
  assert.ok(first.at >= start && first.at <= Date.now())
  assert.deepEqual(versions(), [first, ...history.slice(0, 9)])
  assert.deepEqual(settings().stars, ["one"])

  assert.deepEqual(await started.promise, ["10", "11"])
  assert.deepEqual(versions()[0], { ...first, news: ["Local news"] })
  save("settings", { ...settings(), stars: ["two"] })
  await noteVersion("12", home, async () => ["Newer news"])
  const newer = versions()[0]!
  assert.equal(newer.version, "12")
  assert.deepEqual(newer.news, ["Newer news"])
  delayed.resolve(["Remote news"])
  await pending
  const expected = [newer, { ...first, news: ["Remote news"] }, ...history.slice(0, 8)]
  assert.deepEqual(versions(), expected)
  assert.deepEqual(settings().stars, ["two"])

  let calls = 0
  const unexpected = async () => { calls++; return ["Unexpected"] }
  await noteVersion("12", home, unexpected)
  await noteVersion("dev", home, unexpected)
  assert.equal(calls, 0)
  assert.deepEqual(versions(), expected)
  await noteVersion("11", home, async () => ["Back again"])
  assert.deepEqual(versions().map(v => v.version), ["11", "12", ...history.slice(0, 8).map(v => v.version)])
  console.log("Version saved immediately, enriched in place and remembered once.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
