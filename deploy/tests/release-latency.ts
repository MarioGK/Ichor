/** Release batching uses durable request time. Repeated restarts and other projects can't reset it. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-release-latency-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_REPO: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get } = await import("../../src/store.ts")
  const { busy, drainEngine } = await import("../../src/quests.ts")
  const { testing } = await import("../../src/engine/together.ts")
  const { releaseAttempts } = await import("../../src/engine/release-order.ts")
  const { landTick } = await import("../../src/engine/land.ts")
  const { began } = await import("../../src/shop.ts")
  const { trying } = await import("../../src/tryout.ts")
  const { byAgent } = await import("../../src/servers.ts")
  trying.own = () => true
  byAgent.run = async () => ({ ok: false, out: "", err: "Worker is offline." })
  const base = Date.now()
  const answer = (n: number, at: number, project: string): Kept => ({
    id: "q" + n, project, n, at: base - 7200_000, title: "Move one button", goal: "Test", state: "pushing",
    round: 1, passed: "a".repeat(40), commit: "a".repeat(40), events: [{ what: "pushing", at }],
  })
  const checks: string[] = []
  function run(n: number, age: number, same: boolean, expectStart: boolean, label: string, opts: Partial<Kept> = {}) {
    const p = save("project", { id: "p" + n, name: "Ichor", url: home, branch: "main", rule: "any", servers: [], push: "alone",
      models: { god: "", leader: "", party: "", judge: "", helper: "" } })
    const q = { ...answer(n, base - age, p.id), ...opts }
    if (n === 6) q.releaseTurn = releaseAttempts([q], [q])[0]
    if (n === 7) save("quest", answer(200, base - 25_000, p.id))
    const test = save("quest", { ...answer(500 + n, base, same ? p.id : "other"), state: "judging" })
    testing.clear()
    testing.add(test.id)
    save("quest", q)
    for (let i = 0; i < 4; i++) {
      began.from = Date.now()
      landTick(p)
    }
    const started = busy.has("land " + p.id)
    console.log(label, started ? "admitted" : "waiting", get("quest", q.id)?.why ?? "")
    if (started !== expectStart) checks.push(label)
  }
  run(1, 0, false, true, "foreign proof")
  run(2, 60_000, true, true, "restart after a minute")
  run(3, 0, true, false, "new local group")
  run(4, 0, true, true, "small", { small: true })
  run(5, 0, true, true, "urgent", { title: "Urgent hotfix" })
  run(6, 0, true, true, "already attempted")
  run(7, 0, true, true, "older member")
  run(8, 0, true, true, "legacy request", { events: [] })
  run(9, -45_000, true, true, "clock skew")
  run(10, 13_000, true, true, "budget expired")
  testing.clear()
  await drainEngine(1500)
  assert.deepEqual(checks, [])
  assert.equal(busy.size, 0)
} finally { rmSync(home, { recursive: true, force: true }) }
