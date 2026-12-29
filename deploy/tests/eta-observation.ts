import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { mock } from "bun:test"
import { ETA_STEP_MS } from "../../src/eta.ts"
import * as status from "../../src/status.ts"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-eta-observation-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const realNow = Date.now
const start = Date.parse("2026-05-01T00:00:00Z")
const minute = 60_000
let clock = start + 123
try {
  const observation = new URL("../../src/eta-observation.ts", import.meta.url)
  assert.ok(await Bun.file(observation).exists(), "src/eta-observation.ts must exist")
  const { eta, usual } = status
  const ETA_ESTIMATOR_VERSION = (status as unknown as Record<string, unknown>).ETA_ESTIMATOR_VERSION
  assert.equal(typeof ETA_ESTIMATOR_VERSION, "string", "src/status.ts must export ETA_ESTIMATOR_VERSION")
  const { save, all } = await import("../../src/store.ts")
  type Evidence = Parameters<typeof import("../../src/first-eta.ts").recordFirstEta>[0]
  const writes: Evidence[] = []
  let failing = false
  mock.module("../../src/first-eta.ts", () => ({
    async recordFirstEta(value: Evidence) {
      if (failing) throw new Error("storage offline")
      writes.push(value)
      return value
    },
  }))
  const { observeEta } = await import("../../src/eta-observation.ts")
  Date.now = () => clock

  function workspace(id: string, durations: number[]) {
    save("project", { id, name: id, live: "https://example.org" } as Project)
    durations.forEach((minutes, i) => {
      const ended = start - (durations.length - i) * 180 * minute
      const pushed = ended - minutes * minute
      const at = pushed - minute
      save("quest", {
        id: id + i, n: i + 1, project: id, title: "History", goal: "", round: 1,
        state: "delivered", at, pushed, ended, events: [{ at, what: "posted" }, { at: ended, what: "delivered" }],
      })
    })
  }
  workspace("p", [22.1, 22.1, 22.1, 22.1, 22.1])
  workspace("wide", [1, 1, 1, 1, 1, 1, 1, 1, 118, 118])
  workspace("new", [])
  const q: Quest = {
    id: "current", project: "p", n: 42, title: "Current", goal: "", state: "going",
    at: start, pushed: start, round: 1, events: [{ at: start, what: "posted" }],
  }
  save("quest", q)
  const full = { quest: q.id, form: "full", text: "Live in about 20 min, at most 25 min" }
  const short = { quest: q.id, form: "short", text: "about 20 min" }
  const version = `${String(ETA_ESTIMATOR_VERSION)}:kept`
  const shown = { quest: q.id, at: clock, version, target: "live", start: "shown" }
  const estimate = eta(q, [], usual(all("quest"), [], "p"), { live: true })
  assert.equal(estimate?.middle, 22 * minute)
  assert.equal(estimate?.high, 23 * minute)
  assert.equal(estimate?.text, full.text)
  assert.equal(writes.length, 0)

  for (const bad of [
    null, [], {}, 42, { ...full, quest: "42" }, { ...full, quest: 42 }, { ...full, quest: "x".repeat(500) },
    { ...full, text: "x".repeat(500) }, { ...full, text: full.text + " " }, { ...full, text: [full.text] },
    { ...full, form: "short" }, { ...short, form: "full" }, { ...short, form: "tiny" },
    ...["at", "source", "version", "start", "middleMin", "upperMin", "target", "project", "presentation"]
      .map(key => ({ ...full, [key]: 1 })),
  ]) assert.equal(await observeEta(bad, "page"), false)
  assert.equal(await observeEta(full, "api", "wide"), false)
  for (const state of ["stopped", "paused", "stuck", "delivered"] as const) {
    save("quest", { ...q, state })
    assert.equal(await observeEta(full, "page"), false)
  }
  for (const change of [{ small: true }, { project: "missing" }, { project: "new" }, { behind: [999] }]) {
    save("quest", { ...q, ...change })
    assert.equal(await observeEta(full, "page"), false)
    assert.equal(await observeEta({ ...full, text: "Too early to say" }, "page"), false)
  }
  save("quest", q)
  const p = all("project").find(p => p.id === "p")!
  save("project", { ...p, archived: start })
  assert.equal(await observeEta(full, "page"), false)
  save("project", { ...p, live: undefined })
  assert.equal(await observeEta(full, "page"), false)
  assert.equal(writes.length, 0)

  save("quest", { ...q, state: "push?" })
  assert.equal(await observeEta(short, "cli", "p"), true)
  assert.deepEqual(writes.pop(), { ...shown, source: "cli", middleMin: 20, start: "decision", target: "done" })
  save("project", p)
  save("quest", q)
  failing = true
  await assert.rejects(observeEta(full, "api"), /storage offline/)
  failing = false
  assert.equal(await observeEta(full, "api", "p"), true)
  assert.deepEqual(writes.pop(), { ...shown, source: "api", middleMin: 20, upperMin: 25 })
  assert.equal(await observeEta(short, "page"), true)
  assert.deepEqual(writes.pop(), { ...shown, source: "page", middleMin: 20 })

  save("quest", { ...q, project: "wide" })
  assert.equal(await observeEta(full, "page"), false)
  assert.equal(await observeEta({ ...full, text: "Live in at most 2 h" }, "page"), true)
  assert.deepEqual(writes.pop(), { ...shown, source: "page", upperMin: 120 })

  // At 3:30 the midpoint is 19, at 4:00 it is 18. A delayed report still carries the 19.
  save("quest", q)
  clock += 4 * minute
  const prior = { ...short, text: "about 19 min" }
  assert.equal(await observeEta(prior, "page"), true)
  assert.deepEqual(writes.pop(), { ...shown, at: clock, source: "page", middleMin: 19 })
  assert.equal(await observeEta({ ...short, text: "about 18 min" }, "page"), true)
  assert.deepEqual(writes.pop(), { ...shown, at: clock, source: "page", middleMin: 18 })
  clock += ETA_STEP_MS
  assert.equal(await observeEta(prior, "page"), false)
  assert.equal(writes.length, 0)
  const fixtures = await import("../made-up.ts")
  clock = fixtures.NOW
  save("project", fixtures.project)
  for (const item of fixtures.quests) save("quest", item)
  for (const item of fixtures.tasks) save("task", item)
  const asking = fixtures.byKey.asking!
  const plan = eta(asking, fixtures.tasks, usual(fixtures.quests, fixtures.tasks, asking.project, { live: true }), { live: true })!
  assert.match(plan.text, /after your Go$/)
  const approval = { quest: asking.id, form: "full", text: plan.text.replace("after your Go", "after you choose Start") }
  assert.equal(await observeEta(approval, "api"), false)
  assert.equal(await observeEta(approval, "cli"), false)
  assert.equal(await observeEta({ ...approval, text: approval.text + " " }, "page"), false)
  assert.equal(await observeEta({ ...approval, text: approval.text.replace(/\d+/, "999") }, "page"), false)
  assert.equal(await observeEta(approval, "page"), true)
  assert.deepEqual(writes.pop(), { ...plan.presentation, at: clock, source: "page" })
  assert.equal(await observeEta({ ...approval, text: plan.text }, "page"), true)
  assert.deepEqual(writes.pop(), { ...plan.presentation, at: clock, source: "page" })
  console.log("Start and legacy forecasts record the same plan approval. Altered times and unrecognized wording rejected.")
  console.log("ETA observations matched displayed values, scope, eligibility and clock rollover.")
} finally {
  Date.now = realNow
  rmSync(home, { recursive: true, force: true })
}
