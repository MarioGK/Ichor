import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-reconcile-"))
try {
  process.env.ICHOR_HOME = home
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  await import("../../src/quests.ts")
  const live = await import("../../src/engine/live.ts")
  const { probe } = await import("../../src/going.ts")
  const { trying } = await import("../../src/tryout.ts")
  const { save, get } = await import("../../src/store.ts")
  const p = save("project", { id: "release", name: "Release", url: "", live: "https://app.example.com/health", branch: "main",
    rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const commit = "a".repeat(64), at = Date.now() - 2_000_000
  const why = "It is on main, but app.example.com does not answer after 30 minutes: HTTP 502"
  const timeout = (n: number, head = commit) => save("quest", {
    id: "q" + n, n, project: p.id, title: "Quest " + n, goal: "Goal " + n, at, round: 1,
    state: "stuck", pushed: at, commit: head, why, events: [{ what: "stuck", cause: "live", why, at: at + 1_800_000 }],
  })
  const verify: typeof import("../../src/git.ts").git = async (_, __, env) => {
    assert.ok(env?.COMMIT?.startsWith(env.RUN!))
    return { ready: true, ok: true, err: "", out: "@live " + env!.COMMIT }
  }
  const group = [6, 10, 17, 21].map(n => timeout(n))
  const stopped = save("quest", { ...timeout(22), state: "stopped" })
  const broken = save("quest", { ...timeout(23), broke: { at, saw: ["Sign-in failed"] } })
  const other = save("quest", { ...timeout(24), project: "elsewhere" })
  const unrelated = save("quest", { ...timeout(25), events: [{ what: "stuck", cause: "send", at }] })
  let reads = 0, pages = 0
  probe.running = async () => { reads++; return { commit } }
  trying.own = () => false
  trying.page = async () => {
    pages++
    return { at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "Opened" }] }
  }
  const show = () => console.log(group.map(q => {
    const cur = get("quest", q.id)!
    return [cur.n, cur.state, cur.goal, cur.events?.map(e => e.what)]
  }))
  show()
  // One member was retried by the owner while the others still show the timeout.
  await live.going(p, save("quest", { ...group[3]!, state: "going" }), verify)
  show()
  for (const q of group) {
    const done = get("quest", q.id)!
    assert.equal(done.state, "delivered", q.title)
    assert.equal(done.goal, q.goal)
    assert.deepEqual(done.events?.[0], q.events?.[0])
    await live.reconcileLive(p, done)
    assert.equal(get("quest", q.id)?.events?.filter(e => e.what === "delivered").length, 1)
  }
  for (const q of [stopped, broken, other, unrelated]) assert.deepEqual(get("quest", q.id), q)
  assert.deepEqual([reads, pages], [1, 1])

  // No owner retry, including after a restart with only stuck records.
  const pair = [timeout(30, "b".repeat(40)), timeout(31, "b".repeat(40))]
  probe.running = async () => { reads++; return { commit: "b".repeat(9) } }
  await Promise.all(pair.map(q => live.reconcileLive(p, q, verify)))
  assert.deepEqual(pair.map(q => get("quest", q.id)?.state), ["delivered", "delivered"])
  assert.deepEqual([reads, pages], [2, 2])

  const unverified = timeout(33, "c".repeat(40))
  probe.running = async () => ({ commit: unverified.commit! })
  await live.reconcileLive(p, unverified, async () => ({ ready: false, ok: false, err: "Offline", out: "" }))
  assert.deepEqual(get("quest", unverified.id), unverified, "A matching version still needs target history")
  const offline = timeout(32)
  probe.running = async () => ({ why: "Still unavailable" })
  await live.reconcileLive(p, offline)
  assert.deepEqual(get("quest", offline.id), offline)
} finally {
  rmSync(home, { recursive: true, force: true })
}
