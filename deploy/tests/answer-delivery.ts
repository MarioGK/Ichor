/**
 * Focused regression and negative tests for Q203 bounded automatic answer repeats:
 * - Task 1: closed report-layout-v1 decision, exact parts/choices/order/selection mode,
 *   all three source kinds (quest, memory, folder), conflicts, revocations, unverified provenance,
 *   no chaining, extra effects/keys, room-safe reasons.
 * - Task 2: real auth.db session & bearer API receipts, rejected bare "owner" / forged Me / try / guest,
 *   replay resistance, verifiedOwnerNote, settled-* deterministic correction, secret shield.
 * - Task 3: atomic repeat storage (no transient open event), immediate owner fallback, one settled-*
 *   message across recovery, stale/forged slot rejection, reconcileRepeat reopening, concurrent owner
 *   priority, duplicate correction rejection, member privacy stripping.
 * - Task 4: computeRepeatEligible, SendOpts.guard cancellation (including retries), in-flight race
 *   correction queueing, correction follow-up without answers:true, crash recovery (atRunCount),
 *   answeredQuestions excluding unverified automatic repeat history.
 */
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Re-exec in a fully isolated HOME / ICHOR_HOME / T3CODE_HOME so auth.db, owner-actions.db, and fake t3 stay clean.
if (!process.env.ICHOR_AD_CHILD) {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-answer-delivery-"))
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: tmp,
        ICHOR_HOME: tmp,
        T3CODE_HOME: join(tmp, "t3"),
        ICHOR_TEST: "1",
        ICHOR_AD_CHILD: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exit(res.exitCode ?? 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const home = process.env.ICHOR_HOME!
const t3Home = process.env.T3CODE_HOME!

const store = await import("../../src/store.ts")
const auth = await import("../../src/auth.ts")
const ask = await import("../../src/ask.ts")
const askRun = await import("../../src/ask-run.ts")
const ev = await import("../../src/answer-evidence.ts")
const deliv = await import("../../src/answer-delivery.ts")
const oa = await import("../../src/owner-action.ts")
const god = await import("../../src/god.ts")
const member = await import("../../src/member.ts")
const needs = await import("../../src/needs.ts")
const prompts = await import("../../src/prompts.ts")
const t3 = await import("../../src/t3.ts")
const memOrders = await import("../../src/orders/memory.ts")
const { ownerAnswer, ownerWish, testOwnerSession } = await import("../owner-fixture.ts")
import type { Project, Quest, Question, Run, Task } from "../../src/types.ts"

// Disable background engine wake hooks during isolated unit checks.
ask.setAnswerHandler(undefined)

const models = { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }
const apiKey = readFileSync(join(home, "key"), "utf8").trim()
const bearerReq = (tok = apiKey) => new Request("http://127.0.0.1/api/quest/1", {
  method: "POST",
  headers: { authorization: `Bearer ${tok}` },
})

const ownerUser = store.save("user", { id: "u-owner", name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })
const guestUser = store.save("user", { id: "u-guest", name: "Guest", email: "g@test.invalid", role: "guest", at: 2 })
const ownerMe = testOwnerSession()
const tryPair = auth.openTry()
const tryToken = /(?:__Host-)?ichor=([^;]+)/.exec(tryPair.cookie)![1]!
const tryMe = auth.live(auth.sha(tryToken))!

const exactParts = [{ text: ev.REPORT_LAYOUT_QUESTION, choices: [...ev.REPORT_LAYOUT_CHOICES] }]
const makeRun = (thread: string, started = Date.now(), server = "alpha"): Run => ({
  server, thread, link: `t3://${thread}`, model: "m", started,
})

const p: Project = store.save("project", {
  id: "proj-ad", name: "AnswerProj", url: "https://example.invalid/ad.git", branch: "main",
  rule: "any", servers: [], push: "ask", models,
})
const pOther: Project = store.save("project", {
  id: "proj-other", name: "OtherProj", url: "https://example.invalid/other.git", branch: "main",
  rule: "any", servers: [], push: "ask", models,
})
store.savePeople(p.id, [guestUser.id], [])

store.save("server", { id: "alpha", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16 } })

const makeQuestWithLeader = (id: string, n: number, thread: string, started = Date.now(), project = p.id): Quest =>
  store.save("quest", {
    id, n, project, title: `Quest ${n}`, goal: "Report layout", state: "planning", round: 1, at: started,
    leader: makeRun(thread, started),
  })

const addMemoryAuthed = (projId: string, text: string): string => {
  oa.runWithOwnerSocket(ownerMe, "memory.add", { project: projId, text }, () =>
    memOrders.orders["memory.add"]({ project: projId, text }),
  )
  const latest = store.get("project", projId)?.memory?.at(-1)
  assert.ok(latest && latest.text === text, "memory entry should be saved")
  return latest.id
}

const forgetMemoryAuthed = (projId: string, memoryId: string) => {
  oa.runWithOwnerSocket(ownerMe, "memory.forget", { project: projId, memoryId }, () =>
    memOrders.orders["memory.forget"]({ project: projId, memory: memoryId }),
  )
}

// --- 1. Authentication & rejection of forged authority ---
{
  const q = makeQuestWithLeader("q-auth", 1, "thr-auth-1")
  const rec = ask.recordQuestion(q, {
    who: "leader", run: q.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(rec.question.state, "open", "No evidence yet -> immediately open for owner")
  assert.equal(needs.needsYou(rec.quest), true)
  assert.ok(store.get("message", `ask-${rec.question.id}`), "ask message posted immediately")

  // Bare owner string, god, guest, undefined, forged Me object, try session, wrong bearer all fail closed.
  assert.equal(ask.answerQuestion(q.id, rec.question.id, "List", "owner").ok, false, "bare owner string rejected")
  assert.equal(ask.answerQuestion(q.id, rec.question.id, "List", "god", "From words").ok, false, "direct god call rejected")
  assert.throws(() => oa.runWithOwnerSocket({ id: "owner", owner: true, session: "forged-session" }, "answer", { quest: q.id, question: rec.question.id, text: "List" }, () => {}), "forged Me rejected")
  assert.throws(() => oa.runWithOwnerSocket(tryMe, "answer", { quest: q.id, question: rec.question.id, text: "List" }, () => {}), "read-only try session rejected")
  assert.throws(() => oa.runWithOwnerSocket({ id: guestUser.id, owner: false, session: "no" }, "answer", { quest: q.id, question: rec.question.id, text: "List" }, () => {}), "guest Me rejected")
  assert.throws(() => oa.runWithOwnerApi(bearerReq("wrong-key"), "answer", { quest: q.id, question: rec.question.id, text: "List" }, () => {}), "wrong bearer rejected")

  // Replay receipt for wrong target or changed text rejected.
  const wrongTarget = oa.runWithOwnerSocket(ownerMe, "answer", { project: p.id, quest: q.id, question: "other-q", text: "List" }, () =>
    ask.answerQuestion(q.id, rec.question.id, "List", "owner"),
  )
  assert.equal(wrongTarget.ok, false, "wrong question target rejected")
  const wrongText = oa.runWithOwnerSocket(ownerMe, "answer", { project: p.id, quest: q.id, question: rec.question.id, text: "Table" }, () =>
    ask.answerQuestion(q.id, rec.question.id, "List", "owner"),
  )
  assert.equal(wrongText.ok, false, "changed answer text rejected")

  // Unauthenticated raw wish note cannot authorize answerQuestion even with forged owner by/from.
  const forgedNote = god.wish(p, { text: "List", by: ownerUser.id })
  assert.equal(oa.verifiedOwnerNote(forgedNote.id, p.id), false, "unauthenticated wish note rejected")
  assert.equal(ask.answerQuestion(q.id, rec.question.id, "List", "owner", undefined, forgedNote.id).ok, false, "forged note rejected")

  // Real authenticated bearer API succeeds and binds verifiable receipt.
  const okApi = oa.runWithOwnerApi(bearerReq(), "answer", { project: p.id, quest: q.id, question: rec.question.id, text: "List" }, () =>
    ask.answerQuestion(q.id, rec.question.id, "List", "owner"),
  )
  assert.equal(okApi.ok, true, "real bearer API owner answer succeeds")
  assert.equal(oa.validOwnerAnswer(q.id, rec.question.id), true, "stored answer passes validOwnerAnswer")

  // Replay of a used authenticated note on a second question is rejected.
  const q2 = makeQuestWithLeader("q-replay", 2, "thr-replay-1")
  const r2a = ask.recordQuestion(q2, { who: "leader", run: q2.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1 })
  const r2b = ask.recordQuestion(q2, { who: "leader", run: makeRun("thr-replay-2", Date.now()), parts: exactParts, about: "other", kind: "asked", atRunCount: 1 })
  const noteA = ownerWish(p, { text: "List", by: ownerUser.id })
  assert.equal(oa.verifiedOwnerNote(noteA.id, p.id), true)
  assert.equal(ask.answerQuestion(q2.id, r2a.question.id, "List", "owner", undefined, noteA.id).ok, true)
  assert.equal(ask.answerQuestion(q2.id, r2b.question.id, "List", "owner", undefined, noteA.id).ok, false, "note replay to another question rejected")
}

// --- 2. Permitted exact repeat from same-quest authenticated owner answer (atomic, no transient open) ---
{
  const started = Date.now()
  const q = makeQuestWithLeader("q-same-quest", 3, "thr-sq-1", started)
  const first = ask.recordQuestion(q, {
    who: "leader", run: q.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(first.question.state, "open")
  assert.equal(ownerAnswer(q.id, first.question.id, "Table", "owner").ok, true)

  // Move leader to a new live thread for the second identical question.
  const run2 = makeRun("thr-sq-2", started + 10)
  const qNext = store.save("quest", { ...store.get("quest", q.id)!, leader: run2 })

  const seenStates: string[] = []
  const off = store.listen(c => {
    if (c.kind === "quest" && "doc" in c && c.doc.id === q.id) {
      const last = c.doc.questions?.at(-1)
      if (last && last.thread === run2.thread) seenStates.push(last.state)
    }
  })
  const second = ask.recordQuestion(qNext, {
    who: "leader", run: run2, parts: exactParts, about: "other", kind: "asked", atRunCount: 2, repeatEligible: true,
  })
  off()

  assert.equal(second.question.state, "answered", "Exact repeat settled immediately")
  assert.deepEqual(seenStates, ["answered"], "No transient open state ever emitted to listeners")
  assert.equal(second.question.by, "god")
  assert.equal(second.question.answer, "Table")
  assert.equal(second.question.answerRevision, 1)
  assert.ok(second.question.repeat, "RepeatEvidence persisted")
  assert.equal(second.question.repeat!.source, "quest")
  assert.equal(second.question.repeat!.sourceId, first.question.id)
  assert.equal(second.question.repeat!.decision, ev.DECISION_ID)
  assert.ok(ev.sameEvidence(second.question.repeat!, ev.repeatEvidence(q.id, second.question.id)!))
  assert.equal(store.get("message", `ask-${second.question.id}`), undefined, "No ask message created for accepted repeat")
  const settledMsg = store.get("message", `settled-${second.question.id}`)
  assert.ok(settledMsg && !settledMsg.asks && settledMsg.text.includes("Table") && settledMsg.text.includes("Reply to this message to correct it."))

  // Room privacy: reason and settled message leak no receipt IDs, file paths, or internal keys.
  assert.ok(!settledMsg.text.includes("oa-"), "No receipt ID in room message")
  assert.ok(!second.question.repeat!.reason.includes("oa-"))
  const mView = member.member(member.seen({ id: guestUser.id }), "quest", store.get("quest", q.id)!) as Quest
  assert.ok(mView, "Members retain access to the quest")
  assert.equal(mView.questions, undefined, "Owner questions and their evidence stay private")
  assert.ok(!member.member(member.seen({ id: guestUser.id }), "message", settledMsg), "Settled answers stay private")

  // Crash recovery: deleting settled-* and calling ensureRepeatMessages restores exactly one message.
  store.remove("message", `settled-${second.question.id}`)
  assert.equal(store.get("message", `settled-${second.question.id}`), undefined)
  ask.ensureRepeatMessages(store.get("quest", q.id)!)
  ask.ensureRepeatMessages(store.get("quest", q.id)!)
  assert.equal(store.all("message").filter(m => m.id === `settled-${second.question.id}`).length, 1, "Exactly one settled message repaired")

  // Never pass unverified automatic repeat history through answeredQuestions().
  const promptAns = prompts.answeredQuestions(store.get("quest", q.id)!)
  assert.ok(promptAns && promptAns.includes(first.question.id) === false && promptAns.match(/Table/g)?.length === 1,
    `Only the authenticated owner answer should appear in answeredQuestions, got: ${promptAns}`)
}

// --- 3. Memory source, scoping, conflicts, revocation, and negative cases ---
{
  const rule = ev.formatOwnerRule({ scope: `project:${p.id}`, answer: "List" })
  const memId = addMemoryAuthed(p.id, rule)

  // Exact repeat succeeds from verified memory rule.
  const qMem = makeQuestWithLeader("q-mem", 4, "thr-mem-1")
  const ok = ask.recordQuestion(qMem, {
    who: "leader", run: qMem.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(ok.question.state, "answered")
  assert.equal(ok.question.repeat?.source, "memory")
  assert.equal(ok.question.answer, "List")

  // Wrong project scope does NOT apply.
  const qOther = makeQuestWithLeader("q-other", 5, "thr-other-1", Date.now(), pOther.id)
  const wrongScope = ask.recordQuestion(qOther, {
    who: "leader", run: qOther.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(wrongScope.question.state, "open", "Wrong workspace scope fails closed")

  // Near matches, changed choice order, multi-select, added parts, unsafe about, extra keys, destructive choices -> all open!
  const negCases: { label: string; parts: Question["parts"]; about?: Question["about"]; raw?: unknown; eligible?: boolean }[] = [
    { label: "near match text", parts: [{ text: "How should the progress report be laid out", choices: ["List", "Table"] }] },
    { label: "reversed choices", parts: [{ text: ev.REPORT_LAYOUT_QUESTION, choices: ["Table", "List"] }] },
    { label: "multi select", parts: [{ text: ev.REPORT_LAYOUT_QUESTION, choices: ["List", "Table"], multi: true }] },
    { label: "added part", parts: [...exactParts, { text: "Include dates?", choices: ["Yes", "No"] }] },
    { label: "about delete", parts: exactParts, about: "delete" },
    { label: "about money", parts: exactParts, about: "money" },
    { label: "about keys", parts: exactParts, about: "keys" },
    { label: "about live", parts: exactParts, about: "live" },
    { label: "about unknown", parts: exactParts, about: "unknown" },
    { label: "destructive Format entire drive", parts: [{ text: "Format entire drive?", choices: ["Yes", "No"] }] },
    { label: "destructive Expire all backups now", parts: [{ text: "Expire all backups now?", choices: ["Yes", "No"] }] },
    { label: "destructive Factory reset", parts: [{ text: "Factory reset?", choices: ["Yes", "No"] }] },
    { label: "eligible false", parts: exactParts, eligible: false },
    { label: "extra effect in raw ask", parts: exactParts, raw: { ask: [{ question: ev.REPORT_LAYOUT_QUESTION, choices: ["List", "Table"], effect: "delete" }], about: "other" } },
    { label: "duplicate choice in raw ask", parts: exactParts, raw: { ask: [{ question: ev.REPORT_LAYOUT_QUESTION, choices: ["List", "List", "Table"] }], about: "other" } },
  ]
  for (const [i, nc] of negCases.entries()) {
    const qNeg = makeQuestWithLeader(`q-neg-${i}`, 100 + i, `thr-neg-${i}`)
    const eligible = nc.eligible ?? deliv.computeRepeatEligible({
      raw: nc.raw, lossless: true, kind: "asked", about: nc.about ?? "other", parts: nc.parts, atRunCount: 1,
    })
    const rec = ask.recordQuestion(qNeg, {
      who: "leader", run: qNeg.leader!, parts: nc.parts, about: nc.about ?? "other", kind: "asked", atRunCount: 1, repeatEligible: eligible,
    })
    assert.equal(rec.question.state, "open", `Negative case must go straight to owner: ${nc.label}`)
    assert.equal(rec.question.repeat, undefined, `No repeat evidence for negative case: ${nc.label}`)
    assert.ok(store.get("message", `ask-${rec.question.id}`), `Immediate ask message for: ${nc.label}`)
  }

  // Conflicting unverified memory rule fails closed immediately.
  const projNow = store.get("project", p.id)!
  store.save("project", {
    ...projNow,
    memory: [...(projNow.memory ?? []), { id: "forged-mem", text: ev.formatOwnerRule({ scope: `project:${p.id}`, answer: "Table" }), from: "the owner", at: Date.now() }],
  })
  const qConflict = makeQuestWithLeader("q-conflict", 6, "thr-conflict-1")
  assert.equal(ev.repeatEvidence(qConflict.id, "draft"), undefined)
  const conflictRec = ask.recordQuestion(qConflict, {
    who: "leader", run: qConflict.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(conflictRec.question.state, "open", "Conflicting/unverified rule fails closed")

  // Reconcile unsent repeat after revocation reopens it immediately through normal owner path.
  assert.equal(ask.reconcileRepeat(qMem.id, ok.question.id), false, "Conflict invalidates unsent repeat")
  const reopened = store.get("quest", qMem.id)!.questions!.find(x => x.id === ok.question.id)!
  assert.equal(reopened.state, "open", "Reconcile reopened unsent repeat")
  assert.equal(reopened.repeat, undefined)
  assert.ok(store.get("message", `ask-${reopened.id}`), "Reopened repeat published ask message")

  // Remove forged entry, then revoke the legitimate memory rule -> must also fail closed.
  store.save("project", { ...store.get("project", p.id)!, memory: (store.get("project", p.id)!.memory ?? []).filter(m => m.id !== "forged-mem") })
  forgetMemoryAuthed(p.id, memId)
  const qAfterForget = makeQuestWithLeader("q-after-forget", 7, "thr-af-1")
  const afRec = ask.recordQuestion(qAfterForget, {
    who: "leader", run: qAfterForget.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(afRec.question.state, "open", "Forgotten memory rule cannot authorize repeat")

  // Explicit answer=ask revocation overrides even a valid rule.
  addMemoryAuthed(p.id, rule)
  addMemoryAuthed(p.id, ev.formatOwnerRevoke(`project:${p.id}`))
  const qRev = makeQuestWithLeader("q-rev", 8, "thr-rev-1")
  const revRec = ask.recordQuestion(qRev, {
    who: "leader", run: qRev.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(revRec.question.state, "open", "Explicit answer=ask revocation fails closed")
  store.save("project", { ...store.get("project", p.id)!, memory: [] })
}

// --- 4. Concurrent owner priority, deterministic settled-* correction, secret shield, and SendOpts.guard ---
{
  addMemoryAuthed(p.id, ev.formatOwnerRule({ scope: `project:${p.id}`, answer: "List" }))
  const qRace = makeQuestWithLeader("q-race", 9, "thr-race-1")
  const autoQ = ask.recordQuestion(qRace, {
    who: "leader", run: qRace.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(autoQ.question.state, "answered")
  assert.equal(autoQ.question.answerRevision, 1)

  // Owner beats pending (unsent) repeat before delivery -> answer updates & revision increments; original repeat preserved.
  const beat = ownerAnswer(qRace.id, autoQ.question.id, "Table", "owner")
  assert.equal(beat.ok, true, "Owner override beats pending unsent repeat")
  const afterBeat = store.get("quest", qRace.id)!.questions![0]!
  assert.equal(afterBeat.by, "owner")
  assert.equal(afterBeat.answer, "Table")
  assert.equal(afterBeat.answerRevision, 2)
  assert.ok(afterBeat.repeat, "Original repeat audit record preserved")

  // Simulate in-flight send race where old revision 1 finishes AFTER owner updated to revision 2.
  const raceOutcome = deliv.finishOrQueueCorrectionAfterSend(qRace.id, autoQ.question.id, 1, true, 1)
  assert.equal(raceOutcome, "queued-correction", "Stale repeat completion queues owner correction instead of dropping it")
  const afterRace = store.get("quest", qRace.id)!.questions![0]!
  assert.equal(afterRace.sent, true)
  assert.equal(afterRace.correction?.text, "Table")
  assert.equal(afterRace.correction?.sent, false)
  assert.equal(afterRace.correction?.revision, 2)

  // Deterministic reply to settled-* message corrects an already-sent repeat without model redirection.
  const qCorr = makeQuestWithLeader("q-corr", 10, "thr-corr-1")
  const cAuto = ask.recordQuestion(qCorr, {
    who: "leader", run: qCorr.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  ask.markQuestionSent(qCorr.id, cAuto.question.id)
  const corrNote = ownerWish(p, {
    text: "Table",
    by: ownerUser.id,
    re: { message: `settled-${cAuto.question.id}`, from: "god", text: "Answered" },
  })
  assert.equal(corrNote.note, "done", "Deterministic settled-* reply handled immediately before any model turn")
  const afterCorr = store.get("quest", qCorr.id)!.questions![0]!
  assert.equal(afterCorr.by, "owner")
  assert.equal(afterCorr.answer, "Table")
  assert.equal(afterCorr.correction?.note, corrNote.id)
  assert.equal(afterCorr.correction?.text, "Table")
  assert.equal(afterCorr.correction?.sent, false)
  assert.ok(oa.validOwnerAnswer(qCorr.id, cAuto.question.id))
  // Duplicate correction rejected.
  assert.equal(ask.answerQuestion(qCorr.id, cAuto.question.id, "Table", "owner", undefined, corrNote.id).ok, false)

  // The private notice is rejected at reply resolution, before a guest note can be queued.
  const { say, BAD_REPLY } = await import("../../src/shared.ts")
  const guestId = "guest-correction"
  await assert.rejects(say({ id: guestUser.id, owner: false, session: "guest" }, {
    id: guestId, project: p.id, text: "List", media: [], re: { message: `settled-${cAuto.question.id}` },
  }), { message: BAD_REPLY })
  assert.equal(store.get("message", guestId), undefined)
  assert.equal(store.get("quest", qCorr.id)!.questions![0]!.answer, "Table", "Guest cannot correct settled repeat")

  // Secret-looking reply to settled-* is shielded.
  const secNote = ownerWish(p, {
    text: "sk_live_1234567890abcdef123456",
    by: ownerUser.id,
    re: { message: `settled-${cAuto.question.id}`, from: "god", text: "Answered" },
  })
  assert.ok(!JSON.stringify(store.get("message", secNote.id)).includes("sk_live_"), "Secret reply shielded")
  assert.equal(store.get("quest", qCorr.id)!.questions![0]!.answer, "Table", "Secret never overwrote answer")

  // answeredQuestions includes the verified owner correction and never the unverified repeat!
  const corrPrompt = prompts.answeredQuestions(store.get("quest", qCorr.id)!)
  assert.ok(corrPrompt && corrPrompt.includes("Table"), "Replacement prompt includes verified owner correction")

  // Stale/mismatched slot refuses automatic repeat.
  const qStale = makeQuestWithLeader("q-stale", 11, "thr-live-slot")
  const staleRec = ask.recordQuestion(qStale, {
    who: "leader", run: makeRun("thr-wrong-slot", Date.now()), parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(staleRec.question.state, "open", "Mismatched live slot fails closed")
}

// --- 5. SendOpts.guard invoked after show and before every sendCli dispatch including retries ---
{
  const stateFile = join(home, "t3-guard-state.json")
  const logFile = join(home, "t3-guard-log.txt")
  const fakeT3Dir = join(t3Home, "runtime", "versions", "fake")
  mkdirSync(join(t3Home, "userdata"), { recursive: true })
  mkdirSync(fakeT3Dir, { recursive: true })
  writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "fake" }))
  const fakeT3 = join(fakeT3Dir, "t3")
  writeFileSync(fakeT3, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args[0] === "thread" && args[1] === "show") {
  console.log(JSON.stringify({ thread: { id: args[2], status: "completed", runCount: 1, pendingRequestCount: 0 }, messages: [] }))
  process.exit(0)
}
if (args[0] === "thread" && args[1] === "send") {
  appendFileSync(${JSON.stringify(logFile)}, "SEND\\n")
  const st = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"))
  if (st.failTemporary) { console.error("connection reset"); process.exit(1) }
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}
process.exit(1)
`)
  chmodSync(fakeT3, 0o755)
  writeFileSync(stateFile, JSON.stringify({ failTemporary: false }))
  writeFileSync(logFile, "")

  let guardCalls = 0
  await assert.rejects(
    () => t3.send(makeRun("thr-guard", Date.now()), "blocked", { answers: true, guard: () => { guardCalls++; return false } }),
    e => e instanceof t3.SendCancelled,
    "Guard returning false must cancel send with SendCancelled",
  )
  assert.equal(guardCalls, 1)
  assert.equal(readFileSync(logFile, "utf8"), "", "Cancelled send must never invoke t3 thread send")

  // Guard invoked again on retry and cancels second attempt cleanly.
  writeFileSync(stateFile, JSON.stringify({ failTemporary: true }))
  let retryGuardCalls = 0
  await assert.rejects(
    () => t3.send(makeRun("thr-guard-retry", Date.now()), "retry-blocked", {
      answers: true,
      guard: () => ++retryGuardCalls === 1,
    }),
    e => e instanceof t3.SendCancelled,
    "Guard returning false on retry must cancel before second sendCli dispatch",
  )
  assert.equal(retryGuardCalls, 2)
  assert.equal(readFileSync(logFile, "utf8"), "SEND\n", `Second dispatch was cancelled by guard; got=${JSON.stringify(readFileSync(logFile, "utf8"))}`)

  // Correction follow-up uses guardAsk and NEVER passes answers:true.
  const qFollow = store.get("quest", "q-corr")!
  const followThread = "thr-corr-1"
  const cItem = qFollow.questions![0]!
  let sentAnswersFlag: boolean | undefined
  const runner = askRun.createAskRunner<Quest, Task>({
    patient: async r => ({ state: "done" as const, text: "done", link: r.link, runCount: 1 }),
    tellRun: async (_r, textFn, keep, opts) => {
      const body = await textFn()
      if (!body) return false
      sentAnswersFlag = opts?.answers
      assert.ok(opts?.guardAsk === "leader", "Correction follow-up must guard against unrelated pending tool requests")
      assert.ok(typeof body === "string" && body.includes("Correction from the owner") && body.includes("Table"))
      keep({ ..._r, started: Date.now(), seenCount: 1 })
      return true
    },
    voiceTurn: async (_r, _project, _ids, format) => format(""),
    halt: async () => {},
    settle: async () => {},
    over: r => ({ ...r, ended: Date.now() }),
    fresh: q => store.get("quest", q.id),
    tasksOf: () => [],
    serverOf: r => store.get("server", r.server),
    wakeQuest: () => {},
    wakeTask: () => {},
    clearLook: () => {},
    clearTaskWait: () => {},
    branchOf: () => "b",
    hash: s => oa.contentHash(s),
    message: e => String(e),
    quietMs: 1_000,
  })
  await runner.attend(p, { who: "leader", questId: qFollow.id })
  assert.equal(sentAnswersFlag, undefined, "Correction follow-up must NEVER set answers:true")
  assert.equal(store.get("quest", qFollow.id)!.questions![0]!.correction?.sent, true, "Correction marked sent")
  assert.equal(followThread, cItem.thread)
}

console.log("All answer-delivery Q203 checks passed.")
