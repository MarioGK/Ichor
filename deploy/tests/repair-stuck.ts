import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Quest, QuestHelp, Question } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-repair-stuck-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, remove, save } = await import("../../src/store.ts")
  const { applyWakeAnswer, buildWakeFiles, fallbackAsk, formatWakeNote, isWakeActive, stuckTick, wakeNoteId } = await import("../../src/stuck.ts")
  const { reviewStuckRepair } = await import("../../src/stuck/repair.ts")
  const { diagnoseRepair } = await import("../../src/repair-policy.ts")
  const { reserveRepair, finishRepair, repairHistory, repairExhausted, claimEscalation } = await import("../../src/repair-ledger.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  const p = save("project", {
    id: "p", name: "Recovery", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: BALANCED,
  })
  const question = "ECONNRESET. Should I retry the failed step?"
  const help: QuestHelp = { state: "asked", n: 1, question, reasons: [], total: 0 }
  const make = (n: number, extra: Partial<Quest> = {}) => save("quest", {
    id: "q" + n, project: p.id, n, at: Date.now(), title: "Fetch files", goal: "Fetch files",
    state: "stuck", why: "fetch failed: ECONNRESET", round: 1, help,
    events: [{ what: "stuck", at: 1, cause: "error", why: "fetch failed: ECONNRESET" }], ...extra,
  })
  const current = (q: Quest) => get("quest", q.id)!
  const reload = (q: Quest) => save("quest", JSON.parse(JSON.stringify(current(q))))
  const notes = (q: Quest) => all("message").filter(m => m.wake?.quest === q.id)
  const asks = (q: Quest) => all("message").filter(m => m.quest === q.id && m.asks)

  const mixed = make(51, { help: { ...help, state: "looking", question: undefined } })
  const mixedNote = save("message", { id: wakeNoteId(mixed.id, 1), project: p.id, from: "you", at: 1, text: "Investigate",
    note: "open", wake: { quest: mixed.id, n: 1 } })
  assert.ok(applyWakeAnswer(p, mixedNote, { fix: { do: "ask", text: question }, reply: "Authorize the purchase?" }).ok)
  assert.equal(current(mixed).help?.state, "asked", "the second line asks for a purchase")
  const savedDecision = make(52)
  save("message", { id: "fix-q52-1", project: p.id, quest: savedDecision.id, from: "god", asks: true,
    text: "Authorize the purchase?\n" + question, at: 1 })
  for (const held of [mixed, savedDecision]) {
    stuckTick(reload(held))
    assert.equal(current(held).help?.state, "asked", "the saved chat still needs an owner")
    assert.equal(asks(held).length, 1)
  }

  const prior: Question = {
    id: "previous", n: 1, who: "leader", thread: "previous", server: "a", at: 1,
    kind: "asked", about: "other", parts: [{ text: "Which files?", choices: [] }],
    state: "answered", by: "owner", answer: "Local copies", sent: true,
    correction: { text: "Keep the original files", revision: 1, note: "Updated", sent: true },
  }
  const saved = make(1, {
    questions: [prior, { ...prior, id: "other", n: 2, task: 2, who: "task", answer: "No", correction: undefined }],
    help: { ...help, tried: [{ n: 1, at: 1, do: "wait", text: "prior evidence" }] },
  })
  save("message", { id: "fix-q1-1", project: p.id, quest: saved.id, from: "god", asks: true, text: question, at: 1 })
  const savedDiagnosis = diagnoseRepair(saved)!
  assert.ok(savedDiagnosis)
  stuckTick(saved)
  assert.equal(asks(saved).length, 0)
  assert.equal(get("message", "fix-q1-1")?.text, question)
  const note = get("message", wakeNoteId(saved.id, 2))!
  assert.ok(note && isWakeActive(note))
  const files = await buildWakeFiles(p, current(saved), note.id, { skipRemote: true })
  const start = files.find(f => f.rel === "00-start.md")!.content
  assert.ok(start.includes(question) && start.includes("prior evidence"))
  assert.match(start, /Keep the original files/)
  assert.doesNotMatch(start, /Local copies|Earlier question 2/)
  assert.match(formatWakeNote(note), /independent verification/)
  stuckTick(reload(saved))
  assert.equal(notes(saved).length, 1)
  assert.equal(current(saved).help?.total, 0)
  assert.deepEqual(repairHistory(current(saved), savedDiagnosis), [])
  assert.deepEqual(current(saved).words, undefined)

  const stopped = make(9, { questions: [{ ...prior, answer: "Stop", correction: undefined }] })
  stuckTick(reload(stopped))
  assert.equal(current(stopped).help?.state, "asked")
  assert.equal(notes(stopped).length, 0)

  const result = applyWakeAnswer(p, note, {
    fix: { do: "repair", text: savedDiagnosis.action }, reply: savedDiagnosis.evidence,
  })
  assert.ok(result.ok)
  assert.equal(current(saved).state, "working")
  assert.ok(all("task").some(t => t.quest === saved.id && t.role === "repair" && t.brief.includes(savedDiagnosis.action)))
  assert.deepEqual(current(saved).questions, JSON.parse(JSON.stringify(saved.questions)))
  assert.equal(current(saved).words, undefined)
  assert.equal(isWakeActive(note), false)
  console.log("Saved help uses scoped replies and starts the diagnosed repair. A prior stop remains in force.")

  const incoming = make(2, { help: { ...help, state: "looking", question: undefined } })
  assert.equal(reviewStuckRepair(incoming, "Retry and go live?"), false)
  assert.equal(reviewStuckRepair(incoming, "Should I delete the saved files?"), false)
  fallbackAsk(incoming.id, 1)
  assert.equal(current(incoming).help?.state, "looking")
  assert.equal(notes(incoming).filter(isWakeActive).length, 1)
  assert.equal(asks(incoming).length, 0)
  fallbackAsk(incoming.id, 2)
  stuckTick(reload(incoming))
  assert.equal(current(incoming).help?.state, "asked")
  assert.equal(asks(incoming).length, 1)
  assert.equal(notes(incoming).length, 1)

  const blocked = make(3, { help: { ...help, state: "looking", question: undefined,
    blocked: { n: 1, since: 1, ticks: 30, why: "No server has room for the God." } } })
  fallbackAsk(blocked.id, 1)
  stuckTick(reload(blocked))
  assert.equal(asks(blocked).length, 1)
  assert.equal(notes(blocked).length, 0)
  const missed = make(10, { help: { ...help, state: "looking", question: undefined } })
  save("message", { id: wakeNoteId(missed.id, 1), project: p.id, from: "you", at: 1, text: "Investigate",
    note: "open", missed: 3, wake: { quest: missed.id, n: 1 } })
  stuckTick(missed)
  stuckTick(reload(missed))
  assert.equal(asks(missed).length, 1)
  assert.equal(notes(missed).filter(isWakeActive).length, 0)
  const stale = make(4)
  const protectedQuest = save("quest", { ...stale, help: { ...help, question: "Should I delete the saved files?" } })
  assert.equal(reviewStuckRepair(stale, question), false)
  stuckTick(protectedQuest)
  assert.deepEqual(current(stale), protectedQuest)
  console.log("Saved and incoming help use diagnostic wakes. Blocked and repeated investigations fall back once.")

  const dep = make(5, { state: "working", help: undefined })
  const wait = make(6, { help: { ...help, state: "waiting", question: undefined, afterId: dep.id, after: dep.n } })
  stuckTick(wait)
  assert.deepEqual(current(wait), wait)
  save("quest", { ...dep, state: "delivered" })
  stuckTick(reload(wait))
  assert.equal(current(wait).state, "planning")

  const originalTransport = make(7)
  const d = diagnoseRepair(originalTransport)!
  const transport = save("quest", { ...originalTransport, help: undefined })
  assert.ok(d)
  const before = Date.now()
  stuckTick(transport)
  const scheduled = reload(transport)
  assert.equal(scheduled.help?.state, "waiting")
  assert.ok(scheduled.help!.until! >= before + 15_000 && scheduled.help!.until! <= Date.now() + 15_000)
  assert.equal(scheduled.help!.total, 1)
  assert.equal(repairHistory(scheduled, d).length, 1)
  assert.match(repairHistory(scheduled, d)[0]!, /\(sent\)$/)
  const answer: Question = {
    id: "pending", n: 1, who: "leader", server: "a", thread: "b", at: 1, kind: "asked",
    state: "answered", sent: false, answer: "Stop", about: "other", parts: [{ text: question, choices: [] }],
  }
  const held = save("quest", { ...scheduled, questions: [answer], help: { ...scheduled.help!, until: 1 } })
  stuckTick(held)
  assert.deepEqual(current(held), held)
  const changed = save("quest", { ...held, questions: [], why: "EAI_AGAIN",
    events: [{ what: "stuck", at: 2, cause: "error", why: "EAI_AGAIN" }] })
  stuckTick(changed)
  assert.equal(current(held).state, "stuck")
  const behind = save("quest", { ...held, questions: [], after: [999] })
  stuckTick(behind)
  assert.equal(current(held).state, "stuck")
  stuckTick(save("quest", { ...held, questions: [] }))
  assert.equal(current(held).state, "planning")
  assert.equal(repairHistory(current(held), d).length, 1)
  console.log("Dependencies and pending answers hold work. The 15-second retry counts once across reload and resume.")

  const exhausted = make(8)
  const failure = diagnoseRepair(exhausted)!
  assert.ok(failure)
  for (let i = 0; i < 3; i++) {
    const token = "try-" + i
    assert.ok(reserveRepair(exhausted, failure, token))
    finishRepair(exhausted, failure, token, "sent")
  }
  assert.ok(repairExhausted(exhausted, failure))
  stuckTick(reload(exhausted))
  const id = claimEscalation(current(exhausted), failure)
  assert.equal(asks(exhausted).length, 1)
  assert.equal(asks(exhausted)[0]!.id, id)
  assert.equal(current(exhausted).help?.state, "asked")
  const original = get("message", id)!
  assert.ok(original.text.includes("ECONNRESET") && original.text.includes(current(exhausted).help!.question!))
  remove("message", id)
  stuckTick(reload(exhausted))
  stuckTick(reload(exhausted))
  assert.deepEqual(asks(exhausted), [original])
  console.log("Three attempts leave one answerable request. A missing chat copy is restored with the same ID.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
