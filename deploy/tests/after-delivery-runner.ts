/** Count invocations inside the checkout. One call to prove() used to run a failing command twice. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"

const root = process.env.ICHOR_DELIVERY_FIXTURE
if (!root) {
  const home = mkdtempSync("/tmp/ichor-delivery-runner-")
  try {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_DELIVERY_FIXTURE: home },
      stdout: "inherit", stderr: "inherit",
    })
    assert.equal(await child.exited, 0)
  } finally { rmSync(home, { recursive: true, force: true }) }
  process.exit(0)
}

assert.ok(root.startsWith("/tmp/ichor-delivery-runner-") && root === process.env.HOME && root === process.env.ICHOR_HOME)
assert.ok(!process.env.TS_KEY && !process.env.TS_KEY_FILE)
const { save, get, all } = await import("../../src/store.ts")
const { busy, fails } = await import("../../src/quests.ts")
const { landed, afterTick, afterTiming } = await import("../../src/engine/land.ts")
const { REPAIR_TITLE } = await import("../../src/after.ts")

const repo = `${root}/repo`, log = `${root}/calls`
mkdirSync(repo)
mkdirSync(`${root}/bin`)
symlinkSync(process.execPath, `${root}/bin/bun`)
writeFileSync(`${root}/.bash_profile`, 'export PATH="$HOME/bin:$PATH"\n')
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd: repo })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString().trim()
}
git("init", "-q", "-b", "main")
writeFileSync(`${repo}/package.json`, JSON.stringify({ scripts: { phone: "bash phone.sh" } }))
writeFileSync(`${repo}/phone.sh`, `echo "phone $(git rev-parse HEAD)" >> "${log}"
if [ "$(wc -l < "${log}")" -eq 1 ]; then
  echo "error: phone failed on first invocation"
  exit 1
fi
`)
writeFileSync(`${repo}/whole.test.ts`, `import { test } from "bun:test"
import { appendFileSync } from "node:fs"
test("whole", () => {
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim()
  appendFileSync("${log}", "test " + head + "\\n")
})
`)
git("add", ".")
git("-c", "user.name=Ichor", "-c", "user.email=ichor@localhost", "commit", "-qm", "Delivery fixture")
const commit = git("rev-parse", "HEAD")
const p = save("project", {
  id: "delivery", name: "Delivery", url: repo, branch: "main", rule: "any", servers: [], push: "alone",
  models: { god: "m", leader: "m", party: "m", helper: "m", judge: "m" },
})
save("server", { id: "local", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
const q = save("quest", {
  id: "q1", n: 1, project: p.id, title: "Delivery", goal: "Check it", state: "pushing", round: 1, at: 1, commit,
  proofs: [
    { id: "P1", what: { run: "bun run phone" }, state: "waits" },
    { id: "P2", what: { run: "bun test" }, state: "waits" },
  ],
})
afterTiming.waitMs = -1
landed(p, [q], commit)
const current = () => get("project", p.id)!
async function tick() {
  const key = `after ${p.id}`
  afterTick(current())
  assert.ok(busy.has(key), "The delivery check did not start")
  const until = Date.now() + 60_000
  while (busy.has(key) && Date.now() < until) await Bun.sleep(10)
  assert.ok(!busy.has(key) && !fails.has(key), "The local proof runner did not finish")
}
await tick()
assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [`phone ${commit}`], "A retry can hide the first failure")
assert.equal(current().after?.run.run, "bun test")
await tick()
const calls = readFileSync(log, "utf8").trim().split("\n")
assert.deepEqual(calls, [`phone ${commit}`, `test ${commit}`])
assert.equal(current().after?.state, "bad")
const repairs = all("quest").filter(x => x.project === p.id && x.title === REPAIR_TITLE)
assert.equal(repairs.length, 1)
const fix = repairs[0]!
assert.equal(current().after?.quest, fix.n)
for (const evidence of [commit, "$ bun run phone", "phone failed on first invocation"]) assert.ok(fix.goal.includes(evidence), fix.goal)
console.log(calls, "one repair", fix.n, "for the first phone failure")
