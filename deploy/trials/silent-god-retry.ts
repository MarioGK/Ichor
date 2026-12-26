/** Offline Q201 trial for owner-only missed note retry in place across generations. */
import { orders as noteRetryOrders } from "../../src/orders/note-retry.ts"
import { defaultModels, finishFakeThread, god, readFakeThread, scenario, store } from "../trial-kit.ts"
import { need } from "../trial-root.ts"

const retry = noteRetryOrders["note.retry"]

function expectThrows(fn: () => unknown, label: string) {
  let threw = false
  try { fn() } catch { threw = true }
  need(threw, `Expected refusal: ${label}`)
}

await scenario("silent god: missed retry preserves content, rejects invalid calls, and retries once per generation", async c => {
  const owner = store.save("user", { id: "owner-r", name: "Owner", email: "or@example.invalid", role: "owner", at: Date.now() })
  const guest = store.save("user", { id: "guest-r", name: "Guest", email: "gr@example.invalid", role: "guest", at: Date.now() })
  const p = c.project({ name: "Foundry", models: { ...defaultModels } })
  const other = c.project({ name: "Other", models: { ...defaultModels } })
  const ownerMe = { id: owner.id, email: owner.email, name: owner.name, owner: true }
  const guestMe = { id: guest.id, email: guest.email, name: guest.name, owner: false }

  const m = store.save("message", {
    id: "note-retry-1",
    project: p.id,
    from: "you",
    by: owner.id,
    text: "Keep my exact words",
    media: ["med-1"],
    re: { message: "orig-1", project: p.id, from: "god", text: "Earlier reply" },
    cites: [{ text: "Exact cited line", message: "orig-1", project: p.id, from: "god" }],
    done: { quests: [{ n: 1, title: "Already done", notes: ["note-retry-1"] }] },
    ownerOnly: true,
    note: "open",
    missed: 3,
    state: "failed",
    at: Date.now() - 5_000,
  })
  const closed = store.save("message", {
    id: "note-closed", project: p.id, from: "you", by: owner.id, text: "Done", note: "done", state: "failed", at: Date.now(),
  })
  const habit = store.save("message", {
    id: "note-habit", project: p.id, from: "you", by: owner.id, habit: "h1", text: "Routine", note: "open", state: "failed", at: Date.now(),
  })
  const wake = store.save("message", {
    id: "note-wake", project: p.id, from: "you", wake: { quest: "q1", n: 1 }, text: "Wake", note: "open", state: "failed", at: Date.now(),
  })

  // Unauthorized / invalid / mismatched retries must fail with zero side effects.
  expectThrows(() => retry({ project: p.id, id: m.id, retrySeq: 0 }, guestMe), "guest")
  expectThrows(() => retry({ project: other.id, id: m.id, retrySeq: 0 }, ownerMe), "other God")
  expectThrows(() => retry({ project: p.id, id: m.id, retrySeq: 1 }, ownerMe), "stale generation")
  expectThrows(() => retry({ project: p.id, id: m.id, retrySeq: -1 }, ownerMe), "negative generation")
  expectThrows(() => retry({ project: p.id, id: m.id, retrySeq: 0.5 }, ownerMe), "non-integer generation")
  expectThrows(() => retry({ project: p.id, id: closed.id, retrySeq: 0 }, ownerMe), "closed note")
  expectThrows(() => retry({ project: p.id, id: habit.id, retrySeq: 0 }, ownerMe), "habit note")
  expectThrows(() => retry({ project: p.id, id: wake.id, retrySeq: 0 }, ownerMe), "wake note")
  need(store.get("message", m.id)?.state === "failed", "Refused calls changed the failed note")

  // Valid retry clears failure/missed, increments retrySeq, and preserves every field.
  retry({ project: p.id, id: m.id, retrySeq: 0 }, ownerMe)
  const retried = store.get("message", m.id)!
  need(retried.note === "open" && retried.state === undefined && retried.missed === undefined, "Retry did not requeue note")
  need(retried.retrySeq === 1, `Expected retrySeq=1, got ${retried.retrySeq}`)
  need(retried.text === m.text && retried.at === m.at && retried.by === m.by && retried.ownerOnly === true, "Retry altered attribution or text")
  need(JSON.stringify(retried.media) === JSON.stringify(m.media), "Retry lost media")
  need(JSON.stringify(retried.re) === JSON.stringify(m.re), "Retry lost reply ref")
  need(JSON.stringify(retried.cites) === JSON.stringify(m.cites), "Retry lost citations")
  need(JSON.stringify(retried.done) === JSON.stringify(m.done), "Retry lost action guards")

  // Duplicate retry at old or new generation is refused while open/unfailed.
  expectThrows(() => retry({ project: p.id, id: m.id, retrySeq: 0 }, ownerMe), "duplicate old gen")
  expectThrows(() => retry({ project: p.id, id: m.id, retrySeq: 1 }, ownerMe), "not failed yet")

  // A second failure generation uses missed-${id}-1 and can be retried again.
  c.rawAnswers(true)
  c.agent(() => "not-json-at-all")
  store.save("message", { ...retried, missed: 2 })
  await god.godStep(store.get("project", p.id)!)
  const run = store.get("project", p.id)!.god
  need(run && readFakeThread(run.thread), "God did not pick up retried note")
  await god.godStep(store.get("project", p.id)!)
  need(store.get("message", m.id)?.state === "failed", "Second failure did not mark note failed")
  const genNotice = store.get("message", `missed-${m.id}-1`)
  need(!!genNotice && genNotice.ownerOnly === true && /Try again/.test(genNotice.text), `Missing gen-1 private missed notice: ${JSON.stringify(genNotice)}`)
  need(!genNotice.text.includes("Keep my exact words"), "Private note text leaked into missed notice")
})
