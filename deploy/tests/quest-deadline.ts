import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { eta, usual } from "../../src/status.ts"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-deadline-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const now = Date.parse("2026-05-01T12:00:00Z")
const m = 60_000
const project = "deadline-fixture"
try {
  const { all, save } = await import("../../src/store.ts")
  const { firstEta } = await import("../../src/first-eta.ts")
  save("project", { id: project, name: project, live: "https://example.invalid" } as Project)
  const q: Quest = {
    id: "current", project, n: 10, title: "Delivery", goal: "", round: 1,
    state: "going", at: now - 30 * m, pushed: now, events: [{ at: now - 30 * m, what: "posted" }],
  }
  for (let n = 1; n <= 5; n++) {
    const ended = now - n * 120 * m
    const at = ended - 11 * m
    save("quest", {
      ...q, id: "history-" + n, n, at, pushed: at + m, ended, state: "delivered",
      events: [{ at, what: "posted" }, { at: ended, what: "delivered" }],
    })
  }
  save("quest", q)
  save("quest", { ...q, id: "short", n: 11, pushed: now - 7 * m })
  save("quest", { ...q, id: "long", n: 12, pushed: now - 2 * m })
  const history = usual(all("quest"), [], project, { live: true })
  assert.ok(history.forecast)

  // Exercise the existing ETA API before loading the deadline module absent on the old checkout.
  const prior = eta(q, [], history, { now })
  assert.ok(prior?.known)
  const previous = { at: now, estimate: prior }
  assert.equal(eta(q, [], history, { now: now + 3 * m, previous })?.revision, undefined)
  const moved = { ...q, pushed: now + 3 * m }
  assert.deepEqual(eta(moved, [], history, { now: now + 3 * m, previous })?.revision,
    { fromAt: now + 10 * m, toAt: now + 13 * m })
  assert.equal(eta(moved, [], history, { now: now + 3 * m, previous, live: false })?.revision, undefined)
  assert.equal(eta({ ...moved, state: "push?" }, [], history, { now: now + 3 * m, previous })?.revision, undefined)

  const { deadlineForecast, deadlineStep } = await import("../../src/quest-deadline-forecast.ts")
  assert.deepEqual(deadlineForecast(q, now), { finishAt: now + 10 * m })
  for (const behind of [[11, 12], [12, 11]]) {
    assert.deepEqual(deadlineForecast({ ...q, behind }, now), { finishAt: now + 18 * m, blockerN: 12 })
  }
  assert.equal(deadlineForecast({ ...q, state: "push?" }, now), undefined)
  assert.equal(deadlineForecast({ ...q, behind: [999] }, now), undefined)
  assert.equal(deadlineForecast({ ...q, state: "paused" }, now), undefined)
  assert.equal(firstEta(q.id), undefined)

  save("project", { id: "wide", name: "Wide" } as Project)
  for (let n = 1; n <= 10; n++) {
    const ended = now - (11 - n) * 180 * m
    const pushed = ended - (n > 8 ? 118 : 1) * m
    const at = pushed - m
    save("quest", {
      ...q, id: "wide-" + n, project: "wide", n, at, pushed, ended, state: "delivered",
      events: [{ at, what: "posted" }, { at: ended, what: "delivered" }],
    })
  }
  assert.deepEqual(deadlineForecast({ ...q, project: "wide", n: 11 }, now), { finishAt: now + 120 * m })

  // At minute 12 the upper bound still uses the minute-11 look (next is 13).
  // A 16-minute review plus a 2-minute release cap therefore shows 7 minutes.
  const table = (minutes: number) => new Float64Array(8).fill(minutes)
  const review = { forecast: { ...history.forecast, model: {
    ...history.forecast.model, judgeRoundDurs: table(16), fromJudgeDurs: table(16), liveDurs: table(1),
  } } }
  const retry: Quest = {
    ...q, state: "judging", pushed: undefined, events: [
      { at: q.at, what: "posted" },
      { at: now - 12 * m, what: "judge" },
      { at: now, what: "again", who: "judge", cause: "server" },
    ],
  }
  const before = eta({
    ...retry, events: retry.events!.slice(0, -1),
    judge: { server: "", thread: "", link: "", model: "", started: now - 12 * m },
  }, [], review, { now })
  assert.equal(before?.presentation?.upperMin, 7)
  const expected = { fromAt: now + 7 * m, toAt: now + 18 * m }
  const known = eta(retry, [], review, { now })
  assert.equal(known?.presentation?.upperMin, 18)
  assert.deepEqual(known?.revision, { ...expected, reason: "a server stopped answering" })
  assert.equal(known?.longer, "Takes longer: a server stopped answering")
  const unexplained = eta({
    ...retry, judge: { server: "", thread: "", link: "", model: "", started: now },
    events: [
      { at: q.at, what: "posted" },
      { at: now - 13 * m, what: "again", who: "judge", cause: "server" },
      { at: now - 12 * m, what: "judge" },
      { at: now, what: "judge" },
    ],
  }, [], review, { now })
  assert.deepEqual(unexplained?.revision, expected)
  assert.equal(unexplained?.longer, undefined)
  const rounded = { forecast: { ...review.forecast, model: { ...review.forecast.model, liveDurs: table(23) } } }
  const first = eta(q, [], rounded, { now })
  assert.ok(first?.known)
  assert.equal(first.presentation?.middleMin, 25)
  const next = eta(q, [], rounded, { now: now + m, previous: { at: now, estimate: first } })
  assert.equal(next?.presentation?.middleMin, 20)
  assert.equal(next?.revision, undefined)

  const deadline = now + 15 * m
  let state: ReturnType<typeof deadlineStep> | undefined
  const alerts: number[] = []
  const onTime = deadlineForecast(q, now)?.finishAt
  const late = deadlineForecast({ ...q, behind: [11, 12] }, now)?.finishAt
  const unknown = deadlineForecast({ ...q, behind: [999] }, now)?.finishAt
  for (const finish of [unknown, onTime, late, late, unknown, late, deadline, unknown, late, late]) {
    state = deadlineStep(state, deadline, finish)
    if (state.notify) alerts.push(state.episode)
  }
  assert.deepEqual(alerts, [1, 2])
  assert.deepEqual(state, { late: true, episode: 2, notify: false })
  assert.equal(firstEta(q.id), undefined)
  console.log({ retry: known?.revision, unexplained: unexplained?.revision, alerts })
} finally {
  rmSync(home, { recursive: true, force: true })
}
