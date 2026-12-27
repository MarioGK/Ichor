/** Replay missing Flash verdicts and timed-out builder questions through the real recovery ticks. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import type { QuestHelp, Run } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "technical-recovery-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get, all } = await import("../../src/store.ts")
  const { applyWakeAnswer, fixChatId, stuckTick, slowWatchTick, wakeNoteId, onQuestStuck, stuckHelp, slowHelp } = await import("../../src/stuck.ts")
  stuckHelp.on = slowHelp.on = true
  const p = save("project", { id: "a", name: "App", url: home, branch: "main", push: "ask", servers: [], rule: "any",
    models: { party: "worker", helper: "helper", judge: FLASH_ANGEL, leader: "leader", god: "god" } })
  const at = Date.now() - 3000
  const failure = "The Angel gave no verdict with proof: The agent failed."
  const review = "Flash has failed six times without an Angel verdict. Should Quest 7 remain on hold until the Flash review failure is diagnosed and fixed, or retry Flash later?"
  const twice = "Should Quest 20 remain on hold until Quest 49’s Flash review fix is verified, then retry the mandatory Angel review with the existing work preserved?"
  const worker = "Can you confirm whether Q45 task 8’s original Helium worker on a37-f57684 has terminated and any edits or queued follow-ups are preserved? Its last recorded…"
  const run = (n: number): Run => ({ thread: "thread-" + n, server: "beta-gods", started: at - 100, ended: at, model: FLASH_ANGEL, link: "" })
  const current = (q: Kept) => get("quest", q.id)! as Kept
  const make = (n: number, question: string, patch: Partial<Kept> = {}) => {
    const help: QuestHelp = { state: "asked", question, n: 3, total: 0, reasons: [] }
    const commit = "a".repeat(64)
    const q = save("quest", { id: "q" + n, n, title: "Changes", goal: "Fix", project: p.id, state: "stuck", at,
      why: failure, help, round: 2, commit, provedCommit: commit, judge: run(n), ...patch } as Kept) as Kept
    if (q.help?.state === "asked") save("message", { id: fixChatId(q.id, 3), at, project: q.project, from: "god", quest: q.id, asks: true, text: question })
    return q
  }
  function context(q: Kept, status: string) {
    const chat = get("message", fixChatId(q.id, 3))!
    save("message", { ...chat, text: status + "\n" + chat.text })
  }
  const check = (q: Kept) => {
    const next = current(q)
    assert.equal(next.state, "judging")
    assert.equal(next.provedCommit, q.commit)
    assert(!next.judge && !next.passed && !next.help?.case && !next.help?.question)
    assert.equal(next.help?.total, 1)
    assert(!get("message", fixChatId(q.id, 3))?.asks)
  }
  const seven = make(7, review)
  context(seven, "Quest 7’s Angel failed three more times, bringing the total to six. No specific cause was reported.")
  stuckTick(seven)
  stuckTick(seven)
  check(seven)
  const twenty = make(20, twice, { state: "judging", judge: undefined, tries: 2, looked: ["judge:twice"],
    help: { state: "asked", question: twice, n: 3, total: 0, reasons: [], case: {
      what: "twice", step: "judge", since: at, line: failure, key: "judge:twice", run: run(20),
      causes: ["answer", "answer"], reasons: [failure, failure],
    } } })
  context(twenty, "Flash has failed five times without returning a verdict, including twice in the latest review.")
  slowWatchTick(() => {})
  check(twenty)
  assert.equal(current(twenty).tries, 2)
  console.log("Both stored Flash questions returned to mandatory review once with the checked commit intact")

  function mixed(n: number, extra = "") {
    const question = `Should Q${n} resume Flash review with the recovered finding that repair tasks resend old audio, after Beta’s workspace preparation recovers?`
    const q = make(n, question, { state: "judging", judge: undefined, tries: 2, looked: ["judge:twice"],
      help: { state: "asked", question, n: 3, total: 0, reasons: [], case: {
        what: "twice", step: "judge", since: at, line: failure, key: "judge:twice", run: run(n),
        causes: ["server", "answer"], reasons: ["Server did not answer.", failure],
      } } })
    const chat = get("message", fixChatId(q.id, 3))!
    save("message", { ...chat, text: `Quest ${n}: The first Angel returned a late, valid finding that Ichor missed. The second failed during Git fetch.
I confirmed the audio regression at aaaaaaaaa. Should Q${n} resume Flash review with that finding once Beta recovers?${extra}` })
    return q
  }
  const recovered = mixed(4), purchase = mixed(40, " Approve a purchase?")
  const reset = mixed(41)
  const since = reset.help!.case!.since
  save("quest", { ...reset, provedCommit: undefined, tested: undefined,
    why: "The Angel needs current TypeScript proof and a fresh review.",
    events: [{ at: since, what: "lost", who: "judge", cause: "answer", why: failure }] } as Kept)
  slowWatchTick(() => {})
  assert.equal(current(reset).help?.question, undefined)
  assert.equal(current(reset).provedCommit, undefined)
  assert.equal(current(reset).state, "judging")
  assert(!get("message", fixChatId(reset.id, 3))?.asks)
  check(recovered)
  assert.equal(current(purchase).help?.state, "asked")
  console.log("An interrupted server followed by a failed review resumed. A separate approval stayed open.")

  function timeout(n: number, task: number, question: string) {
    const q = make(n, question, { judge: undefined, why: "Not done in time for the second time.",
      events: [{ at, what: "stuck", cause: "plans" }] })
    const t = save("task", { id: q.id + "-timed", n: task, quest: q.id, title: "Editor", brief: "Edit", role: "builder",
      state: "stuck", tries: 1, after: [], why: "Not done in time.",
      run: { ...run(n), model: "worker", server: "a37-f57684", branch: "ichor/q" + n + "-" + task + "-try" } })
    const sibling = save("task", { ...t, id: q.id + "-done", n: task + 1, state: "done", run: undefined, commit: q.commit })
    return { q, t, sibling }
  }
  const { spent, atLimit } = await import("../../src/models.ts")
  spent("codex/unrelated", "retry in 5 minutes")
  for (const { q, t, sibling } of [
    timeout(45, 8, worker),
    timeout(50, 5, "Can the original worker on a37-f57684 be confirmed terminal, with any unsaved edits preserved, before resuming only task 5? Quest 79 already covers the…"),
  ]) {
    context(q, q.n === 45 ? "Quest 45: Eight of nine tasks are saved. Task 8 timed out without a pushed branch, and its worker still reported busy."
      : "Quest 50: Four tasks are saved. Task 5 timed out during a confirmed Helium quota retry, with no pushed branch and its worker still marked busy.")
    stuckTick(q)
    assert(atLimit("codex/unrelated"), "automatic retry lost unrelated quota")
    const queued = get("task", t.id)! as KeptTask
    assert.equal(current(q).state, "working")
    assert.equal(queued.state, "waiting")
    assert.equal(queued.run?.thread, t.run?.thread)
    assert.equal(queued.parked?.thread, t.run!.thread)
    assert.equal(queued.parked?.branch, t.run!.branch)
    assert.equal(queued.parked?.from, t.run!.server)
    assert.equal(queued.parked?.verifyTerminal, true)
    assert.deepEqual(get("task", sibling.id), sibling)
    assert(!get("message", fixChatId(q.id, 3))?.asks)
  }
  console.log("Only the timed-out task was queued, retaining its original worker, branch and finished siblings")

  const looking: QuestHelp = { n: 3, state: "looking", total: 0, reasons: [] }
  function ask(q: Kept, text: string) {
    const wake = save("message", { id: wakeNoteId(q.id, 3), at, project: q.project, from: "you", text: "wake",
      note: "open", wake: { quest: q.id, n: 3 } })
    assert(applyWakeAnswer(p, wake, { fix: { do: "ask", text } }).ok)
    assert.equal(get("message", wake.id)?.note, "done")
  }
  const noRoom = 'Quest 29 "Changes" is stuck; the God could not look: No server has room for the God right now. Try once more? Yes or no.'
  const delayed = make(29, noRoom, { judge: undefined, why: "It did not pass in 7 rounds.", left: { findings: [5], tested: true },
    findings: [{ n: 5, text: "Command failed", open: true, weight: "must", rounds: [7] }],
    events: [{ at, what: "stuck", cause: "rounds" }] })
  save("task", { id: "done29", n: 1, quest: delayed.id, title: "Completed", role: "builder", state: "done", brief: "test", after: [], tries: 1 })
  stuckTick(delayed)
  stuckTick(delayed)
  assert.equal(current(delayed).state, "working")
  assert.equal(all("task").filter(t => t.quest === delayed.id && t.role === "repair").length, 1)
  assert(!get("message", fixChatId(delayed.id, 3))?.asks)
  const direct = make(21, "", { help: looking })
  stuckTick(direct)
  check(direct)
  assert(!get("message", wakeNoteId(direct.id, 3)))
  console.log("A full server triggered one proof repair. A failed Flash review resumed before asking the God")
  const fresh = make(8, "", { help: looking })
  ask(fresh, "Should we retry Flash or wait for the Angel verdict fix?")
  check(fresh)
  assert.equal(get("message", fixChatId(fresh.id, 3)), undefined)
  const approval = make(24, "", { help: looking })
  const note = save("message", { id: wakeNoteId(approval.id, 3), at, project: p.id, from: "you", text: "wake",
    note: "open", wake: { quest: approval.id, n: 3 } })
  assert(applyWakeAnswer(p, note, { fix: { do: "ask", text: "Retry Flash now?" }, reply: "Authorize the purchase?" }).ok)
  stuckTick(current(approval))
  assert.equal(current(approval).help?.state, "asked")
  const capped = make(32, "", { help: { ...looking, total: 6 } })
  const cappedNote = save("message", { ...note, id: wakeNoteId(capped.id, 3), wake: { quest: capped.id, n: 3 } })
  assert(!applyWakeAnswer(p, cappedNote, { fix: { do: "repair", text: "Run tests" } }).ok)
  assert.equal(current(capped).help?.total, 6)
  const capQuestion = noRoom.replace("29", "33")
  const protect = make(9, "", { help: looking })
  ask(protect, "Should we retry Flash or approve a paid model for the Angel review?")
  assert.equal(current(protect).help?.state, "asked")
  const exhausted = make(10, review, { flashFailures: { commit: seven.commit, count: 3, images: 0, stop: "No verdict" } })
  assert.equal(onQuestStuck(exhausted, "answer").mustAsk, true)
  const answered = make(13, review)
  save("message", { id: "reply", at: Date.now(), project: p.id, from: "you", text: "Pause", projectAnswerTo: fixChatId(answered.id, 3) })
  const ambiguous = timeout(55, 8, worker)
  save("task", { ...ambiguous.t, id: "second", n: 10 })
  for (const q of [exhausted, current(protect), answered, ambiguous.q,
    make(11, review, { help: { ...looking, state: "asked", question: review, total: 6 } }),
    make(12, review, { judge: { ...run(12), ended: undefined } }),
    make(14, review, { pushed: at }), make(15, review, { why: "Merge failed" }),
    make(16, review, { help: { ...looking, state: "asked", question: review, reasons: [{ key: "answer", tries: 2 }] } }),
    make(25, "Retry Flash now? This requires a $500 purchase."),
    make(26, "Send me your backup. Retry Flash now?"),
    make(33, capQuestion, { help: { ...looking, state: "asked", question: capQuestion, total: 6 } }),
    make(18, review + " Please approve the release."), make(19, review + " Delete the old work?"),
    make(17, review, { judge: { ...run(17), model: "other" } }),
  ]) {
    stuckTick(q)
    assert.equal(current(q).help?.state, "asked", q.id)
    assert(get("message", fixChatId(q.id, 3))?.asks, q.id)
  }
  assert.equal(all("task").filter(t => t.state === "waiting" && t.role === "builder").length, 2)
  console.log("New technical asks avoided alerts. Approval, reply, budget, active worker and ambiguous task guards passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
