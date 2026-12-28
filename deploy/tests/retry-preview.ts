/** Compare the caller's preview to the real manual retry in an isolated store. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { RetryPreview } from "../../src/retry-preview.ts"
import type { Question, Run } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-retry-preview-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, listen, save, savePeople } = await import("../../src/store.ts")
  const { kinds } = await import("../../src/schema.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  const { orders } = await import("../../src/orders/quest.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { limited } = await import("../../src/models.ts")
  const { questConfirmation } = await import("../../src/quest-confirmation.ts")
  const { readyTasks } = await import("../../src/engine/ready-tasks.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const owner = { id: "owner", owner: true, session: "one" }
  const member = { id: "member", owner: false, session: "two" }
  const outsider = { id: "outside", owner: false, session: "three" }
  for (const me of [owner, member, outsider]) save("user", {
    id: me.id, name: me.id, email: me.id + "@example.invalid", role: me.owner ? "owner" : "guest", at: 1,
  })
  const p = save("project", { id: "roads", name: "Roads", url: "https://example.invalid/roads", branch: "main",
    push: "ask", rule: "any", servers: [], models: BALANCED, members: [member.id] })
  let n = 0, dispatches = 0
  byAgent.run = async () => { dispatches++; throw Error("Unexpected worker command") }
  const quest = (patch: Partial<Kept> = {}) => save("quest", {
    id: "road-" + ++n, n, project: p.id, title: "Map", goal: "Map route", state: "stuck",
    round: 2, starts: 3, at: 1, ...patch,
  } as Kept) as Kept
  const task = (q: Kept, n: number, patch: Partial<KeptTask> = {}) => save("task", {
    id: q.id + "-" + n, n, quest: q.id, title: "Route " + n, brief: "Private instructions", after: [],
    tries: 2, state: "stuck", ...patch,
  } as KeptTask) as KeptTask
  const run = (thread: string): Run => ({ thread, server: "one", model: "codex/test", started: 1, link: "" })
  const workerStart = { server: "one", model: "codex/test", title: "Private launch", key: "plan",
    token: "private-token", branch: "ichor/q3-plan-1", base: "origin/ichor/q3", had: 0 }
  const question = (n: number, thread: string): Question => ({
    id: "ask-" + n, n, thread, who: "task", kind: "asked", about: "other", at: 1, server: "one",
    parts: [{ text: "Private prompt", choices: [] }], state: "open",
  })
  const snapshot = () => JSON.stringify(kinds.map(kind => all(kind)))
  function preview(q: Kept, me: Me = owner): RetryPreview {
    const before = snapshot(), count = dispatches
    let writes = 0
    const stop = listen(() => writes++)
    try {
      const reply = orders["quest.retryPreview"]({ id: q.id, what: "again", ticket: "request-1" }, me)
      assert.equal(reply.retryPreview.ticket, "request-1")
      assert.doesNotMatch(reply.retryPreview.output, /Private|private-token/)
      const result: RetryPreview = JSON.parse(reply.retryPreview.output)
      assert.ok(result.confirmation)
      return result
    } finally {
      stop()
      assert.equal(writes, 0)
      assert.equal(snapshot(), before)
      assert.equal(dispatches, count)
    }
  }
  const again = (q: Kept, shown: RetryPreview, me: Me = owner, extra = {}) =>
    orders.quest({ id: q.id, what: "again", confirmation: shown.confirmation, ...extra }, me)
  const q = quest({ questions: [question(1, "working"), question(2, "gone"),
    { ...question(3, "checking"), state: "answered", sent: false }, question(4, "provider")] })
  const done = task(q, 1, { state: "done", commit: "saved" })
  const failed = task(q, 2, { after: [1], parked: { thread: "old", branch: "saved" } })
  const dependent = task(q, 3, { state: "waiting", after: [2] })
  const active = task(q, 4, { state: "running", run: run("working") })
  const check = task(q, 5, { state: "running", check: run("checking"), commit: "checked" })
  const pending = task(q, 6, { workerStart })
  const recovery = task(q, 7, { providerRecovery: {
    thread: "provider", attempts: 3, phase: "blocked", started: 1, why: "Private reason",
  } })
  const writer = task(q, 8, { run: run("writing") })
  limited.set("test", Date.now() + 60_000)
  const shown = preview(q)
  assert.equal(shown.extraUsd, null)
  assert.match(shown.kept.join("\n"), /Task 1 · Route 1/)
  assert.match(shown.kept.join("\n"), /Task 2 .*saved edits/)
  assert.deepEqual(shown.repeat.filter(s => s.startsWith("Task")), ["Task 2 · Route 2 · resume saved work"])
  assert.ok(shown.repeat.includes("Close question 2"))
  for (const text of ["Task 3 · Route 3 · waits for Task 2", "Task 4", "check continues", "pending launch",
    "provider recovery", "Task 8", "Question 1", "reply to question 3", "Question 4"])
    assert.ok(shown.protected.some(s => s.includes(text)), text)
  const theirs = preview(q, member)
  assert.doesNotMatch(JSON.stringify(theirs), /question/i)
  assert.throws(() => again(q, shown, member))
  assert.throws(() => preview(q, outsider))
  assert.throws(() => preview(q, { ...member, owner: true }))
  assert.throws(() => preview(q, { ...owner, trying: true }))
  for (const fields of [{ what: "stop" }, { ticket: "" }, { text: "approve" }, { confirmation: "old" }])
    assert.throws(() => orders["quest.retryPreview"]({ id: q.id, what: "again", ticket: "t", ...fields }, owner))
  save("task", { ...pending, workerStart: { ...workerStart, token: "replacement" } } as KeptTask)
  const changed = snapshot()
  assert.throws(() => again(q, shown), /changed/)
  assert.equal(snapshot(), changed)
  save("task", pending)
  assert.ok(limited.has("test"))
  again(q, theirs, member)
  assert.equal(limited.has("test"), false)
  assert.equal(get("quest", q.id)?.state, "working")
  assert.equal(get("quest", q.id)?.starts, 3)
  for (const t of [done, active, check]) assert.deepEqual(get("task", t.id), t)
  assert.equal(get("task", failed.id)?.tries, 0)
  assert.deepEqual((get("task", failed.id) as KeptTask).parked, failed.parked)
  assert.equal(get("task", dependent.id)?.state, "waiting")
  assert.deepEqual(readyTasks(tasksOf(q)).filter(t => !(t as KeptTask).workerStart && !(t as KeptTask).providerRecovery)
    .map(t => t.n), [2])
  assert.deepEqual((get("task", pending.id) as KeptTask).workerStart, workerStart)
  assert.deepEqual((get("task", recovery.id) as KeptTask).providerRecovery, recovery.providerRecovery)
  assert.equal(get("task", writer.id)?.state, "running")
  assert.deepEqual(get("quest", q.id)?.questions?.map(i => [i.state, i.sent]),
    [["open", undefined], ["closed", undefined], ["answered", false], ["open", undefined]])
  assert.throws(() => preview(q))
  assert.throws(() => again(q, shown))
  console.log("Only task 2 requeued for fresh work. Task 1, saved edits, dependencies, active workers, launches and replies matched the preview.")

  const edited = quest()
  const original = preview(edited)
  save("quest", { ...edited, goal: "A different route" })
  assert.throws(() => again(edited, original), /changed/)
  const pendingPlan = quest({ workerStart })
  const oldTask = task(pendingPlan, 1)
  const plan = preview(pendingPlan)
  assert.match(plan.repeat.join(), /pending Leader/)
  again(pendingPlan, plan)
  assert.deepEqual(get("task", oldTask.id), oldTask)
  assert.equal(get("quest", pendingPlan.id)?.state, "planning")
  assert.deepEqual(preview(quest()).repeat, ["Restart planning"])
  assert.match(preview(quest({ small: true })).repeat.join(), /Task 1/)
  const review = quest({ reviewOnly: true })
  task(review, 1, { state: "done", role: "scout", summary: "Report" })
  assert.deepEqual(preview(review).repeat, ["Finish the scout report"])
  const complete = quest()
  task(complete, 1, { state: "done" })
  assert.match(preview(complete).repeat.join(), /Angel review/)
  const repair = quest({ left: { findings: [1] }, findings: [
    { n: 1, weight: "must", text: "Private repair", rounds: [1], open: true },
  ] })
  task(repair, 1, { state: "done" })
  const fix = preview(repair)
  assert.match(fix.repeat.join(), /Task 2 .*Repair/)
  again(repair, fix)
  assert.equal(tasksOf(repair)[1]?.role, "repair")
  const fresh = quest()
  task(fresh, 1, { title: "Read\nroute" })
  task(fresh, 2, { state: "waiting", tries: 0 })
  assert.deepEqual(preview(fresh).repeat, [
    "Task 1 · Read route · retry with a new worker launch", "Task 2 · Route 2 · queue for work",
  ])
  const timeout = quest()
  task(timeout, 1, { run: { ...run("old"), ended: 2 }, why: "Not done in time." })
  assert.match(preview(timeout).repeat.join(), /check the previous worker/)
  const voice = quest({ voiceHold: { state: "working", check: { fingerprints: [], run: run("voice") } } })
  assert.match(preview(voice).repeat.join(), /original thread/)
  assert.match(preview(quest({ voiceHold: { state: "planning", unknown: "unknown" } })).repeat.join(), /waiting/)
  assert.match(preview(quest({ voiceHold: { state: "working" } })).repeat.join(), /Resume/)
  const target = quest()
  const joined = quest({ state: "stopped", joined: target.n, by: member.id })
  save("quest", { ...target, better: [{ from: joined.id, words: "Map", text: "Map", at: 1 }] })
  const apart = preview(joined, member)
  assert.match(apart.repeat.join(), /Remove this wish/)
  save("quest", { ...get("quest", target.id)!, state: "delivered" })
  assert.throws(() => again(joined, apart, member))
  assert.doesNotMatch(preview(joined).repeat.join(), /Remove/)
  assert.throws(() => preview(quest({ state: "stopped" }), member))
  assert.throws(() => preview(quest({ undo: { state: "asks", at: 1 } })))
  assert.throws(() => preview(quest({ planHold: "missing" })))
  const help = quest({ help: { n: 2, state: "asked", reasons: [], total: 1, question: "Try this?" } })
  assert.throws(() => again(help, preview(help), owner, { helpWake: 1, helpQuestion: "Try this?" }), /question has changed/)
  const legacy = quest({ help: help.help })
  orders.quest({ id: legacy.id, what: "again", confirmation: questConfirmation(legacy, p),
    helpWake: 2, helpQuestion: "Try this?" }, owner)
  assert.equal(get("quest", legacy.id)?.state, "planning")
  const pushed = quest({ pushed: 1, commit: "a".repeat(40) })
  const repository = preview(pushed)
  assert.equal(repository.extraUsd, 0)
  assert.deepEqual(repository.repeat, ["Mark repository delivery complete"])
  save("project", { ...p, live: "https://example.invalid" })
  assert.throws(() => again(pushed, repository))
  const live = preview(pushed)
  assert.equal(live.extraUsd, null)
  assert.deepEqual(live.repeat, ["Check the live version again"])
  again(pushed, live)
  assert.equal(get("quest", pushed.id)?.state, "going")
  const before = preview(help, member)
  savePeople(p.id, [], [])
  assert.throws(() => again(help, before, member))
  assert.throws(() => preview(help, member))
  save("project", { ...p, archived: 1 })
  assert.throws(() => preview(help))
  assert.equal(dispatches, 0)
  console.log("Planning, review, repair, joined, voice and pushed routes distinguished. No preview writes or dispatches. Stale and unauthorized retries refused.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
