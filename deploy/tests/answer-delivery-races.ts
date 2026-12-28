/**
 * Focused regression tests for Q203 delivery races and fail-closed guards:
 * 1. Chat override during an in-flight repeat keeps its receipt target_id (m.id) as correction.note;
 *    no startsWith("oa-") heuristic bypasses note verification.
 * 2. reopenInvalidAnswer reopens unauthenticated/pre-upgrade/forged allowed owner answers for
 *    owner confirmation without deadlocking or authorizing them, while retaining valid ones.
 * 3. deliverCorrection stamps fresh t3 thread show runCount (curCount) via SendOpts.guard instead
 *    of stale run.seenCount, so a lost correction is never falsely marked sent after a crash.
 */
import type { KeptRun } from "../../src/ask-run.ts"
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (!process.env.ICHOR_ADR_CHILD) {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-answer-delivery-races-"))
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: tmp,
        ICHOR_HOME: tmp,
        T3CODE_HOME: join(tmp, "t3"),
        ICHOR_TEST: "1",
        ICHOR_ADR_CHILD: "1",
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
const ask = await import("../../src/ask.ts")
const askRun = await import("../../src/ask-run.ts")
const ev = await import("../../src/answer-evidence.ts")
const deliv = await import("../../src/answer-delivery.ts")
const oa = await import("../../src/owner-action.ts")
const t3 = await import("../../src/t3.ts")
const memOrders = await import("../../src/orders/memory.ts")
const { ownerAnswer, ownerWish, testOwnerSession } = await import("../owner-fixture.ts")
import type { Project, Quest, Run, Task } from "../../src/types.ts"

ask.setAnswerHandler(undefined)

const models = { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }
const ownerUser = store.save("user", { id: "u-owner", name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })
const ownerMe = testOwnerSession()

const exactParts = [{ text: ev.REPORT_LAYOUT_QUESTION, choices: [...ev.REPORT_LAYOUT_CHOICES] }]
const makeRun = (thread: string, started = Date.now(), extra?: Partial<KeptRun>): KeptRun => ({
  server: "alpha", thread, link: `t3://${thread}`, model: "m", started, ...extra,
})

const p: Project = store.save("project", {
  id: "proj-adr", name: "RacesProj", url: "https://example.invalid/adr.git", branch: "main",
  rule: "any", servers: [], push: "ask", models,
})
store.save("server", {
  id: "alpha", ssh: null, on: true,
  load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16 },
})

const addMemoryRule = (answer: "List" | "Table") => {
  const text = ev.formatOwnerRule({ scope: `project:${p.id}`, answer })
  oa.runWithOwnerSocket(ownerMe, "memory.add", { project: p.id, text }, () =>
    memOrders.orders["memory.add"]({ project: p.id, text }),
  )
}

const makeQuest = (id: string, n: number, thread: string, started = Date.now(), runExtra?: Partial<KeptRun>): Quest =>
  store.save("quest", {
    id, n, project: p.id, title: `Quest ${n}`, goal: "Report layout", state: "planning", round: 1, at: started,
    leader: makeRun(thread, started, runExtra),
  })

// Fake offline t3 CLI controlled via stateFile.
const stateFile = join(home, "t3-state.json")
const logFile = join(home, "t3-log.jsonl")
const fakeT3Dir = join(t3Home, "runtime", "versions", "fake")
mkdirSync(join(t3Home, "userdata"), { recursive: true })
mkdirSync(fakeT3Dir, { recursive: true })
writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "fake" }))
const fakeT3 = join(fakeT3Dir, "t3")
writeFileSync(fakeT3, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs"
const args = process.argv.slice(2)
const st = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"))
if (args[0] === "thread" && args[1] === "show") {
  const th: Record<string, unknown> = { id: args[2], status: st.status ?? "completed", link: "t3://" + args[2], pendingRequestCount: 0 }
  if (!st.omitRunCount) th.runCount = st.runCount ?? 1
  console.log(JSON.stringify({ thread: th, messages: [{ role: "assistant", text: "done" }] }))
  process.exit(0)
}
if (args[0] === "thread" && args[1] === "send") {
  const stdin = await new Response(Bun.stdin.stream()).text()
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ thread: args[2], text: stdin }) + "\\n")
  if (st.failSend) {
    console.error(st.failError ?? "connection reset")
    process.exit(1)
  }
  if (st.bumpOnSend) {
    st.runCount = (st.runCount ?? 1) + 1
    const { writeFileSync } = await import("node:fs")
    writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st))
  }
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}
process.exit(1)
`)
chmodSync(fakeT3, 0o755)
const setT3State = (s: { status?: string; runCount?: number; omitRunCount?: boolean; failSend?: boolean; failError?: string; bumpOnSend?: boolean }) =>
  writeFileSync(stateFile, JSON.stringify(s))
const readSent = (): { thread: string; text: string }[] => {
  try {
    return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l))
  } catch {
    return []
  }
}
const clearSent = () => writeFileSync(logFile, "")
setT3State({ runCount: 1 })
clearSent()

const makeRunner = (loseReceipt = false) =>
  askRun.createAskRunner<Quest, Task>({
    patient: async r => ({ state: "done" as const, text: "done", link: r.link, runCount: (JSON.parse(readFileSync(stateFile, "utf8")).runCount ?? 1) }),
    tellRun: async (r, textFn, keep, opts) => {
      const body = await textFn()
      if (!body) return false
      await t3.send(r, typeof body === "string" ? body : body.text, opts, typeof body === "string" ? undefined : body.sound)
      if (!loseReceipt) keep({ ...r, started: Date.now(), seenCount: r.seenCount })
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

const failures: string[] = []
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    console.log(`PASS: ${name}`)
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    console.error(`FAIL: ${name}:`, e instanceof Error ? e.message : String(e))
  }
}

addMemoryRule("List")

// --- 1a. Chat override during in-flight repeat preserves receipt target_id (m.id) ---
await check("1a. chat override queued as correction keeps m.id and delivers", async () => {
  clearSent()
  setT3State({ runCount: 2, bumpOnSend: true })
  const q = makeQuest("q-chat-race", 1, "thr-chat-race")
  const autoQ = ask.recordQuestion(q, {
    who: "leader", run: q.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(autoQ.question.state, "answered")
  assert.equal(autoQ.question.answerRevision, 1)

  const chatNote = ownerWish(p, { text: "Table", by: ownerUser.id })
  const overrideRes = ask.answerQuestion(q.id, autoQ.question.id, "Table", "owner", undefined, chatNote.id)
  assert.equal(overrideRes.ok, true)

  const outcome = deliv.finishOrQueueCorrectionAfterSend(q.id, autoQ.question.id, 1, true, 1)
  assert.equal(outcome, "queued-correction")

  const queued = store.get("quest", q.id)!.questions![0]!
  assert.equal(queued.correction?.note, chatNote.id, `expected correction.note=${chatNote.id}, got=${queued.correction?.note}`)
  assert.equal(oa.validOwnerAnswer(q.id, autoQ.question.id), true, "validOwnerAnswer must remain true for chat override correction")
  assert.equal(deliv.guardDelivery({
    questId: q.id,
    questionId: autoQ.question.id,
    expectedRevision: queued.correction!.revision,
    expectedThread: q.leader!.thread,
    expectedStarted: q.leader!.started,
    isLiveSlot: () => {
      const cur = store.get("quest", q.id)
      return cur?.leader ? { q: cur, run: cur.leader } : undefined
    },
    isCorrection: true,
  }), true, "guardDelivery must allow valid chat override correction")

  const runner = makeRunner()
  await runner.attend(p, { who: "leader", questId: q.id })
  const sent = readSent()
  assert.equal(sent.length, 1, "chat correction should be delivered")
  assert.ok(sent[0]!.text.includes("Table"))
  assert.equal(store.get("quest", q.id)!.questions![0]!.correction?.sent, true)
})

// --- 1b. No startsWith("oa-") heuristic bypass ---
await check("1b. forged oa-* correction.note rejected without prefix heuristic", async () => {
  clearSent()
  setT3State({ runCount: 2 })
  const q = makeQuest("q-oa-prefix", 2, "thr-oa-prefix")
  const autoQ = ask.recordQuestion(q, {
    who: "leader", run: q.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(ownerAnswer(q.id, autoQ.question.id, "Table", "owner").ok, true)
  assert.equal(deliv.finishOrQueueCorrectionAfterSend(q.id, autoQ.question.id, 1, true, 1), "queued-correction")

  // Tamper correction.note on a socket-backed correction to a forged "oa-..." string.
  const curQ = store.get("quest", q.id)!
  const curItem = curQ.questions![0]!
  store.save("quest", {
    ...curQ,
    questions: [{ ...curItem, correction: { ...curItem.correction!, note: "oa-forged-note-id" } }],
  })

  const allowed = deliv.guardDelivery({
    questId: q.id,
    questionId: autoQ.question.id,
    expectedRevision: curItem.correction!.revision,
    expectedThread: q.leader!.thread,
    expectedStarted: q.leader!.started,
    isLiveSlot: () => {
      const c = store.get("quest", q.id)
      return c?.leader ? { q: c, run: c.leader } : undefined
    },
    isCorrection: true,
  })
  assert.equal(allowed, false, "tampered oa-* correction.note must be rejected")

  const runner = makeRunner()
  await runner.attend(p, { who: "leader", questId: q.id })
  assert.equal(readSent().length, 0, "tampered oa-* correction must never be sent")
  assert.equal(store.get("quest", q.id)!.questions![0]!.correction?.sent, false)
})

// --- 1c. Chat message whose ID starts with "oa-" is still verified when edited/tampered ---
await check("1c. tampered chat note with oa-* id is rejected", async () => {
  clearSent()
  setT3State({ runCount: 2 })
  const q = makeQuest("q-oa-msg", 3, "thr-oa-msg")
  const autoQ = ask.recordQuestion(q, {
    who: "leader", run: q.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  const oaMsgId = "oa-chat-msg-1"
  const savedMsg = oa.runWithOwnerSocket(ownerMe, "say", { project: p.id, text: "Table" }, () => {
    const m = store.save("message", { id: oaMsgId, project: p.id, from: "you" as const, by: ownerUser.id, text: "Table", at: Date.now() })
    const receipt = oa.bindOwnerNote(oaMsgId, p.id, "Table")
    assert.ok(receipt)
    return store.save("message", { ...m, ownerAction: receipt })
  })
  assert.equal(savedMsg.id, oaMsgId)
  assert.equal(ask.answerQuestion(q.id, autoQ.question.id, "Table", "owner", undefined, oaMsgId).ok, true)
  assert.equal(deliv.finishOrQueueCorrectionAfterSend(q.id, autoQ.question.id, 1, true, 1), "queued-correction")
  assert.equal(store.get("quest", q.id)!.questions![0]!.correction?.note, oaMsgId)

  // Tamper the underlying chat note text.
  store.save("message", { ...store.get("message", oaMsgId)!, text: "List" })

  const runner = makeRunner()
  await runner.attend(p, { who: "leader", questId: q.id })
  assert.equal(readSent().length, 0, "tampered oa-* chat note must not authorize correction")
  assert.equal(store.get("quest", q.id)!.questions![0]!.correction?.sent, false)
})

// --- 2a. Pre-upgrade unsent answer (no ownerAction receipt) reopens instead of deadlocking ---
await check("2a. pre-upgrade unsent owner answer reopens for confirmation", async () => {
  clearSent()
  setT3State({ runCount: 1 })
  const q = makeQuest("q-preupgrade", 4, "thr-preupgrade")
  const rec = ask.recordQuestion(q, {
    who: "leader", run: q.leader!, parts: [{ text: "Keep logs for 7 days?", choices: ["Yes", "No"] }], about: "other", kind: "asked", atRunCount: 1, atTextHash: oa.contentHash("done"),
  })
  // Simulate pre-upgrade answered record without an owner-actions.db receipt.
  const curQ = store.get("quest", q.id)!
  store.save("quest", {
    ...curQ,
    questions: [{
      ...curQ.questions![0]!,
      state: "answered" as const,
      by: "owner" as const,
      answer: "Yes",
      sent: false,
      ended: Date.now(),
    }],
  })
  store.remove("message", `ask-${rec.question.id}`)

  const runner = makeRunner()
  await runner.attend(p, { who: "leader", questId: q.id })
  assert.equal(readSent().length, 0, "unauthenticated pre-upgrade answer must not be sent")
  const after = store.get("quest", q.id)!.questions![0]!
  assert.equal(after.state, "open", `pre-upgrade unsent answer must reopen, got state=${after.state}`)
  assert.equal(after.answer, undefined)
  assert.equal(after.by, undefined)
  assert.ok(store.get("message", `ask-${rec.question.id}`), "owner confirmation ask message must be posted")

  // Owner confirms with a real authenticated answer and it delivers cleanly.
  assert.equal(ownerAnswer(q.id, rec.question.id, "Yes", "owner").ok, true)
  await runner.attend(p, { who: "leader", questId: q.id })
  assert.equal(readSent().length, 1, "authenticated owner confirmation must be delivered")
  assert.equal(store.get("quest", q.id)!.questions![0]!.sent, true)
})

// --- 2b. Forged / revoked owner answers reopen without authorizing them ---
await check("2b. forged and revoked owner answers reopen without sending", async () => {
  clearSent()
  setT3State({ runCount: 1 })
  const qForged = makeQuest("q-forged", 5, "thr-forged")
  const fRec = ask.recordQuestion(qForged, {
    who: "leader", run: qForged.leader!, parts: [{ text: "Proceed?", choices: ["Yes", "No"] }], about: "other", kind: "asked", atRunCount: 1, atTextHash: oa.contentHash("done"),
  })
  const curF = store.get("quest", qForged.id)!
  store.save("quest", {
    ...curF,
    questions: [{
      ...curF.questions![0]!,
      state: "answered" as const,
      by: "owner" as const,
      answer: "Yes",
      ownerAction: "oa-does-not-exist",
      sent: false,
      ended: Date.now(),
    }],
  })

  const runner = makeRunner()
  await runner.attend(p, { who: "leader", questId: qForged.id })
  assert.equal(readSent().length, 0)
  const afterF = store.get("quest", qForged.id)!.questions![0]!
  assert.equal(afterF.state, "open")
  assert.equal(afterF.ownerAction, undefined)
  assert.equal(afterF.answer, undefined)
  assert.ok(store.get("message", `ask-${fRec.question.id}`))

  const qRevoked = makeQuest("q-revoked", 6, "thr-revoked")
  const rRec = ask.recordQuestion(qRevoked, {
    who: "leader", run: qRevoked.leader!, parts: [{ text: "Deploy?", choices: ["Yes", "No"] }], about: "other", kind: "asked", atRunCount: 1, atTextHash: oa.contentHash("done"),
  })
  assert.equal(ownerAnswer(qRevoked.id, rRec.question.id, "Yes", "owner").ok, true)
  const receiptId = store.get("quest", qRevoked.id)!.questions![0]!.ownerAction!
  oa.revokeReceipt(receiptId)

  await runner.attend(p, { who: "leader", questId: qRevoked.id })
  assert.equal(readSent().length, 0)
  const afterR = store.get("quest", qRevoked.id)!.questions![0]!
  assert.equal(afterR.state, "open")
  assert.equal(afterR.ownerAction, undefined)
  assert.equal(afterR.answer, undefined)
  assert.ok(store.get("message", `ask-${rRec.question.id}`))
})

// --- 2c. Valid authenticated owner answer is retained and delivered ---
await check("2c. valid authenticated owner answer is retained and sent", async () => {
  clearSent()
  setT3State({ runCount: 1, bumpOnSend: true })
  const q = makeQuest("q-valid-owner", 7, "thr-valid-owner")
  const rec = ask.recordQuestion(q, {
    who: "leader", run: q.leader!, parts: [{ text: "Use blue?", choices: ["Yes", "No"] }], about: "other", kind: "asked", atRunCount: 1, atTextHash: oa.contentHash("done"),
  })
  assert.equal(ownerAnswer(q.id, rec.question.id, "Yes", "owner").ok, true)
  const runner = makeRunner()
  await runner.attend(p, { who: "leader", questId: q.id })
  assert.equal(readSent().length, 1)
  assert.ok(readSent()[0]!.text.includes("Yes"))
  const after = store.get("quest", q.id)!.questions![0]!
  assert.equal(after.state, "answered")
  assert.equal(after.sent, true)
})

// --- 3a. deliverCorrection stamps fresh show() curCount, not stale run.seenCount ---
await check("3a. deliverCorrection stamps fresh curCount so lost correction retries after crash", async () => {
  clearSent()
  // Stale run.seenCount is 1, while live thread runCount from show() is 5.
  setT3State({ runCount: 5, failSend: true })
  const q = makeQuest("q-stale-count", 8, "thr-stale-count", Date.now(), { seenCount: 1 })
  const autoQ = ask.recordQuestion(q, {
    who: "leader", run: q.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  ask.markQuestionSent(q.id, autoQ.question.id)
  const corrNote = ownerWish(p, {
    text: "Table",
    by: ownerUser.id,
    re: { message: `settled-${autoQ.question.id}`, from: "god", text: "Answered" },
  })
  assert.equal(corrNote.note, "done")
  assert.equal(store.get("quest", q.id)!.questions![0]!.correction?.atRunCount, undefined)

  const runner = makeRunner()
  // First attempt fails at transport after show() returns runCount=5.
  await runner.attend(p, { who: "leader", questId: q.id })
  const afterFail = store.get("quest", q.id)!.questions![0]!
  assert.equal(afterFail.correction?.sent, false)
  assert.equal(afterFail.correction?.atRunCount, 5, `expected fresh curCount=5, got=${afterFail.correction?.atRunCount}`)

  // After crash/recovery, thread still has runCount=5 (correction was lost). Must retry and deliver!
  clearSent()
  setT3State({ runCount: 5, failSend: false, bumpOnSend: true })
  await runner.attend(p, { who: "leader", questId: q.id })
  const sent = readSent()
  assert.equal(sent.length, 1, "lost correction must be retried, not falsely marked sent")
  assert.ok(sent[0]!.text.includes("Table"))
  assert.equal(store.get("quest", q.id)!.questions![0]!.correction?.sent, true)
})

// --- 3b. When show() omits runCount, deliverCorrection does NOT stamp stale run.seenCount ---
await check("3b. omitted runCount in show() does not fall back to stale run.seenCount", async () => {
  clearSent()
  setT3State({ omitRunCount: true, failSend: true })
  const q = makeQuest("q-omit-count", 9, "thr-omit-count", Date.now(), { seenCount: 1 })
  const autoQ = ask.recordQuestion(q, {
    who: "leader", run: q.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  ask.markQuestionSent(q.id, autoQ.question.id)
  ownerWish(p, {
    text: "Table",
    by: ownerUser.id,
    re: { message: `settled-${autoQ.question.id}`, from: "god", text: "Answered" },
  })

  const runner = makeRunner()
  await runner.attend(p, { who: "leader", questId: q.id })
  const after = store.get("quest", q.id)!.questions![0]!
  assert.equal(after.correction?.sent, false)
  assert.equal(after.correction?.atRunCount, undefined, `must not stamp stale run.seenCount=1 when show() omitted runCount, got=${after.correction?.atRunCount}`)
})

for (const first of ["automatic", "owner"] as const) {
  await check(`4. restart after lost ${first} delivery receipt sends the owner's answer exactly once`, async () => {
    clearSent()
    setT3State({ runCount: 1, bumpOnSend: true })
    const q = makeQuest("q-lost-" + first, first === "automatic" ? 10 : 11, "thr-lost-" + first)
    const { question } = ask.recordQuestion(q, {
      who: "leader", run: q.leader!, parts: exactParts, about: "other", kind: "asked",
      atRunCount: 1, atTextHash: oa.contentHash("done"), repeatEligible: true,
    })
    const override = () => ownerWish(p, {
      text: "Table", by: ownerUser.id,
      re: { message: `settled-${question.id}`, from: "god", text: "Answered" },
    })
    const target = { who: "leader", questId: q.id } as const
    const current = () => store.get("quest", q.id)!.questions![0]!
    assert.equal(question.answer, "List")
    if (first === "owner") override()
    await makeRunner(true).attend(p, target)
    assert.equal(readSent().length, 1)
    assert.ok(readSent()[0]!.text.includes(first === "automatic" ? "List" : "Table"))
    if (first === "automatic") override()
    assert.equal(current().answer, "Table")
    assert.ok(!current().sent)

    // Resume from the saved question after T3 accepted the send but Ichor lost the receipt.
    const recovered = makeRunner()
    for (let i = 0; i < 3; i++) await recovered.attend(p, target)
    assert.equal(readSent().filter(m => m.text.includes("Table")).length, 1)
    assert.equal(current().sent, true)
    assert.equal(current().correction?.sent, first === "automatic" ? true : undefined)
  })
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`)
  process.exit(1)
}
console.log("\nAll Q203 answer-delivery race checks passed.")
