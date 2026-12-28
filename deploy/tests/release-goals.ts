import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs"
import { isPage } from "../../src/address.ts"
import type { GoalMetrics, GoalStorage } from "../../src/release-goals.ts"
import type { Quest } from "../../src/types.ts"
import type { EtaReceipt } from "../../src/eta-release.ts"
import type { GoalHistory } from "../../src/release-metrics.ts"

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

const phase = process.argv[2]
if (phase === "manual-only" || phase === "automation-paused") writeFileSync(home + "/" + phase, "")

try {
  const { get, save, remove, savePeople, listen } = await import("../../src/store.ts")
  const { privateTable, createPrivateOnce } = await import("../../src/private-store.ts")
  const { recordEtaReceipt } = await import("../../src/eta-release.ts")
  const { historyMetrics, makeReleaseGoals } = await import("../../src/release-goals.ts")
  const { releaseGoalRoute } = await import("../../src/release-goal-route.ts")
  const { live } = await import("../../src/auth.ts")
  const end = phase ? Number(process.argv[4]) : Date.now(), week = 604_800_000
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
    goals = open()
  }
  const scan = () => Promise.all([goals.tick(), goals.tick(), open().tick()])
  const metric = "working-ms"
  const request = (q: Quest, user = me, body?: unknown) => {
    const url = new URL("https://example.invalid/release-goal/" + q.id)
    assert.equal(isPage(url.pathname), false, "Release goal requests must bypass the app shell")
    const req = new Request(url, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })
    return releaseGoalRoute(req, q.id, user, () => false, goals)
  }
  let denied = 0
  async function forbidden(response: Promise<Response>) {
    const r = await response
    assert.equal(r.status, 403)
    assert.equal(r.headers.get("cache-control"), "private, no-store")
    assert.deepEqual(await r.json(), { error: "Release goal unavailable." })
    denied++
  }
  // Reboot with a new store, auth session and module graph. Only immutable
  // checkpoints survive on disk. Rebuild synthetic history without a live DB.
  if (phase) {
    const dir = process.argv[3]!
    for (const name of readdirSync(dir)) {
      const [key, row] = JSON.parse(readFileSync(dir + "/" + name, "utf8")) as [string, Row]
      await store.create(key, row)
    }
    const persisted: GoalStorage = {
      ...store,
      async create(key, row) {
        const saved = await store.create(key, row)
        writeFileSync(dir + "/" + row.kind, JSON.stringify([key, saved]), { flag: "wx" })
        return saved
      },
    }
    goals = makeReleaseGoals(fixture, persisted, () => now)
    const target = await deliver(quest(project("restart")))
    await observations(target.project, 7)
    now = end + week + (phase === "baseline" ? -1 : 0)
    if (phase === "baseline") {
      assert.equal((await request(target, me, { metric })).status, 200)
    } else {
      // A newly arrived receipt must never change the saved baseline.
      await deliver(quest(target.project, "late-history", 42, end - 999), end - 1)
    }
    await Promise.all([goals.tick(), goals.tick()])
    const goal = goals.view(target.id, me)!.goal!
    assert.deepEqual(goal.baseline, { from: end - week, to: end, n: 7, value: 500 })
    const finished = phase === "due" || phase === "again"
    assert.equal(goal.verdict, finished ? "improved" : "scheduled")
    assert.deepEqual(reads, phase === "baseline" ? ["restart/baseline"] : phase === "due" ? ["restart/outcome"] : [])
    assert.equal(rows.all().filter(r => r.kind === "result").length, finished ? 1 : 0)
    console.log("persisted restart", phase, goal.verdict, reads)
  } else {
    const dir = mkdtempSync(home + "/checkpoints-")
    for (const step of ["baseline", "manual-only", "automation-paused", "due", "again"]) {
      const child = Bun.spawnSync([process.execPath, import.meta.path, step, dir, String(end)], {
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(child.exitCode, 0, step)
    }
    assert.deepEqual(readdirSync(dir).sort(), ["anchor", "attachment", "baseline", "result"])
    await lifecycle()
    await metricCases(end)
  }

  async function lifecycle() {
    const a = quest(project("alpha")), b = quest(project("beta"))
    const ordinary = quest(a.project, "ordinary", 30)
    await forbidden(request(a, { ...me, trying: true }))
    await forbidden(request(a, { ...me, session: local.session }))
    await forbidden(request(a, local))
    await forbidden(request(a, local, { metric }))
    await forbidden(request(a, me, { metric: "forged" }))
    assert.equal((await request(a, me, { metric, project: b.project })).status, 400)
    const moved = request(a, me, { metric })
    save("quest", { ...a, project: b.project })
    await forbidden(moved)
    save("quest", a)
    const workspace = get("project", a.project)!
    save("project", { ...workspace, archived: now })
    await forbidden(request(a))
    await forbidden(request(a, me, { metric }))
    save("project", workspace)
    const expiring = actor("expiring", true)
    const pending = request(a, expiring, { metric })
    sessions.del(expiring.session)
    await forbidden(pending)
    assert.equal(rows.all().length, 0)
    const responses = await Promise.all([request(a, me, { metric }), request(a, me, { metric })])
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409])
    const attached = responses.find(r => r.ok)!
    assert.equal(attached.headers.get("cache-control"), "private, no-store")
    assert.deepEqual(goals.view(a.id, me)?.options, [
      { id: metric, label: "Shorter working time for comparable delivered quests", unit: "ms" },
    ])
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
    assert.equal(rows.all().filter(r => r.kind === "baseline").length, 1)
    save("project", { ...workspace, archived: now })
    await forbidden(request(a))
    save("project", workspace)
    save("quest", { ...done, small: true })
    assert.deepEqual(goals.view(a.id, me)?.goal, { metric, verdict: "unavailable" })
    save("quest", done)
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

    const expired = actor("expired", true)
    const original = goals
    goals = makeReleaseGoals(fixture, {
      ...store,
      async create(key, row) {
        const saved = await store.create(key, row)
        sessions.del(expired.session)
        return saved
      },
    }, () => now)
    await forbidden(request(ordinary, expired, { metric }))
    assert.equal(goals.view(ordinary.id, expired), undefined)
    goals = original

    const revoked = quest(project("revoked"))
    assert.equal(await goals.attach(revoked.id, me, metric), 200)
    await deliver(revoked, now)
    await scan()
    assert.equal(reads.at(-1), "revoked/baseline")
    const checkpoints = structuredClone(rows.entries())
    afterRead = () => { save("user", { ...get("user", me.id)!, role: "guest" }) }
    now += week
    await scan()
    assert.equal(reads.at(-1), "revoked/outcome")
    assert.deepEqual(rows.entries(), checkpoints)
    afterRead = undefined
    const before = reads.length
    restart()
    await scan()
    await forbidden(request(a))
    await forbidden(request(revoked))
    assert.equal(reads.length - before, 0)
    console.log(JSON.stringify({ denied, revokedSampleReads: reads.length - before }))
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}

async function metricCases(at: number) {
  const { approvedMetrics, compareGoal, goalWeek, sampleMetric } = await import("../../src/release-metrics.ts")

  const week = 604_800_000
  assert.equal(goalWeek, week)
  const metric = "working-ms"
  assert.deepEqual(approvedMetrics.map(m => m.id), [metric])
  assert.equal(approvedMetrics[0]!.eligibility, "global-owner")

  function quest(id: string, ended: number, duration: number): Quest {
    const start = ended - duration
    return {
      id, n: 1, title: id, goal: id, project: "here", round: 1, state: "delivered",
      at: start, ended, commit: "a".repeat(40),
      events: [{ what: "posted", at: start }, { what: "delivered", at: ended }],
    }
  }
  const target = quest("target", at, 900)
  function receipt(q: Quest): EtaReceipt {
    return { quest: q.id, at: q.ended!, kind: "live", ref: q.commit! }
  }

  // Test-only metric adapter. Inject synthetic deliveries into the approved
  // measure so no fixture ID, switch or alternative data reader ships.
  function fixtureMetric(quests: Quest[], overrides: Partial<GoalHistory> = {}) {
    const history = {
      project: "here", owner: true, tasks: [], quests: [target, ...quests],
      receipts: [target, ...quests].map(receipt), ...overrides,
    }
    const baseline = sampleMetric(metric, target, "baseline", history)!
    const outcome = sampleMetric(metric, target, "outcome", history)!
    return { baseline, outcome, verdict: compareGoal(metric, baseline, outcome), history }
  }

  const first = quest("first", at - week, 100)
  const last = quest("last", at - 1, 300)
  const paused = quest("paused", at, 200)
  paused.events!.splice(1, 0, { what: "paused", at: at - 150 }, { what: "resumed", at: at - 50 })
  const rows = [
    first, last, paused, quest("zero", at + week - 1, 0),
    quest("early", at - week - 1, 800), quest("late", at + week, 800),
    { ...quest("elsewhere", at, 800), project: "there" },
    { ...quest("small", at, 800), small: true },
    { ...quest("partial", at, 800), events: [] },
    { ...quest("report", at, 800), report: { short: "x", text: "x", suggests: [] } },
    { ...quest("stopped", at, 800), state: "stopped" as const },
    quest("repo", at, 800), quest("stale", at, 800), quest("unknown", at, 800),
  ]
  const receipts = [target, ...rows].filter(q => q.id !== "unknown").map(receipt)
  for (const r of receipts) {
    if (r.quest === "repo") r.kind = "repository"
    if (r.quest === "stale") r.at--
  }
  const edges = fixtureMetric(rows, { receipts, quests: [target, ...rows, first] })
  assert.deepEqual(edges.baseline.sample, { from: at - week, to: at, n: 2, value: 200 })
  assert.deepEqual(edges.outcome.sample, { from: at, to: at + week, n: 2, value: 50 })
  assert.equal(edges.verdict, "low-sample")
  assert.equal(fixtureMetric(rows, { receipts: [] }).verdict, "missing")
  assert.equal(fixtureMetric(rows, { owner: false }).verdict, "unavailable")
  assert.equal(fixtureMetric(rows, { project: "there" }).verdict, "unavailable")
  for (const id of ["fixture", "abandoned-uploads", "__proto__"]) {
    assert.equal(sampleMetric(id, target, "baseline", edges.history), undefined)
    assert.equal(compareGoal(id, edges.baseline, edges.outcome), "unavailable")
  }

  function weeks(before: number[], after: number[]) {
    return fixtureMetric([
      ...before.map((ms, i) => quest("a" + i, at - week + i, ms)),
      ...after.map((ms, i) => quest("b" + i, at + i, ms)),
    ])
  }

  const slow = [90, 95, 100, 100, 105, 110, 120]
  const fast = [0, 5, 10, 10, 15, 20, 25]
  const win = weeks(slow, fast)
  assert.equal(win.verdict, "improved")
  assert.equal(weeks(fast, slow).verdict, "worse")
  assert.equal(weeks(slow, slow).verdict, "inconclusive")
  assert.equal(weeks(slow, [...fast, 90]).verdict, "inconclusive")
  assert.equal(weeks(slow, [...fast, 140]).verdict, "inconclusive")
  assert.equal(weeks(slow.slice(1), fast).verdict, "low-sample")
  assert.equal(weeks(slow, fast.slice(1)).verdict, "low-sample")
  const zero = weeks(slow, fast.map(() => 0))
  assert.equal(zero.outcome.sample.value, 0)
  assert.equal(zero.verdict, "improved")
  const empty = weeks(slow, [])
  assert.equal(empty.outcome.sample.value, null)
  assert.equal(empty.verdict, "missing")
  assert.equal(weeks([], fast).verdict, "missing")
  assert.equal(compareGoal(metric, win.baseline, { ...win.outcome, metric: "fixture" }), "unavailable")
  assert.equal(compareGoal(metric, win.baseline, { ...win.outcome, unit: "s" as "ms" }), "unavailable")
  assert.equal(compareGoal(metric, win.baseline, { ...win.outcome, cohort: "other" }), "unavailable")
  assert.equal(compareGoal(metric, win.baseline, {
    ...win.outcome, sample: { ...win.outcome.sample, to: at + week - 1 },
  }), "unavailable")
  console.log("Seven days, verified deliveries only", win.baseline.sample, win.outcome.sample, win.verdict)
  console.log("Boundaries, pauses, access, missing, zero, low samples, worsening and uncertainty passed")
}
