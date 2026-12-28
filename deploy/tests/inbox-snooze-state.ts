/** Deterministic clock, record and local-time checks for Inbox snooze grouping. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { Need } from "../../src/needs.ts"
import type { InboxSnooze } from "../../src/inbox-snooze.ts"

process.env.TZ = "America/New_York"
assert.ok(existsSync(new URL("../../src/web/game/inbox-snooze-state.ts", import.meta.url)),
  "Inbox needs snooze state to separate unresolved questions until their return time")
const { splitSnoozes, localSnoozeChoices, watchSnoozes, useSnoozeNow } = await import("../../src/web/game/inbox-snooze-state.ts")

const base = Date.UTC(2026, 5, 10, 14, 0, 0)
const at = (hours: number, minutes = 0) => base + hours * 60 * 60_000 + minutes * 60_000
const need = (key: string, extra: Partial<Need> = {}): Need => ({
  key,
  kind: "question",
  at: base,
  title: key,
  body: key,
  url: "/#inbox/" + key,
  answers: [],
  question: key,
  ...extra,
})

function timed(target: Need, until: number): InboxSnooze {
  return {
    project: target.project ?? "",
    key: target.key,
    at: target.at,
    trigger: { kind: "time", until },
  }
}

const alpha = need("q1:question:q1-q1", { project: "p1", quest: "q1", title: "This afternoon?" })
const beta = need("q2:question:q2-q1", { project: "p2", quest: "q2", title: "This afternoon?" })
const gamma = need("ask:god-1", { project: "p1", message: "god-1", title: "Which time?" })
const delta = need("q3:owner:disk:3", { project: "p3", quest: "q3", kind: "owner", question: undefined, title: "Free disk space" })

// Before expiry: one unresolved question stays visible as snoozed, others stay open in input order.
const deadline = at(1, 0)
const one = timed(alpha, deadline)
{
  const out = splitSnoozes([alpha, beta, gamma], [one], deadline - 1)
  assert.deepEqual(out.snoozed, [alpha])
  assert.deepEqual(out.active, [beta, gamma])
  assert.equal(out.next, deadline)
  assert.equal(out.active.length + out.snoozed.length, 3)
}

// Exact expiry and repeated ticks: the original question is active once, never duplicated or synthesized.
for (const now of [deadline, deadline, deadline + 1, deadline + 60_000, deadline + 86_400_000]) {
  const out = splitSnoozes([alpha, beta, gamma], [one], now)
  assert.deepEqual(out.active, [alpha, beta, gamma])
  assert.deepEqual(out.snoozed, [])
  assert.equal(out.next, undefined)
  assert.equal(out.active.filter(item => item.key === alpha.key).length, 1)
}

// Early return (record removed) restores the same original immediately, even long before its old time.
assert.deepEqual(splitSnoozes([alpha, beta, gamma], [], deadline - 10_000), {
  active: [alpha, beta, gamma], snoozed: [], next: undefined,
})
assert.deepEqual(splitSnoozes([alpha, beta, gamma], undefined, deadline - 10_000), {
  active: [alpha, beta, gamma], snoozed: [], next: undefined,
})

// Priority order and filters pass through unchanged; each group preserves the input selection order.
const early = at(0, 30)
const late = at(2, 0)
const gammaRecord = timed(gamma, early)
const alphaRecord = timed(alpha, late)
{
  const visible = [gamma, delta, alpha, beta]
  const out = splitSnoozes(visible, [alphaRecord, gammaRecord], base)
  assert.deepEqual(out.active, [delta, beta])
  assert.deepEqual(out.snoozed, [gamma, alpha])
  assert.equal(out.next, early)
  const filtered = splitSnoozes([delta, beta], [alphaRecord, gammaRecord], base)
  assert.deepEqual(filtered.active, [delta, beta])
  assert.deepEqual(filtered.snoozed, [])
  assert.equal(filtered.next, undefined)
  const projectFiltered = splitSnoozes([alpha, beta], [alphaRecord, gammaRecord], base)
  assert.deepEqual(projectFiltered.active, [beta])
  assert.deepEqual(projectFiltered.snoozed, [alpha])
  assert.equal(projectFiltered.next, late)
}

// Stale records never add a question, and settled/revoked needs (absent from visible) leave nothing behind.
{
  const stale = timed(delta, early)
  const out = splitSnoozes([alpha], [stale], base)
  assert.deepEqual(out.active, [alpha])
  assert.deepEqual(out.snoozed, [])
  assert.equal(out.next, undefined)
  for (const visible of [[], [beta]]) {
    const gone = splitSnoozes(visible, [alphaRecord], base)
    assert.deepEqual(gone.snoozed, [])
    assert.equal(gone.active.length, visible.length)
    assert.equal(gone.next, undefined)
  }
}

// Identical question titles/numbers across quests remain separate entries with separate deadlines.
{
  const twin = need("q4:question:q4-q1", { project: "p4", quest: "q4", title: alpha.title })
  const twinRecord = timed(twin, early)
  const out = splitSnoozes([alpha, twin], [alphaRecord, twinRecord], base)
  assert.deepEqual(out.active, [])
  assert.deepEqual(out.snoozed, [alpha, twin])
  assert.equal(out.next, early)
  const onlyFirst = splitSnoozes([alpha, twin], [alphaRecord], base)
  assert.deepEqual(onlyFirst.active, [twin])
  assert.deepEqual(onlyFirst.snoozed, [alpha])
  assert.equal(onlyFirst.next, late)
  const onlySecond = splitSnoozes([alpha, twin], [twinRecord], base)
  assert.deepEqual(onlySecond.active, [alpha])
  assert.deepEqual(onlySecond.snoozed, [twin])
  assert.equal(onlySecond.next, early)
}

// After the earlier of two deadlines, exactly the other one remains snoozed and drives the next wake.
{
  const between = splitSnoozes([gamma, alpha, delta], [gammaRecord, alphaRecord], early)
  assert.deepEqual(between.active, [gamma, delta])
  assert.deepEqual(between.snoozed, [alpha])
  assert.equal(between.next, late)
  const done = splitSnoozes([gamma, alpha, delta], [gammaRecord, alphaRecord], late)
  assert.deepEqual(done.active, [gamma, alpha, delta])
  assert.deepEqual(done.snoozed, [])
  assert.equal(done.next, undefined)
}

// Local choices: only future local instants, calendar day arithmetic and deduplication.
const local = (y: number, month: number, d: number, h: number, minute = 0, second = 0, ms = 0) =>
  new Date(y, month - 1, d, h, minute, second, ms).getTime()
const labels = (choices: { label: string }[]) => choices.map(choice => choice.label)
const assertFuture = (choices: { until: number }[], now: number) => {
  const seen = new Set<number>()
  for (const choice of choices) {
    assert.ok(choice.until > now)
    assert.ok(!seen.has(choice.until), "choice instants are distinct")
    seen.add(choice.until)
  }
}

{
  const morning = local(2026, 6, 10, 10, 0)
  const choices = localSnoozeChoices(morning)
  assert.deepEqual(labels(choices), ["This afternoon at 15:00", "In an hour", "Tomorrow morning at 09:00"])
  assert.deepEqual(choices.map(choice => choice.until), [
    local(2026, 6, 10, 15, 0),
    morning + 60 * 60_000,
    local(2026, 6, 11, 9, 0),
  ])
  assertFuture(choices, morning)

  const justBefore = local(2026, 6, 10, 14, 59, 59, 999)
  assert.deepEqual(labels(localSnoozeChoices(justBefore)), [
    "This afternoon at 15:00", "In an hour", "Tomorrow morning at 09:00",
  ])
  assertFuture(localSnoozeChoices(justBefore), justBefore)

  const exactly = local(2026, 6, 10, 15, 0)
  const after = localSnoozeChoices(exactly)
  assert.deepEqual(labels(after), ["In an hour", "Tomorrow morning at 09:00"])
  assert.deepEqual(after.map(choice => choice.until), [
    exactly + 60 * 60_000,
    local(2026, 6, 11, 9, 0),
  ])
  assertFuture(after, exactly)
  for (const lateNow of [local(2026, 6, 10, 15, 1), local(2026, 6, 10, 23, 30)]) {
    assert.ok(!labels(localSnoozeChoices(lateNow)).includes("This afternoon at 15:00"))
    assertFuture(localSnoozeChoices(lateNow), lateNow)
  }

  // 14:00 makes "In an hour" the same instant as 15:00; keep one choice only.
  const dedup = localSnoozeChoices(local(2026, 6, 10, 14, 0))
  assert.deepEqual(labels(dedup), ["This afternoon at 15:00", "Tomorrow morning at 09:00"])
  assert.deepEqual(dedup.map(choice => choice.until), [
    local(2026, 6, 10, 15, 0),
    local(2026, 6, 11, 9, 0),
  ])
  assertFuture(dedup, local(2026, 6, 10, 14, 0))

  // Midnight, month and year boundaries use local calendar arithmetic, not 24-hour additions.
  const newYear = local(2026, 12, 31, 23, 30)
  const yearChoices = localSnoozeChoices(newYear)
  assert.deepEqual(labels(yearChoices), ["In an hour", "Tomorrow morning at 09:00"])
  assert.equal(yearChoices[1]!.until, local(2027, 1, 1, 9, 0))
  assertFuture(yearChoices, newYear)

  const monthEnd = local(2026, 1, 31, 20, 0)
  assert.equal(localSnoozeChoices(monthEnd).find(choice => choice.label === "Tomorrow morning at 09:00")!.until,
    local(2026, 2, 1, 9, 0))

  // Spring forward in America/New_York: 2026-03-08 skips 02:00 -> 03:00.
  const springEve = local(2026, 3, 7, 23, 30)
  const springChoices = localSnoozeChoices(springEve)
  const springMorning = springChoices.find(choice => choice.label === "Tomorrow morning at 09:00")!
  assert.equal(springMorning.until, Date.UTC(2026, 2, 8, 13, 0, 0))
  assert.equal(new Date(springMorning.until).getHours(), 9)
  assert.equal(new Date(springMorning.until).getDate(), 8)
  assert.equal(new Date(springMorning.until).getTimezoneOffset(), 240)
  assert.equal(springMorning.until - springEve, 8.5 * 60 * 60_000)
  assertFuture(springChoices, springEve)
  const springNoon = local(2026, 3, 8, 13, 0)
  const springAfternoon = localSnoozeChoices(springNoon).find(choice => choice.label === "This afternoon at 15:00")!
  assert.equal(springAfternoon.until, Date.UTC(2026, 2, 8, 19, 0, 0))
  assert.equal(new Date(springAfternoon.until).getHours(), 15)
  assert.equal(new Date(springAfternoon.until).getTimezoneOffset(), 240)
  assert.ok(springAfternoon.until > springNoon)

  // Fall back: 2026-11-01 repeats the 01:00 hour, so tomorrow 09:00 is 10.5 real hours away.
  const fallEve = local(2026, 10, 31, 23, 30)
  const fallChoices = localSnoozeChoices(fallEve)
  const fallMorning = fallChoices.find(choice => choice.label === "Tomorrow morning at 09:00")!
  assert.equal(fallMorning.until, Date.UTC(2026, 10, 1, 14, 0, 0))
  assert.equal(new Date(fallMorning.until).getHours(), 9)
  assert.equal(new Date(fallMorning.until).getDate(), 1)
  assert.equal(new Date(fallMorning.until).getTimezoneOffset(), 300)
  assert.equal(fallMorning.until - fallEve, 10.5 * 60 * 60_000)
  assertFuture(fallChoices, fallEve)
}

// One elapsed hour crosses the missing hour in spring and repeats 01:30 in autumn.
for (const start of [Date.UTC(2026, 2, 8, 6, 30), Date.UTC(2026, 10, 1, 5, 30), local(2026, 12, 31, 23)]) {
  assert.equal(localSnoozeChoices(start).find(c => c.label === "In an hour")?.until, start + 3_600_000)
}

const stale = [{ ...one, project: "p2" }, { ...one, key: beta.key }, { ...one, at: alpha.at - 1 }]
assert.deepEqual(splitSnoozes([alpha], stale, base), { active: [alpha], snoozed: [], next: undefined })
const simultaneous = [one, timed(beta, deadline), gammaRecord]
for (const now of [deadline, deadline, late]) {
  assert.deepEqual(splitSnoozes([beta, gamma, alpha], simultaneous, now),
    { active: [beta, gamma, alpha], snoozed: [], next: undefined })
}

// Use the effect's real subscription and cleanup with a manually advanced wall clock.
let wall = base
const ticks: number[] = []
const pending = new Map<() => void, number>()
const connections = new Set<() => void>()
const clock = {
  page: new EventTarget(),
  tab: new EventTarget(),
  now: () => wall,
  hello(wake: () => void) {
    connections.add(wake)
    return () => { connections.delete(wake) }
  },
  later(wake: () => void, delay: number) {
    assert.equal(pending.size, 0, "only one timer may be armed")
    pending.set(wake, wall + delay)
    return () => { pending.delete(wake) }
  },
}
function timer(due: number) {
  assert.deepEqual([...pending.values()], [due])
  return [...pending.keys()][0]!
}
const watch = (records: InboxSnooze[]) => watchSnoozes(records, base, t => ticks.push(t), clock)
let stop = watch([alphaRecord])
const obsolete = timer(late)
stop()
assert.equal(pending.size, 0)
stop = watch(simultaneous)
wall = early - 1
obsolete()
assert.deepEqual(ticks, [])
timer(early)() // early callback must leave the last millisecond scheduled
timer(early)
wall = early
timer(early)()
timer(deadline)
wall = deadline
timer(deadline)()
assert.equal(pending.size, 0)
for (const wake of connections) wake()
assert.deepEqual(ticks, [early - 1, early, deadline])
stop()

for (const [target, event] of [
  [clock.tab, "visibilitychange"], [clock.tab, "resume"], [clock.page, "pageshow"],
  [clock.page, "focus"], [clock.page, "online"], [clock.page, "hello"],
] as const) {
  wall = base
  ticks.length = 0
  stop = watch([...simultaneous, timed(need("ask:later", { project: "p1" }), late)])
  timer(early)
  wall = deadline + 1 // suspended through both deadlines
  function wake() {
    if (event === "hello") {
      for (const reconnect of connections) reconnect()
    } else target.dispatchEvent(new Event(event))
  }
  wake()
  wake()
  assert.deepEqual(ticks, [wall])
  const queued = timer(late)
  stop()
  assert.equal(connections.size, 0)
  assert.equal(pending.size, 0)
  wall = late
  wake()
  queued()
  assert.deepEqual(ticks, [deadline + 1])
}

wall = base
ticks.length = 0
const limit = 2_147_483_647
const distant = base + limit + 123
stop = watch([timed(alpha, distant)])
wall += limit
timer(wall)()
wall = distant
timer(distant)()
assert.deepEqual(ticks, [base + limit, distant])
assert.equal(pending.size, 0)
stop()

assert.equal(typeof useSnoozeNow, "function")
console.log("Inbox snooze state: identity, filters, order, exact expiry, local DST, wake events and timer cleanup passed")
