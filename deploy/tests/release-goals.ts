import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { GoalMetrics, GoalStorage } from "../../src/release-goals.ts"
import type { Quest } from "../../src/types.ts"

// Check the public route before loading modules that pre-goal versions lack.
const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8")
assert.ok(main.includes("/release-goal/:id"), "Quests need a route to attach and read a release goal")

const home = mkdtempSync("/tmp/ichor-release-goals-")
process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = "1"
process.env.ICHOR_OWNER = "owner@example.invalid"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.TS_OAUTH
delete process.env.TS_OAUTH_FILE

try {
  const { get, save, remove, savePeople, listen } = await import("../../src/store.ts")
  const { privateTable, createPrivateOnce } = await import("../../src/private-store.ts")
  const { recordEtaReceipt } = await import("../../src/eta-release.ts")
  const { historyMetrics, makeReleaseGoals } = await import("../../src/release-goals.ts")
  const { releaseGoalRoute } = await import("../../src/release-goal-route.ts")
  const { live } = await import("../../src/auth.ts")
  const end = Date.UTC(2026, 11, 14), week = 604_800_000
  let now = end
  const sessions = privateTable("sessions")
  function actor(id: string, owner: boolean) {
    const email = owner ? process.env.ICHOR_OWNER! : id + "@example.invalid"
    save("user", { id, email, name: id, role: owner ? "owner" : "guest", at: now })
    sessions.set(id, { hash: id, user: id, email, via: "ts", until: Date.now() + 60_000 })
    return live(id)!
  }
  const me = actor("requester", true), other = actor("viewer", true), local = actor("local", false)
  function project(id: string) {
    save("project", {
      id, name: id, url: "https://example.invalid/example.git", branch: "main", rule: "any", push: "ask",
      members: [local.id], servers: [],
      models: { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" },
    })
    savePeople(id, [local.id], [], [local.id], 0)
    return id
  }
  function quest(project: string, id = project, n = 1, at = end - 1000) {
    return save("quest", { id, project, n, at, title: id, goal: id, round: 1, state: "working" })
  }
  async function deliver(q: Quest, ended = end) {
    const done = save("quest", { ...q, state: "delivered", ended, commit: "a".repeat(40),
      events: [{ what: "posted", at: q.at }, { what: "delivered", at: ended }] })
    await recordEtaReceipt(done, "live")
    return done
  }
  async function observations(p: string, count: number) {
    for (const [offset, n, duration] of [[-week, 7, 500], [0, count, 200]] as const) {
      for (let i = 0; i < n; i++) {
        const at = end + offset + i
        await deliver(quest(p, p + offset + "-" + i, (offset ? 2 : 12) + i, at - duration), at)
      }
    }
  }

  type Row = NonNullable<ReturnType<GoalStorage["get"]>>
  const ns = "release_goals"
  const rows = privateTable<Row>(ns)
  const store: GoalStorage = { ...rows, create: (key, row) => createPrivateOnce(ns, key, row) }
  const reads: string[] = []
  let afterRead: (() => void) | undefined
  const fixture: GoalMetrics = {
    options: historyMetrics.options,
    async read(...args) {
      reads.push(args[1].id + "/" + args[3])
      const value = await historyMetrics.read(...args)
      afterRead?.()
      return value
    },
  }
  const open = () => makeReleaseGoals(fixture, store, () => now)
  let goals = open()
  function restart() {
    const saved = structuredClone(rows.entries())
    rows.clear()
    for (const [key, value] of saved.reverse()) rows.set(key, value)
    goals = open()
  }
  const scan = () => Promise.all([goals.tick(), goals.tick(), open().tick()])
  const metric = "working-ms"
  const request = (q: Quest, user = me, body?: unknown) => releaseGoalRoute(
    new Request("https://example.invalid/release-goal/" + q.id,
      body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    q.id, user, () => false, goals)
  let denied = 0
  async function forbidden(response: Promise<Response>) {
    const r = await response
    assert.equal(r.status, 403)
    assert.deepEqual(await r.json(), { error: "Release goal unavailable." })
    denied++
  }
  const a = quest(project("alpha")), b = quest(project("beta"))
  const ordinary = quest(a.project, "ordinary", 30)
  await forbidden(request(a, local))
  await forbidden(request(a, local, { metric }))
  await forbidden(request(a, me, { metric: "forged" }))
  assert.equal((await request(a, me, { metric, project: b.project })).status, 400)
  const expiring = actor("expiring", true)
  const pending = request(a, expiring, { metric })
  sessions.del(expiring.session)
  await forbidden(pending)
  assert.equal(rows.all().length, 0)
  const responses = await Promise.all([request(a, me, { metric }), request(a, me, { metric })])
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409])
  const attached = responses.find(r => r.ok)!
  assert.equal(attached.headers.get("cache-control"), "private, no-store")
  assert.deepEqual(await attached.json(), goals.view(a.id, me))
  assert.equal(goals.view(a.id, me)?.goal?.verdict, "waiting")
  assert.equal(goals.view(b.id, me)?.goal, null)
  await deliver(b)
  await scan()
  assert.equal(reads.length, 0)
  await observations(a.project, 7)
  const done = await deliver(a)
  restart()
  const changes: string[] = []
  const off = listen(c => changes.push(c.kind))
  await scan()
  now = end + week - 1
  restart()
  await scan()
  assert.deepEqual(reads, ["alpha/baseline"])
  const scheduled = goals.view(a.id, me)!.goal!
  assert.equal(scheduled.dueAt, end + week)
  assert.equal(scheduled.outcome, undefined)
  assert.equal(scheduled.verdict, "scheduled")
  now++
  await scan()
  restart()
  await scan()
  off()
  assert.deepEqual(changes, [])
  assert.deepEqual(get("quest", a.id), done)
  assert.deepEqual(get("quest", ordinary.id), ordinary)
  assert.deepEqual(reads, ["alpha/baseline", "alpha/outcome"])
  const result = goals.view(a.id, me)!.goal!
  assert.equal(result.verdict, "improved")
  assert.deepEqual(result.baseline, { from: end - week, to: end, n: 7, value: 500 })
  assert.deepEqual(result.outcome, { from: end, to: end + week, n: 7, value: 200 })
  const results = rows.all().filter(r => r.kind === "result").length
  assert.equal(results, 1)
  console.log(JSON.stringify({ baseline: result.baseline, outcome: result.outcome, due: result.dueAt, results }))
  const read = await request(a, other)
  const data = await read.json()
  assert.deepEqual(data, goals.view(a.id, other))
  assert.doesNotMatch(JSON.stringify(data), /cohort|requester|token|commit/)
  sessions.del(other.session)
  await forbidden(request(a, other))
  await forbidden(request(a, local))
  save("quest", { ...done, undo: { state: "taken", at: now } })
  assert.equal(goals.view(a.id, me)?.goal?.verdict, "unavailable")
  save("quest", done)
  assert.deepEqual(goals.view(a.id, me)?.goal, result)

  now += week
  for (const [id, n, verdict] of [["empty", 0, "missing"], ["sparse", 2, "low-sample"]] as const) {
    const q = quest(project(id))
    await observations(id, n)
    assert.equal(await goals.attach(id, me, metric), 200)
    await deliver(q)
    restart()
    await scan()
    const goal = goals.view(id, me)!.goal!
    assert.equal(goal.verdict, verdict)
    assert.equal(goal.outcome?.n, n)
    assert.equal(goal.dueAt, end + week)
    console.log(id, goal.verdict, goal.outcome)
  }

  const stale = quest(project("stale"))
  assert.equal(await goals.attach(stale.id, me, metric), 200)
  const released = await deliver(stale)
  afterRead = () => { save("quest", { ...released, state: "working", ended: undefined }) }
  await scan()
  afterRead = undefined
  save("quest", { ...released, ended: end + 1 })
  await scan()
  assert.equal(goals.view(stale.id, me)?.goal?.verdict, "unavailable")
  remove("quest", stale.id)
  await forbidden(request(stale))
  save("quest", { ...released, project: b.project })
  await scan()
  assert.equal(goals.view(stale.id, me)?.goal, null)
  assert.deepEqual(reads.filter(s => s.startsWith("stale/")), ["stale/baseline"])

  const revoked = quest(project("revoked"))
  assert.equal(await goals.attach(revoked.id, me, metric), 200)
  await deliver(revoked, now)
  await scan()
  assert.equal(reads.at(-1), "revoked/baseline")
  const before = reads.length
  save("user", { ...get("user", me.id)!, role: "guest" })
  now += week
  restart()
  await scan()
  await forbidden(request(a))
  await forbidden(request(revoked))
  assert.equal(reads.length - before, 0)
  console.log(JSON.stringify({ denied, revokedSampleReads: reads.length - before }))
} finally {
  rmSync(home, { recursive: true, force: true })
}
