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
writeFileSync(`${repo}/package.json`, JSON.stringify({ scripts: { phone: "bash phone.sh", check: "bash check.sh" } }))
writeFileSync(`${repo}/check.sh`, `git rev-parse HEAD >> "${root}/checked"
if [ "$(wc -l < "${root}/checked")" -eq 1 ]; then sleep 20; fi
`)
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
assert.equal(all("quest").filter(x => x.project === p.id).length, 1, "A failed check must not commission a repair")
assert.equal(current().after?.quest, undefined)
const notices = all("message").filter(m => m.project === p.id && m.text.includes("phone failed on first invocation"))
assert.equal(notices.length, 1)
const notice = notices[0]!
assert.ok(!notice.note && notice.ownerOnly && notice.from === "god")
for (const evidence of [commit, "$ bun run phone", "phone failed on first invocation"]) assert.ok(notice.text.includes(evidence), notice.text)
console.log(calls, "one private failure report, zero new quests")

// Let the real proof wrapper time out. Only the next scheduler turn may run the suite again.
process.env.ICHOR_REPO = repo
const { timing } = await import("../../src/proving.ts")
timing.seconds = 2
save("project", { ...current(), after: { commit, at: 1, state: "waits", run: { run: "bun run check" } } })
await tick()
assert.equal(current().after?.state, "waits")
assert.equal(current().after?.interrupted?.code, null)
assert.equal(readFileSync(`${root}/checked`, "utf8").trim(), commit)
timing.seconds = undefined
await tick()
assert.equal(current().after?.state, "ok")
assert.deepEqual(readFileSync(`${root}/checked`, "utf8").trim().split("\n"), [commit, commit])
assert.equal(all("message").filter(m => m.project === p.id && m.id.startsWith("check-")).length, 1)
console.log("Timed-out suite passed on the same commit on its next turn. No extra failure notice.")
