/** The agent, reconnect timer and God must share one incident across a process restart. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { KeptQuestion } from "../../src/ask.ts"
import type { Quest } from "../../src/types.ts"

const reload = process.argv[2] === "--reload"
const home = reload ? process.env.ICHOR_HOME! : mkdtempSync(join(tmpdir(), "ichor-repair-limit-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const ledger = privateTable("repair_ledger")
  const { BALANCED } = await import("../../src/model-sets.ts")
  const { diagnoseRepair } = await import("../../src/repair-policy.ts")
  const { prepareRepairQuestion } = await import("../../src/engine/repair-questions.ts")
  const { investigatedRepair } = await import("../../src/stuck/shared.ts")
  const { reserveRepair, finishRepair, repairExhausted } = await import("../../src/repair-ledger.ts")
  const { applyWakeAnswer, buildWakeFiles, fixChatId, onQuestCase, onQuestStuck, stuckTick, wakeNoteId } = await import("../../src/stuck.ts")
  const why = "fetch failed: ECONNRESET"
  const current = () => get("quest", "q")!
  const wake = (q: Quest) => save("message", {
    id: wakeNoteId(q.id, q.help!.n), project: q.project, from: "you", at: Date.now(),
    text: "Investigate", note: "open", wake: { quest: q.id, n: q.help!.n },
  })
  const failed = () => {
    save("task", { ...get("task", "t")!, state: "stuck", why, run: undefined })
    const q: Quest = { ...current(), state: "stuck", why, events: [...current().events ?? [],
      { what: "stuck", cause: "error", why, at: Date.now() }] }
    return save("quest", { ...q, help: onQuestStuck(q, "error") })
  }

  if (!reload) {
    const p = save("project", {
      id: "p", name: "App", branch: "main", url: home, rule: "any", servers: [], push: "ask", models: BALANCED,
    })
    const run = { thread: "agent", server: "worker", started: 1, link: "", model: BALANCED.party }
    save("task", { id: "t", quest: "q", n: 1, state: "running", title: "Fetch", brief: "Fetch", after: [], tries: 1, run, why })
    const q = save("quest", {
      id: "q", n: 1, project: p.id, title: "Fetch", goal: "Fetch the source", state: "working", round: 1, at: 1,
    })
    const question: KeptQuestion = {
      id: "q-q1", n: 1, who: "task", task: 1, thread: run.thread, server: run.server, at: 2, atRunCount: 1,
      parts: [{ text: "Retry the task?", choices: ["Yes", "No"] }], about: "other", kind: "asked", state: "open",
    }
    const d = diagnoseRepair(q, question)
    assert.ok(d)
    const pending = prepareRepairQuestion(q, question)!
    assert.equal(pending.questions?.[0]?.why, "System repair pending")
    // Simulate only the external thread accepting the system instruction.
    finishRepair(pending, d, "agent:q-q1:1", "sent")
    save("quest", { ...pending, questions: pending.questions!.map(x => ({ ...x, sent: true })) })
    failed()
    stuckTick(current())
    const timer = current().help!
    assert.equal(timer.state, "waiting")
    stuckTick(save("quest", { ...current(), help: { ...timer, until: 1 } }))
    assert.notEqual(current().state, "stuck")
    const second = failed()
    assert.equal(investigatedRepair(second)?.key, d.key)
    assert.ok(!repairExhausted(second, d))
    const firstNote = wake(second)
    assert.ok(applyWakeAnswer(p, firstNote, { fix: { do: "ask", text: "Retry the task?" } }).ok)
    assert.equal(current().help?.state, "looking")
    const note = get("message", wakeNoteId(q.id, current().help!.n))!
    assert.ok(note.text.includes(d.action))
    assert.equal(all("message").filter(m => m.asks).length, 0)
    const fix = { do: "repair", text: d.action }
    assert.equal(applyWakeAnswer(p, note, { fix }).ok, false)
    assert.equal(applyWakeAnswer(p, note, { fix: { ...fix, text: "Try anything" }, reply: d.evidence }).ok, false)
    assert.equal(current().help?.total, timer.total)
    const investigated = current()
    save("quest", { ...investigated, after: [99] })
    assert.equal(applyWakeAnswer(p, note, { fix, reply: d.evidence }).ok, false)
    save("quest", { ...investigated, questions: [{ ...question, state: "answered", answer: "Wait", by: "owner" }] })
    assert.equal(applyWakeAnswer(p, note, { fix, reply: d.evidence }).ok, false)
    assert.equal(current().questions?.[0]?.answer, "Wait")
    save("quest", investigated)
    save("project", { ...p, models: { ...BALANCED, judge: BALANCED.party } })
    assert.equal(applyWakeAnswer(p, note, { fix, reply: d.evidence }).ok, false)
    save("project", p)
    assert.ok(applyWakeAnswer(p, note, { fix, reply: d.evidence }).ok)
    assert.notEqual(current().state, "stuck")
    assert.equal(current().help?.total, timer.total + 1)
    assert.equal(current().help?.tried?.at(-1)?.key, d.key)
    assert.ok(repairExhausted(failed(), d))

    const snapshot = { p, q: current(), task: get("task", "t"), messages: all("message"), ledger: ledger.entries() }
    const child = Bun.spawnSync([process.execPath, import.meta.path, "--reload"], {
      env: { ...process.env, ICHOR_HOME: home, ICHOR_TEST: "1" },
      stdin: Buffer.from(JSON.stringify(snapshot)), stdout: "inherit", stderr: "inherit",
    })
    assert.equal(child.exitCode, 0)
  } else {
    const snapshot = JSON.parse(await Bun.stdin.text())
    for (const [key, value] of snapshot.ledger) ledger.set(key, value)
    save("project", snapshot.p)
    save("quest", snapshot.q)
    save("task", snapshot.task)
    for (const message of snapshot.messages) save("message", message)
    const p = get("project", "p")!
    const q = current()
    const d = investigatedRepair(q)
    assert.ok(d && repairExhausted(q, d))
    const note = wake(q)
    const fourth = { fix: { do: "repair", text: d.action }, reply: d.evidence }
    applyWakeAnswer(p, note, fourth)
    applyWakeAnswer(p, note, fourth)
    stuckTick(current())
    assert.equal(current().state, "stuck")
    assert.equal(current().help?.state, "asked")
    assert.deepEqual(current().help?.tried?.filter(t => t.do !== "escalate"), q.help?.tried)
    assert.equal(current().help?.tried?.filter(t => t.do === "escalate").length, 1)
    assert.equal(reserveRepair(current(), d, "agent:q:4"), false)
    const asks = all("message").filter(m => m.quest === q.id && m.asks)
    assert.equal(asks.length, 1)
    assert.ok(asks[0]!.text.includes(d.evidence))

    const next = "fetch failed: EAI_AGAIN"
    save("task", { ...get("task", "t")!, why: next })
    const distinct = save("quest", { ...q, why: next, events: [{ what: "stuck", cause: "error", why: next, at: Date.now() }],
      help: { ...q.help!, n: q.help!.n + 1, mustAsk: undefined } })
    const other = investigatedRepair(distinct)
    assert.ok(other && other.key !== d.key)
    assert.ok(!repairExhausted(distinct, other))
    assert.ok(!onQuestStuck(distinct, "error").mustAsk)
    assert.ok(onQuestStuck({ ...distinct, help: { ...q.help!, total: 6 } }, "error").mustAsk)
    const reasons = [{ key: "slow:plan", tries: 2 }]
    assert.ok(onQuestCase({ ...q, help: { ...q.help!, reasons } }, {
      what: "slow", step: "plan", key: "plan:thread", since: 1, line: "Planning",
    }).mustAsk)
    const protectedNote = wake(distinct)
    assert.ok(applyWakeAnswer(p, protectedNote, { fix: { do: "model", tier: "party", model: "unapproved/model" } }).ok)
    assert.match(current().help!.question!, /unapproved\/model/)
    assert.equal(current().state, "stuck")

    // A question already in the Inbox follows the same investigation as an incoming one.
    const prior: KeptQuestion = {
      id: "old-q1", n: 1, who: "task", task: 1, thread: "previous", server: "worker", at: 2,
      parts: [{ text: "Which source?", choices: [] }], about: "other", kind: "asked", state: "answered",
      by: "owner", answer: "Use the pinned source", sent: true,
    }
    const unrelated = { ...prior, id: "old-q2", n: 2, task: 2, answer: "Stop" }
    const prove = [{ run: "bun verify-source.ts", before: true }]
    save("task", { id: "old-t", quest: "old", n: 1, title: "Fetch", brief: "Fetch", after: [], state: "stuck",
      tries: 1, why, prove, checked: "previous checkout" })
    const old = save("quest", {
      id: "old", n: 2, project: p.id, title: "Fetch", goal: "Fetch the source", state: "stuck", round: 1, at: 1,
      why, questions: [prior, unrelated], help: { state: "asked", n: 1, question: "Retry the task?", total: 0, reasons: [] },
    })
    const chat = save("message", { id: fixChatId(old.id, 1), project: p.id, quest: old.id, at: 3,
      from: "god", asks: true, text: old.help!.question! })
    const savedFailure = diagnoseRepair(old)
    assert.ok(savedFailure)
    stuckTick(old)
    const reviewing = get("quest", old.id)!
    assert.equal(reviewing.help?.state, "looking")
    assert.equal(get("message", chat.id)?.asks, false)
    const investigation = get("message", wakeNoteId(old.id, reviewing.help!.n))!
    const files = await buildWakeFiles(p, reviewing, investigation.id, { skipRemote: true })
    const start = files.find(f => f.rel === "00-start.md")!.content
    assert.ok(start.includes(prior.answer!))
    assert.ok(!start.includes("Reply: Stop"))
    const decision = { fix: { do: "repair", text: savedFailure.action }, reply: savedFailure.evidence }
    save("quest", { ...reviewing, questions: [{ ...prior, answer: "Stop" }, unrelated] })
    assert.equal(applyWakeAnswer(p, investigation, decision).ok, false)
    assert.equal(get("task", "old-t")?.state, "stuck")
    save("quest", reviewing)
    assert.ok(applyWakeAnswer(p, investigation, decision).ok)
    const reopened = get("task", "old-t")!
    assert.equal(reopened.state, "waiting")
    assert.match(reopened.brief, /independent review/)
    assert.deepEqual(reopened.prove, prove)
    assert.equal(reopened.checked, undefined)
    assert.deepEqual(get("quest", old.id)?.questions, old.questions)
    assert.equal(get("quest", old.id)?.state, "working")
    assert.equal(get("quest", old.id)?.pushed, undefined)
    assert.equal(get("project", p.id)?.push, "ask")
    console.log("A saved question reopens only its failed task with scoped answers and fresh proof still required.")
    console.log("After reload, one evidence question, no fourth action, separate DNS failure and independent limits.")
  }
} finally {
  if (!reload) rmSync(home, { recursive: true, force: true })
}
