import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-poll-"))
const clock = Date.now
try {
  process.env.ICHOR_HOME = home
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  await import("../../src/quests.ts")
  const { going, goingState } = await import("../../src/engine/live.ts")
  const { probe } = await import("../../src/going.ts")
  const { save, get } = await import("../../src/store.ts")
  const p = save("project", { id: "poll", name: "Poll", url: "", live: "https://app.example.com/health", branch: "main",
    rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const start = clock()
  const q = save("quest", { id: "q", n: 1, project: p.id, title: "Example", goal: "Check", at: start,
    state: "going", round: 1, pushed: start, commit: "a".repeat(40) })
  const old = "b".repeat(40)
  goingState.set(q.id, { at: start - 10_000, seen: old })
  const times: number[] = []
  probe.running = async () => {
    times.push(Date.now() - start)
    return times.length === 2 ? { why: "Temporarily offline" } : { commit: old }
  }
  for (let ms = 0; ms <= 40_000; ms += 1000) {
    Date.now = () => start + ms
    await going(p, get("quest", q.id)!)
  }
  console.log("Health probes in ms, second response unavailable", times)
  assert.deepEqual(times, [0, 3000, 13000, 16000, 19000, 22000, 25000, 28000, 38000])
  assert.equal(get("quest", q.id)?.state, "going")
  const group = Array.from({ length: 6 }, (_, i) => save("quest", { ...q, id: "group-" + i, n: 2 + i }))
  const prior = times.length
  probe.running = async () => {
    times.push(Date.now() - start)
    return { why: "Offline" }
  }
  await Promise.all(group.map(member => going(p, member)))
  console.log("Requests to check one six-quest release", times.length - prior)
  assert.equal(times.length - prior, 1)
  for (const member of group) assert.equal(get("quest", member.id)?.state, "going")
} finally {
  Date.now = clock
  rmSync(home, { recursive: true, force: true })
}
