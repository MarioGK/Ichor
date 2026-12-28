import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-live-batch-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { going } = await import("../../src/engine/live.ts")
  const { probe } = await import("../../src/going.ts")
  const { trying } = await import("../../src/tryout.ts")
  const { get, save } = await import("../../src/store.ts")
  const p = save("project", { id: "p", name: "Example", branch: "main", url: "", rule: "any", servers: [], push: "alone",
    live: "https://app.example.com/health", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  let active = 0, peak = 0, count = 0
  const elapsed = []
  trying.page = async () => ({ how: "browser", at: Date.now(), checks: [{ what: "page", ok: true, saw: "Opened" }] })
  probe.page = async url => {
    peak = Math.max(++active, peak)
    count++
    await Bun.sleep(60)
    active--
    return { status: url.endsWith("/3") ? 404 : 200 }
  }
  for (let i = 1; i <= 3; i++) {
    const commit = String(i).repeat(40)
    probe.running = async () => ({ commit })
    const group = Array.from({ length: 6 }, (_, j) => save("quest", {
      id: i + "-" + j, n: i * 10 + j, project: p.id, title: "Check", goal: "Publish", at: 1, pushed: 2, commit,
      state: "going", round: 1, proofs: [{ id: "P1", state: "none", what: { page: "https://app.example.com/" + j } }],
    }))
    const start = performance.now()
    await going(p, group[0]!, async () => ({ ok: true, ready: true, out: "@live " + commit, err: "" }))
    elapsed.push(Math.round(performance.now() - start))
    for (const [j, q] of group.entries()) {
      const done = get("quest", q.id)!
      assert.equal(done.state, "delivered")
      assert.equal(done.proofs?.[0]?.status, j === 3 ? 404 : 200)
      assert.equal(done.proofs?.[0]?.state, j === 3 ? "none" : "ok")
    }
  }
  console.log("Shared release page checks", { count, peak, elapsed })
  assert.equal(count, 18)
  assert.equal(peak, 6)
} finally {
  rmSync(home, { recursive: true, force: true })
}
