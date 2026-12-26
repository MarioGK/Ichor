// Run against the original launchers too, before loading any newly added helper.
import assert from "node:assert/strict"

const read = (name: string) => Bun.file(`${import.meta.dir}/../${name}.ts`).text()
const smoke = await read("smoke")
const push = await read("push")
for (const [name, source] of Object.entries({ smoke, push })) {
  assert.doesNotMatch(source, /mkdtempSync\(\s*["'`]\/tmp\//, `${name} creates work in shared /tmp`)
  assert.doesNotMatch(source, /\bHOME:\s*(?:home|subHome|tickHome)\b/, `${name} replaces the caller's HOME`)
  assert.match(source, new RegExp(`await ownTmp\\(\\)[\\s\\S]*startupWork\\("${name}"\\)`))
  assert.equal(source.match(/await spawnApp\(\)/g)?.length, 2, `${name} must start and restart`)
  assert.match(source, /await work\.finish\(code\)/)
}
assert.equal(smoke.match(/\.\.\.childEnv\(home\), ICHOR_URL: url, ICHOR_KEY: key/g)?.length, 2)
assert.match(smoke, /env: childEnv\(work\.other\)/)
assert.match(push, /pushUnit\(unitHome\)/)

const helper = await read("startup-work")
assert.doesNotMatch(helper + smoke + push, /\.\.\.process\.env/)
assert.match(helper, /entry = "src\/main.ts"/)
assert.match(helper, /Bun\.spawn\(\[process\.execPath, entry\]/)
assert.match(helper, /maxMs = 120_000/)
assert.match(helper, /await started\(`\$\{url\}\/health`, app\.exited, \{ maxMs \}\)/)
assert.match(helper, /get exited\(\) \{ return app\?\.exited \}/)
