import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { InboxSnooze } from "../../src/inbox-snooze.ts"
import type { Need } from "../../src/needs.ts"
import type { Answer } from "../../src/web/live.ts"

assert.ok(existsSync(new URL("../../src/web/game/inbox-snooze-save.ts", import.meta.url)),
  "Inbox needs a save controller to confirm reminders and retry failed saves")
const { inboxSnoozeSave, useInboxSnoozeSave } = await import("../../src/web/game/inbox-snooze-save.ts")

const NOW = 1_700_000_000_000
const UNTIL = NOW + 3_600_000
const OFFLINE = "No connection. Reconnect and try again."

const need = (extra: Partial<Need> = {}): Need => ({
  key: "launch:question:q1",
  kind: "question",
  at: NOW - 10_000,
  project: "bay",
  quest: "launch",
  question: "q1",
  title: "Which layout?",
  body: "Which layout?",
  url: "/#inbox/q1",
  answers: [],
  ...extra,
})
const record = (target: Need, until = UNTIL): InboxSnooze => ({
  project: target.project!,
  key: target.key,
  at: target.at,
  trigger: { kind: "time", until },
})

type Call = { name: string; body: object; resolve: (answer: Answer) => void; reject: () => void }

function setup(
  initialPerson: string | undefined,
  initialRecords: readonly InboxSnooze[] | undefined = [],
  initialConnected = true,
) {
  const calls: Call[] = []
  const timers = new Set<() => void>()
  let redraws = 0
  let now = NOW
  const send = (name: string, body: object = {}) => new Promise<Answer>((resolve, reject) => {
    calls.push({ name, body, resolve, reject: () => reject(new Error("send failed")) })
  })
  const wait = (expire: () => void) => {
    timers.add(expire)
    return () => { timers.delete(expire) }
  }
  const controller = inboxSnoozeSave(
    initialPerson, initialRecords, initialConnected, () => { redraws += 1 }, send, wait, () => now,
  )
  return {
    calls,
    timers,
    controller,
    snapshot: () => controller.snapshot(),
    redraws: () => redraws,
    setNow: (value: number) => { now = value },
    expire: () => { for (const expire of [...timers]) expire() },
  }
}
const flush = async () => { await Promise.resolve(); await Promise.resolve() }

assert.equal(typeof useInboxSnoozeSave, "function")

// Validation, offline recovery, exact payload, duplicate suppression and ack-then-live success.
{
  const t = setup(undefined)
  const q = need()
  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 0)
  assert.equal(t.snapshot().pending, false)
  assert.match(t.snapshot().error!, /account/i)

  t.controller.sync("alex", [], true)
  assert.equal(t.snapshot().error, undefined)

  for (const until of [0, -1, NOW, NOW - 1, NOW + 0.5, Number.NaN, Number.POSITIVE_INFINITY, 8_640_000_000_000_001]) {
    t.controller.save(q, until)
    assert.equal(t.calls.length, 0)
    assert.equal(t.snapshot().error, "Choose a future time.")
  }
  t.controller.save({ ...q, project: undefined }, UNTIL)
  assert.equal(t.calls.length, 0)
  assert.equal(t.snapshot().error, "This question is unavailable.")

  t.setNow(UNTIL)
  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 0)
  assert.equal(t.snapshot().error, "Choose a future time.")
  t.setNow(NOW)

  t.controller.sync("alex", [], false)
  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 0)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, OFFLINE)

  t.controller.sync("alex", [], true)
  t.controller.save(q, UNTIL)
  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 1)
  assert.equal(t.calls[0]!.name, "inbox.snooze")
  assert.deepEqual(t.calls[0]!.body, {
    project: "bay", key: q.key, at: q.at, trigger: { kind: "time", until: UNTIL },
  })
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 1)

  t.calls[0]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.timers.size, 1)
  t.controller.sync("alex", [record(q)], true)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)

  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 1)
}

// Live projection before acknowledgement still waits for the confirmation.
{
  const t = setup("alex")
  const q = need()
  t.controller.save(q, UNTIL)
  t.controller.sync("alex", [record(q)], true)
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.timers.size, 1)
  t.calls[0]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)
}

// Early return sends a null trigger and requires the record to disappear.
{
  const t = setup("alex", [record(need())])
  const q = need()
  t.controller.save(q, null)
  assert.equal(t.calls.length, 1)
  assert.deepEqual(t.calls[0]!.body, {
    project: "bay", key: q.key, at: q.at, trigger: null,
  })
  t.calls[0]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, true)
  t.controller.sync("alex", [], true)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)
  t.controller.save(q, null)
  assert.equal(t.calls.length, 1)
}

// Rejections and thrown sends expose retry feedback and can be retried once.
{
  const t = setup("alex")
  const q = need()
  t.controller.save(q, UNTIL)
  t.calls[0]!.resolve({ ok: false, why: "This question is unavailable." })
  await flush()
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, "This question is unavailable.")
  assert.equal(t.timers.size, 0)

  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 2)
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.snapshot().error, undefined)
  t.calls[1]!.reject()
  await flush()
  assert.equal(t.snapshot().pending, false)
  assert.match(t.snapshot().error!, /Try again/)

  t.controller.save(q, UNTIL)
  t.calls[2]!.resolve({ ok: false, why: "No connection.", offline: true })
  await flush()
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, OFFLINE)

  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 4)
  t.calls[3]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, true)
  t.controller.sync("alex", [record(q)], true)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)
  assert.ok(t.calls.every(call => call.name === "inbox.snooze"))
}

// Disconnect cancels the wait, exposes retry feedback and ignores late responses.
{
  const t = setup("alex")
  const q = need()
  t.controller.save(q, UNTIL)
  assert.equal(t.timers.size, 1)
  t.controller.sync("alex", [], false)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, OFFLINE)
  assert.equal(t.timers.size, 0)
  t.calls[0]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, OFFLINE)

  t.controller.sync("alex", [], true)
  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 2)
  t.calls[1]!.resolve({ ok: true })
  await flush()
  t.controller.sync("alex", [record(q)], true)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)

  const late = setup("alex")
  late.controller.save(q, UNTIL)
  late.controller.sync("alex", [], false)
  late.calls[0]!.reject()
  await flush()
  assert.equal(late.snapshot().pending, false)
  assert.equal(late.snapshot().error, OFFLINE)
}

// Acknowledgement and projection timeouts are bounded; late replies cannot overwrite a retry.
{
  const t = setup("alex")
  const q = need()
  t.controller.save(q, UNTIL)
  assert.equal(t.timers.size, 1)
  t.expire()
  assert.equal(t.snapshot().pending, false)
  assert.match(t.snapshot().error!, /Try again/)
  assert.equal(t.timers.size, 0)
  t.calls[0]!.resolve({ ok: true })
  await flush()
  assert.match(t.snapshot().error!, /Try again/)
  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 2)
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.snapshot().error, undefined)
  t.calls[1]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.timers.size, 1)
  t.expire()
  assert.equal(t.snapshot().pending, false)
  assert.match(t.snapshot().error!, /Try again/)
  assert.equal(t.timers.size, 0)
  t.controller.sync("alex", [record(q)], true)
  assert.equal(t.snapshot().error, undefined)

  const retry = setup("alex")
  retry.controller.save(q, UNTIL)
  retry.calls[0]!.resolve({ ok: true })
  await flush()
  retry.expire()
  assert.match(retry.snapshot().error!, /Try again/)
  retry.controller.save(q, UNTIL)
  assert.equal(retry.calls.length, 2)
  retry.calls[1]!.resolve({ ok: true })
  await flush()
  retry.controller.sync("alex", [record(q)], true)
  assert.equal(retry.snapshot().pending, false)
  assert.equal(retry.snapshot().error, undefined)
}

// Spent late acknowledgements cannot touch a replacement person's session.
{
  const t = setup("alex")
  const q = need()
  t.controller.save(q, UNTIL)
  assert.equal(t.snapshot().pending, true)
  const before = t.redraws()
  t.controller.sync("blair", [], true)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)
  assert.ok(t.redraws() > before)

  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 2)
  t.calls[0]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.timers.size, 1)
  t.calls[1]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.timers.size, 1)
  t.controller.sync("blair", [record(q)], true)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)
}

// A late failure from the previous person cannot fail the replacement's save.
{
  const t = setup("alex")
  const q = need()
  t.controller.save(q, UNTIL)
  t.controller.sync("blair", [], true)
  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 2)
  t.calls[0]!.reject()
  await flush()
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 1)
  t.calls[1]!.resolve({ ok: true })
  await flush()
  t.controller.sync("blair", [record(q)], true)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
}

// Unmount cancels callbacks and ignores late promises and later attempts.
{
  const t = setup("alex")
  const q = need()
  t.controller.save(q, UNTIL)
  const before = t.redraws()
  t.controller.dispose()
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)
  t.calls[0]!.resolve({ ok: true })
  await flush()
  assert.equal(t.redraws(), before)
  assert.equal(t.snapshot().pending, false)
  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 1)
  t.controller.sync("alex", [record(q)], true)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.redraws(), before)
}

// Exact identity, unrelated live updates, no duplicate sends, and immutable inputs.
{
  const t = setup("alex")
  const q = need()
  const revision = need({ at: q.at + 1 })
  const untouchedNeed = JSON.stringify(q)
  const kept = [record(revision, UNTIL + 2)]
  const untouchedRecords = JSON.stringify(kept)
  t.controller.sync("alex", kept, true)
  t.controller.save(q, UNTIL)
  assert.equal(t.calls.length, 1)
  assert.deepEqual(Object.keys(t.calls[0]!.body).sort(), ["at", "key", "project", "trigger"])
  assert.deepEqual(t.calls[0]!.body, {
    project: "bay", key: q.key, at: q.at, trigger: { kind: "time", until: UNTIL },
  })
  t.controller.save(q, UNTIL + 5_000)
  t.controller.save({ ...q, project: "other" }, UNTIL)
  assert.equal(t.calls.length, 1)
  assert.equal(t.snapshot().pending, true)
  t.calls[0]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, true)
  const unrelated = [
    ...kept,
    { ...record(q), project: "other" },
    record(q, UNTIL + 1),
    record(revision, UNTIL),
  ]
  t.controller.sync("alex", unrelated, true)
  assert.equal(t.snapshot().pending, true)
  assert.equal(t.snapshot().error, undefined)
  t.controller.sync("alex", unrelated, true)
  assert.equal(t.snapshot().pending, true)
  t.controller.sync("alex", [...unrelated, record(q, UNTIL)], true)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)
  assert.equal(JSON.stringify(q), untouchedNeed)
  assert.equal(JSON.stringify(kept), untouchedRecords)
}

// Early return clears only the exact reminder; stale revisions do not block or confirm it.
{
  const stale = setup("alex", [record(need({ at: NOW - 5_000 }))])
  const q = need()
  stale.controller.save(q, null)
  assert.equal(stale.calls.length, 0)
  assert.equal(stale.snapshot().pending, false)
  assert.equal(stale.snapshot().error, undefined)

  const t = setup("alex", [record(q)])
  const revision = need({ at: q.at + 1 })
  t.controller.save(q, null)
  assert.equal(t.calls.length, 1)
  assert.deepEqual(Object.keys(t.calls[0]!.body).sort(), ["at", "key", "project", "trigger"])
  assert.deepEqual(t.calls[0]!.body, { project: "bay", key: q.key, at: q.at, trigger: null })
  t.calls[0]!.resolve({ ok: true })
  await flush()
  assert.equal(t.snapshot().pending, true)
  t.controller.sync("alex", [record(q), record(revision, UNTIL)], true)
  assert.equal(t.snapshot().pending, true)
  t.controller.sync("alex", [record(revision, UNTIL)], true)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.timers.size, 0)

  const offline = setup("alex", [record(q)], false)
  offline.controller.save(q, null)
  assert.equal(offline.calls.length, 0)
  assert.equal(offline.snapshot().pending, false)
  assert.equal(offline.snapshot().error, OFFLINE)
  offline.controller.sync("alex", [], false)
  assert.equal(offline.snapshot().error, undefined)
}

// Failure feedback clears only when the authoritative record matches the failed desired change.
{
  const t = setup("alex")
  const q = need()
  const other = need({ key: "launch:question:q2" })
  t.controller.save(q, UNTIL)
  t.calls[0]!.resolve({ ok: false, why: "Ichor does not answer.", offline: true })
  await flush()
  assert.equal(t.snapshot().pending, false)
  assert.match(t.snapshot().error!, /Try again/)
  t.controller.sync("alex", [record(other)], true)
  assert.match(t.snapshot().error!, /Try again/)
  t.controller.sync("alex", [record(other), record(q, UNTIL + 1)], true)
  assert.match(t.snapshot().error!, /Try again/)
  t.controller.sync("alex", [record(other), record(q, UNTIL)], true)
  assert.equal(t.snapshot().error, undefined)
  assert.equal(t.snapshot().pending, false)
  assert.equal(t.timers.size, 0)
}

// Overlapping devices on one account confirm only their own exact reminder time.
{
  const a = setup("alex")
  const b = setup("alex")
  const q = need()
  const later = UNTIL + 3_600_000
  a.controller.save(q, UNTIL)
  b.controller.save(q, later)
  assert.equal(a.calls.length, 1)
  assert.equal(b.calls.length, 1)
  assert.deepEqual(a.calls[0]!.body, {
    project: "bay", key: q.key, at: q.at, trigger: { kind: "time", until: UNTIL },
  })
  assert.deepEqual(b.calls[0]!.body, {
    project: "bay", key: q.key, at: q.at, trigger: { kind: "time", until: later },
  })
  b.calls[0]!.resolve({ ok: true })
  await flush()
  b.controller.sync("alex", [record(q, later)], true)
  assert.equal(b.snapshot().pending, false)
  assert.equal(b.snapshot().error, undefined)
  assert.equal(b.timers.size, 0)

  a.controller.sync("alex", [record(q, later)], true)
  assert.equal(a.snapshot().pending, true)
  a.calls[0]!.resolve({ ok: true })
  await flush()
  assert.equal(a.snapshot().pending, true)
  assert.equal(a.timers.size, 1)
  a.controller.sync("alex", [record(q, later)], true)
  assert.equal(a.snapshot().pending, true)
  a.controller.sync("alex", [record(q, UNTIL)], true)
  assert.equal(a.snapshot().pending, false)
  assert.equal(a.snapshot().error, undefined)
  assert.equal(a.timers.size, 0)
  assert.equal(b.snapshot().pending, false)
  assert.equal(b.snapshot().error, undefined)
  assert.equal(b.timers.size, 0)
}

console.log("Inbox snooze save: validation, exact payloads, confirmation order, offline/failure retry, timeouts, disconnect and replacement sessions passed")
