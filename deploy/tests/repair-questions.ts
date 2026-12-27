import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { KeptQuestion } from "../../src/ask.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-repair-questions-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.TS_KEY = ""
try {
  const { get, save, all, listen } = await import("../../src/store.ts")
  const ask = await import("../../src/ask.ts")
  const { ownerAnswer } = await import("../owner-fixture.ts")
  const { validOwnerAnswer } = await import("../../src/owner-action.ts")
  const { reviewRepairQuestions } = await import("../../src/engine/repair-questions.ts")
  const { diagnoseRepair } = await import("../../src/repair-policy.ts")
  const { reserveRepair, repairHistory, finishRepair, claimEscalation, pendingRepair } = await import("../../src/repair-ledger.ts")
  ask.setAnswerHandler(undefined)
  const p = save("project", {
    id: "project", name: "Repairs", url: "https://example.invalid/test.git", branch: "main",
    rule: "any", servers: [], push: "ask", models: { leader: "m", party: "m", judge: "m", helper: "m", god: "m" },
  })
  function quest(n: number) {
    return save("quest", {
      id: `repair-${n}`, n, project: p.id, title: "Fix the build", goal: "Fix the failing tests",
      at: 1, state: "planning", round: 1, why: "read ECONNRESET",
      leader: { thread: `thread-${n}`, server: "alpha", link: "t3://test", started: 1, model: "m" },
    })
  }
  const text = "Should I fix this and retry?"
  const parsed = ask.parseAsk({ ask: [{ question: text, choices: ["Yes", "No"] }], about: "other" })!
  const old = quest(1)
  const question: KeptQuestion = {
    ...parsed, id: "old-q1", n: 1, who: "leader", kind: "asked", at: 2, state: "open",
    thread: old.leader!.thread, server: "alpha", atRunCount: 2, atTextHash: "original", answerRevision: 2,
  }
  const snapshot = save("quest", { ...old, questions: [question] })
  const diagnosis = diagnoseRepair(snapshot, question)
  assert.ok(diagnosis)
  assert.ok(reserveRepair(snapshot, diagnosis, "agent:old-q1:2"))
  const before = [...repairHistory(snapshot, diagnosis)]
  const reviewed = reviewRepairQuestions(snapshot)
  assert.deepEqual(reviewed.questions, [{ ...question, state: "closed", why: "System repair pending" }])
  assert.deepEqual(repairHistory(reviewRepairQuestions(snapshot), diagnosis), before)
  ask.ensureOpenMessages(reviewed)
  assert.equal(ask.answerQuestion(old.id, question.id, "Stop", "owner").ok, false)
  assert.equal(ownerAnswer(old.id, question.id, " ").ok, false)
  assert.ok(ownerAnswer(old.id, question.id, "Stop and show the error").ok)
  const answered = reviewRepairQuestions(snapshot).questions![0]!
  assert.equal(answered.state, "answered")
  assert.equal(answered.answerRevision, 3)
  assert.ok(validOwnerAnswer(old.id, question.id))

  assert.equal(pendingRepair(get("quest", old.id)!, diagnosis, "agent:old-q1:2"), false)

  // A completed or cancelled request never inherits the pending exception,
  // even with an authenticated session and the former question's exact ID.
  const closed = quest(11)
  for (const patch of [
    { why: "System repair dispatched" }, { why: "The agent changed" },
    { sent: true }, { ended: 3 }, { kind: "approval" as const }, { secret: true },
  ]) {
    const card: KeptQuestion = { ...question, id: "repair-11-q1", thread: closed.leader!.thread,
      state: "closed", why: "System repair pending", ...patch }
    save("quest", { ...closed, questions: [card] })
    assert.equal(ownerAnswer(closed.id, card.id, "Try again").ok, false)
    assert.equal(validOwnerAnswer(closed.id, card.id), false)
  }

  // A store listener can finish a real authenticated action inside save().
  const racing = quest(10)
  const raceCard = { ...question, id: "repair-10-q1", thread: racing.leader!.thread }
  const original = save("quest", { ...racing, questions: [raceCard] })
  const raceDiagnosis = diagnoseRepair(original, raceCard)!
  const unsubscribe = listen(change => {
    if ("doc" in change && change.kind === "quest" && change.doc.id === racing.id
      && change.doc.questions?.[0]?.why === "System repair pending") {
      ownerAnswer(racing.id, raceCard.id, "Wait for my investigation")
    }
  })
  const winner = reviewRepairQuestions(original)
  unsubscribe()
  assert.equal(winner, get("quest", racing.id))
  assert.equal(winner.questions![0]!.answer, "Wait for my investigation")
  assert.ok(validOwnerAnswer(racing.id, raceCard.id))
  assert.equal(pendingRepair(winner, raceDiagnosis, "agent:repair-10-q1:2"), false)

  const tool = ask.parsePendingRequests([{ about: "other", questions: [{ title: text, options: ["Yes", "No"] }] }])!
  let published = false
  const stop = listen(change => {
    if ("doc" in change && change.kind === "quest" && change.doc.questions?.some(x => x.state === "open")) published = true
  })
  for (const [i, request] of [parsed, tool].entries()) {
    const q = quest(i + 2)
    const input = { ...request, who: "leader" as const, run: q.leader!, kind: "asked" as const,
      atRunCount: 1, ...(i === 0 && { atTextHash: "json", repeatEligible: false }) }
    const rec = ask.recordQuestion(q, input)
    assert.equal(rec.question.why, "System repair pending")
    assert.equal(rec.question.state, "closed")
    assert.equal(rec.question.ownerAction, undefined)
    assert.equal(rec.question.answer, undefined)
    assert.equal(ask.recordQuestion(q, input).created, false)
    assert.equal(get("quest", q.id)!.questions!.length, 1)
    ask.ensureOpenMessages(rec.quest)
  }
  stop()
  assert.equal(published, false)
  assert.equal(all("message").length, 0)
  for (const [i, prompt] of ["Which report layout do you prefer?", "Should I delete the database and retry?"].entries()) {
    const q = quest(i + 4)
    const rec = ask.recordQuestion(q, { who: "leader", run: q.leader!, kind: "asked", atRunCount: 1,
      about: i ? "delete" : "other", parts: [{ text: prompt, choices: [] }] })
    assert.equal(reviewRepairQuestions(rec.quest).questions![0]!.state, "open")
    assert.ok(get("message", `ask-${rec.question.id}`))
  }
  const waiting = quest(6)
  const saved = { ...question, id: "waiting-q1", thread: waiting.leader!.thread }
  const blocked = save("quest", { ...waiting, after: [7], questions: [saved] })
  assert.equal(reviewRepairQuestions(blocked).questions![0]!.state, "open")
  save("quest", { ...quest(7), state: "delivered" })
  assert.equal(reviewRepairQuestions(blocked).questions![0]!.why, "System repair pending")

  const exhausted = quest(8)
  const last = { ...question, id: "last-q1", thread: exhausted.leader!.thread }
  const current = save("quest", { ...exhausted, questions: [last] })
  const failure = diagnoseRepair(current, last)!
  for (const token of ["first", "second", "third"]) {
    assert.ok(reserveRepair(current, failure, token))
    finishRepair(current, failure, token, "sent")
  }
  const id = claimEscalation(current, failure)
  assert.ok(id)
  for (let i = 0; i < 2; i++) {
    const result = reviewRepairQuestions(current)
    assert.equal(result.questions![0]!.id, id)
    assert.equal(result.questions![0]!.state, "open")
    assert.equal(repairHistory(result, failure).length, 3)
    ask.ensureOpenMessages(result)
  }
  const messages = all("message").filter(m => m.quest === current.id)
  assert.equal(messages.length, 1)
  assert.match(messages[0]!.text, /ECONNRESET[\s\S]*3 automatic attempts[\s\S]*Should I fix this/)

  const { REPORT_LAYOUT_QUESTION, REPORT_LAYOUT_CHOICES } = await import("../../src/answer-evidence.ts")
  const layout = quest(9)
  const parts = [{ text: REPORT_LAYOUT_QUESTION, choices: [...REPORT_LAYOUT_CHOICES] }]
  const first = ask.recordQuestion(layout, { who: "leader", run: layout.leader!, kind: "asked", about: "other", parts, atRunCount: 1 })
  assert.ok(ownerAnswer(layout.id, first.question.id, "Table").ok)
  ask.markQuestionSent(layout.id, first.question.id)
  const repeat = ask.recordQuestion(layout, { who: "leader", run: layout.leader!, kind: "asked", about: "other",
    parts, atRunCount: 2, atTextHash: "repeat", repeatEligible: true })
  assert.equal(repeat.question.repeat?.sourceId, first.question.id)
  assert.equal(repeat.question.answer, "Table")
  assert.equal(get("message", `ask-${repeat.question.id}`), undefined)
  // The delivery guard rechecks both policy and reservation on the saved slot.
  const pendingQuest = get("quest", "repair-2")!
  const pending = pendingQuest.questions![0] as KeptQuestion
  const rechecked = diagnoseRepair(pendingQuest, pending)
  assert.ok(rechecked, "delivery can revalidate the exact reserved question")
  assert.ok(pendingRepair(pendingQuest, rechecked, `agent:${pending.id}:${pending.atRunCount}`),
    "the pending save keeps the reservation valid until an owner reply or dispatch")
  assert.equal(diagnoseRepair(pendingQuest, { ...pending }), undefined)
  assert.equal(diagnoseRepair(pendingQuest), undefined)
  const changed = save("quest", { ...pendingQuest, advice: "Do not retry" })
  assert.equal(diagnoseRepair(changed, pending), undefined)
  assert.equal(pendingRepair(changed, rechecked, `agent:${pending.id}:${pending.atRunCount}`), false)
  console.log("Saved and incoming repair questions, interrupted reservation, owner race and protected decisions passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
