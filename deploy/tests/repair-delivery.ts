/** Exercise the single writer with real stored questions and a controlled T3 boundary. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mock } from "bun:test"
import type { AskEngineDeps, AttendTarget, EngineQuestion } from "../../src/ask-run.ts"
import type { Look } from "../../src/t3.ts"
import type { Quest, QuestionWho, Run, Task } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-repair-delivery-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
const { get, save, all } = await import("../../src/store.ts")
const { FLASH_ANGEL } = await import("../../src/model-sets.ts")
const { GOD_HOME } = await import("../../src/server-role.ts")
const t3 = { ...await import("../../src/t3.ts") }
const { diagnoseRepair } = await import("../../src/repair-policy.ts")
const { pendingRepair, repairHistory } = await import("../../src/repair-ledger.ts")
const { reviewRepairQuestions } = await import("../../src/engine/repair-questions.ts")
const { recordQuestion } = await import("../../src/ask.ts")
const text = JSON.stringify({ ask: [{ question: "Should I retry?", choices: ["Yes", "No"] }], about: "other" })
const done: Look = { state: "done", text, link: "", runCount: 7 }
let look = done
mock.module("../../src/t3.ts", () => ({ ...t3, look: async () => look }))
const { createAskRunner } = await import("../../src/ask-run.ts")
const p = save("project", {
  id: "p", name: "Repair", url: "", branch: "main", rule: "any", push: "ask", servers: [],
  models: { leader: "m", god: "m", party: "m", helper: "m", judge: FLASH_ANGEL },
})
save("server", { id: "worker", ssh: null, on: true })
save("server", { id: GOD_HOME, ssh: null, only: "gods", on: true })

let seq = 0
function fixture(who: QuestionWho = "leader", incoming = false) {
  look = done
  const id = "quest" + ++seq
  const taskId = "task" + seq
  const isTask = who === "task" || who === "check"
  const run: Run = {
    server: who === "judge" ? GOD_HOME : "worker", thread: id + "-thread", link: "", started: 1,
    model: who === "judge" ? FLASH_ANGEL : "m", branch: who === "judge" ? "ichor/q1-judge-flash-1" : "ichor/build",
  }
  const question: EngineQuestion = {
    id: id + "-q1", n: 1, at: 2, who, task: isTask ? 1 : undefined, thread: run.thread, server: run.server,
    state: "open", about: "other", kind: "asked", atRunCount: 7, atTextHash: text,
    parts: [{ text: "Should I retry?", choices: ["Yes", "No"] }],
  }
  const open = save("quest", {
    id, n: seq, project: p.id, title: "Build", goal: "Build", at: 1, round: 1, why: "ECONNRESET",
    state: isTask ? "working" : who === "judge" ? "judging" : "planning", questions: incoming ? [] : [question],
    leader: who === "leader" ? run : undefined, judge: who === "judge" ? run : undefined,
  })
  if (isTask) save("task", {
    id: taskId, quest: id, n: 1, title: "Build", brief: "Build", state: "running", tries: 1, after: [],
    run: who === "task" ? run : undefined, check: who === "check" ? run : undefined,
  })
  const diagnosis = diagnoseRepair(open, question)
  assert.ok(diagnosis, "stored transport failure should qualify")
  const q = incoming
    ? recordQuestion(open, { who, task: question.task, run, parts: question.parts, kind: "asked",
      about: "other", atRunCount: 7, atTextHash: text }).quest
    : reviewRepairQuestions(open)
  assert.equal(q.questions?.[0]?.why, "System repair pending")
  assert.ok(diagnoseRepair(q, q.questions![0]), "policy must revalidate the stored pending question")
  assert.ok(pendingRepair(q, diagnosis, `agent:${question.id}:7`), "reservation must survive closing the question for dispatch")
  const history = () => repairHistory(get("quest", id)!, diagnosis)
  const target: AttendTarget = isTask ? { who, questId: id, taskId } : { who, questId: id }
  const sent: { thread: string; body: string; answers?: boolean }[] = []
  const wakes: string[] = []
  const hooks = { beforeGuard: () => {}, count: 7, loseAck: false, result: { ...done, state: "busy" } as Look }
  const deps: AskEngineDeps<Quest, Task> = {
    patient: async () => hooks.result,
    tellRun: async (r, build, keep, opts) => {
      const payload = await build()
      const body = typeof payload === "string" ? payload : payload.text
      hooks.beforeGuard()
      if (!body || !(await opts?.guard?.(hooks.count))) return false
      sent.push({ thread: r.thread, body, answers: opts?.answers })
      if (hooks.loseAck) throw Error("lost acknowledgement")
      keep({ ...r, started: 4, seenCount: hooks.count })
      return true
    },
    fresh: q => get("quest", q.id), tasksOf: q => all("task").filter(t => t.quest === q.id),
    serverOf: r => get("server", r.server), wakeQuest: id => wakes.push(id), wakeTask: (_, id) => wakes.push(id),
    voiceTurn: async (_run, _project, _ids, format) => format(""), halt: async () => {}, settle: async () => {}, over: r => r,
    clearLook() {}, clearTaskWait() {}, branchOf: () => "ichor/build", hash: s => s, message: String, quietMs: 0,
  }
  const runner = createAskRunner(deps)
  const read = () => get("quest", id)!.questions![0]!
  return { id, q, question, history, run, sent, wakes, hooks, read, wake: isTask ? taskId : id,
    tick: () => runner.tickQuest(get("quest", id)!), attend: () => runner.attend(p, target),
    restart: () => createAskRunner(deps).attend(p, target) }
}

for (const who of ["leader", "task", "check", "judge"] as const) {
  const f = fixture(who)
  f.tick()
  assert.deepEqual(f.wakes, [f.wake])
  await Promise.all([f.attend(), f.attend()])
  f.tick()
  await f.restart()
  assert.equal(f.sent.length, 1, who)
  const sent = f.sent[0]!
  assert.equal(sent.thread, f.run.thread)
  assert(!sent.answers)
  assert.match(sent.body, /^System repair instruction from Ichor/)
  assert.match(sent.body, /Investigate the root cause first/)
  assert.match(sent.body, /ECONNRESET/)
  assert.match(sent.body, /applicable prior replies/)
  assert.match(sent.body, /independent review/)
  assert.doesNotMatch(sent.body, /Should I retry|Yes|Owner answered/)
  assert.match(f.history().join(" "), /sent/)
  assert.equal(f.read().why, "System repair dispatched")
  for (const key of ["answer", "by", "ownerAction", "sent"] as const) assert.equal(f.read()[key], undefined)
}
// A new incident goes through the same writer as the backlog. The agent's
// result still belongs to the normal step and must not complete its own task.
const incoming = fixture("task", true)
await incoming.attend()
assert.equal(incoming.sent.length, 1)
incoming.hooks.result = { ...done, runCount: 8, text: JSON.stringify({ done: true, result: "Reconnected" }) }
const result = await incoming.restart()
assert.equal(result.handled, false)
if (!result.handled) {
  assert.equal(result.look.text, incoming.hooks.result.text)
  assert.equal(result.task?.state, "running")
  assert.equal(result.q.state, "working")
}
assert.equal(incoming.sent.length, 1)

for (const progress of [{ runCount: 8 }, { state: "busy" as const }]) {
  const f = fixture()
  look = { ...done, ...progress }
  await f.restart()
  assert.equal(f.sent.length, 0)
  assert.equal(f.read().why, "System repair dispatched")
}
for (const change of ["request", "approval", "run", "count", "text", "owner", "revision", "archive", "worker excluded"] as const) {
  const f = fixture()
  f.hooks.beforeGuard = () => {
    if (change === "request") look = { ...done, state: "asks", pendingQuestionRequestIds: ["different"] }
    if (change === "approval") look = { ...done, pendingApprovalRequestIds: ["permission"] }
    if (change === "run") save("quest", { ...f.q, leader: { ...f.run, started: 5 } })
    if (change === "count") f.hooks.count++
    if (change === "text") look = { ...done, text: "another question" }
    if (change === "owner") save("quest", { ...f.q, questions: [{ ...f.question, state: "answered", by: "owner", answer: "Wait", answerRevision: 1 }] })
    if (change === "revision") save("quest", { ...f.q, questions: [{ ...f.question, state: "open", answerRevision: 1 }] })
    if (change === "worker excluded") save("project", { ...p, rule: "only", servers: ["elsewhere"] })
    if (change === "archive") save("project", { ...p, archived: Date.now() })
  }
  await f.attend()
  assert.equal(f.sent.length, 0, change)
  if (change === "owner") assert.equal(f.read().answer, "Wait")
  if (change === "revision") assert.equal(f.read().answerRevision, 1)
  if (change === "request" || change === "approval") assert.equal(f.read().state, "open")
  if (change === "archive" || change === "worker excluded") save("project", p)
}
// Task dependencies live outside the quest snapshot. Recheck them after
// composing even when the ledger and quest revision have not changed.
const blocked = fixture("task")
blocked.hooks.beforeGuard = () => {
  const task = get("task", blocked.wake)!
  save("task", { ...task, after: [99] })
}
await blocked.attend()
assert.equal(blocked.sent.length, 0)
assert.equal(blocked.read().state, "open")

const veto = fixture()
veto.hooks.beforeGuard = () => {
  const prior: EngineQuestion = { ...veto.question, id: "earlier", n: 0, thread: "earlier",
    state: "answered", by: "owner", answer: "Do not retry", sent: true }
  save("quest", { ...veto.q, questions: [...veto.q.questions!, prior] })
}
await veto.attend()
assert.equal(veto.sent.length, 0)
assert.equal(get("quest", veto.id)?.questions?.[1]?.answer, "Do not retry")

// New question IDs on the same failed step share the original incident.
const repeated = fixture()
await repeated.attend()
for (const count of [8, 9, 10]) {
  const current = get("quest", repeated.id)!
  const next = recordQuestion(current, {
    who: "leader", run: current.leader!, parts: repeated.question.parts, about: "other",
    kind: "asked", atRunCount: count, atTextHash: text,
  })
  look = { ...done, runCount: count }
  repeated.hooks.count = count
  if (count === 10) {
    assert.equal(next.question.state, "open")
    assert.equal(next.question.why, "Automatic repairs exhausted")
    assert.ok(get("message", "ask-" + next.question.id))
  }
  await repeated.restart()
}
assert.equal(repeated.sent.length, 3)
assert.equal(repeated.history().length, 3)

const lost = fixture()
lost.hooks.loseAck = true
await lost.attend()
assert.match(lost.history().join(" "), /uncertain/)
assert.equal(lost.read().state, "open")
assert.equal(lost.read().why, "System repair delivery uncertain")
assert.equal(lost.sent.length, 1)
console.log("System repair delivery covers all four slots, duplicate ticks, restart, tool requests, owner races and uncertain sends.")
