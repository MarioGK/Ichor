/** An unmeasured worker must not block another worker's saved proof batch. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-resume-queue-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_REPO: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get } = await import("../../src/store.ts")
  const { testTick, testing, landWaits } = await import("../../src/engine/together.ts")
  const { validIchorTypecheck } = await import("../../src/ichor-typecheck.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { shopJobs, began } = await import("../../src/shop.ts")
  const p = save("project", { id: "p", name: "Ichor", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const load = { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 }
  const slow = save("server", { id: "slow", on: true, ssh: null })
  save("server", { ...slow, id: "ready", load })
  const sha = (n: number) => String(n).repeat(40)
  function savedSolo(server: string, n: number) {
    const commits = `${n} ${sha(n)}`
    const join = [`@main ${sha(0)}`, `@head ${sha(n)} ${sha(9)}`, `@in ${n}`].join("\n")
    save("quest", { id: "q" + n, n, project: p.id, title: "Quest", goal: "Test", state: "judging",
      commit: sha(n), round: 1, at: n, trying: { server, commits, join } } as Kept)
  }
  savedSolo(slow.id, 1)
  savedSolo("ready", 2)
  const calls: string[] = []
  byAgent.run = async (server, _script, env) => {
    const head = env.COMMIT ?? env.CHECKOUT
    const base = env.BASES === sha(0) ? `@base-sha ${sha(0)} ${sha(0)}\n@base-tree ${sha(0)} ${sha(8)}\n` : ""
    const answer = env.COMMIT ? `@commit-sha ${head}\n@commit-tree ${sha(9)}\n${base}@prep-ok\n`
      : `@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n@commit ${head}\n@tree ${sha(9)}\n`
        + "@code 0\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n"
    if (env.COVERAGE) calls.push(server.id + ":" + head![0])
    return { ok: true, out: answer, err: "" }
  }
  const now = (n: number) => get("quest", "q" + n) as Kept
  const finish = async () => {
    for (let i = 0; testing.size && i < 200; i++) await Bun.sleep(5)
    assert.equal(testing.size + shopJobs().length, 0)
  }
  began.from = Date.now()
  landWaits.set(p.id, Date.now())
  testTick(p)
  assert.equal(testing.size, 0)
  landWaits.clear()
  testTick(p)
  console.log("Resuming while slow is unmeasured", [...testing])
  assert.deepEqual([...testing], ["q2"])
  await finish()
  assert.deepEqual(now(2).tested?.with, [2])
  assert(validIchorTypecheck(now(2).proofs, sha(2), sha(9)))
  assert.equal(now(1).provedCommit, undefined)
  assert.equal(now(1).trying?.server, slow.id)
  save("server", { ...slow, load })
  testTick(p)
  await finish()
  assert(validIchorTypecheck(now(1).proofs, sha(1), sha(9)))
  assert.deepEqual(calls, ["ready:2", "slow:1"])
  for (const n of [2, 1]) {
    const guard = now(n).proofs?.find(pr => pr.what.run === "bun deploy/tests/admin-coverage.ts")
    assert(guard?.state === "ok" && guard.now?.commit === sha(n) && guard.now.comparisonMain === sha(0))
  }
  savedSolo("ready", 3)
  savedSolo("ready", 4)
  save("server", { ...slow, on: false })
  save("quest", { ...now(3), small: true, smallChecked: sha(3) } as Kept)
  save("quest", { ...now(4), wait: { n: 1, key: "room", cause: "room", at: Date.now() - 301_000 } })
  testTick(p)
  const admitted = [...testing]
  await finish()
  console.log("Overdue ordinary proof alongside a new small change", admitted)
  assert.deepEqual(admitted, ["q4"])
  console.log("Only the original solo candidates ran, with fresh compiler receipts", calls)
} finally { rmSync(home, { recursive: true, force: true }) }
