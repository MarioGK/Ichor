import assert from "node:assert/strict"
import { proofLine, provenRows } from "../../src/proven.ts"
import { say } from "../../src/status.ts"
import { liveProof } from "../../src/live-proof.ts"
import type { Proof, Quest, QuestState, Task } from "../../src/types.ts"

const summary = new URL("../../src/web/game/quest/summary.ts", import.meta.url)
assert.ok(await Bun.file(summary).exists(), "Quests need a summary of the current work and proof")
const { questSummary } = await import("../../src/web/game/quest/summary.ts")

const base: Quest = { id: "mail", n: 7, project: "letters", at: 1, round: 1, state: "posted", title: "Drafts", goal: "Keep unfinished letters." }
const q = { ...base }
const task: Task = { id: "save", quest: q.id, n: 1, title: "Save the draft", brief: "", after: [], state: "waiting", tries: 0 }
const tasks: Task[] = []
const current = () => questSummary({ q, tasks, connected: true })
const all = () => Object.values(current()).join(" ")
const states: Record<QuestState, RegExp> = {
  posted: /Leader/, planning: /writing the plan/, asking: /Plan ready/, working: /In progress/,
  judging: /Angel/, pushing: /Updating the repository/, "push?": /release decision/,
  going: /live site is updating/, delivered: /^Delivered\.$/, stopped: /^Stopped\.$/,
  paused: /^Paused\.$/, stuck: /^Stuck\.$/,
}
for (const state of Object.keys(states) as QuestState[]) {
  const summary = questSummary({ q: { ...base, state }, tasks: [], connected: true })
  assert.match(summary.progress, states[state], state)
  assert.equal(summary.proof, "No checks recorded.")
  assert.doesNotMatch(Object.values(summary).join(" "), /undefined|judge|verified/i)
}

assert.equal(current().wish, "Keep unfinished letters.")
q.wish = "Save drafts."
q.goal = "Also save the subject."
q.better = [{ at: 2, text: "Include the subject.", words: "Private original words" }]
q.state = "asking"
q.plan = { summary: "Save each edit.", tests: [], assumed: [], risks: [] }
assert.equal(current().wish, "Save drafts.")
assert.equal(current().changed, "Planned · Save each edit. · Request updated · Include the subject.")
assert.equal(current().blocker, "Plan approval needed.")
assert.match(current().next, /Review the plan/)
q.state = "working"
tasks.push(task)
task.state = "running"
assert.equal(current().remaining, "Save the draft")
assert.equal(current().progress, "In progress · 0 of 1 tasks done")
assert.equal(current().blocker, "")
q.questions = [{ id: "ask", n: 1, who: "task", server: "", thread: "", at: 3, kind: "asked", about: "keys",
  parts: [{ text: "Private question", choices: [] }], state: "open", secret: true }]
assert.equal(current().blocker, "A question needs an answer.")
assert.equal(current().next, "Open the question and answer it.")
assert.doesNotMatch(all(), /Private/)
q.questions[0]!.state = "answered"
q.wait = { key: "room", n: 1, at: 4, cause: "room" }
q.why = "All servers are full."
assert.equal(current().blocker, "All servers are full.")
delete q.wait
delete q.why
q.behind = [12]
assert.match(current().blocker, /12/)
delete q.behind
task.state = "done"
task.result = "Drafts now keep the subject."
assert.match(current().changed, /^Task finished · Drafts now keep the subject/)
assert.equal(current().remaining, "")
assert.equal(current().progress, "In progress · 1 of 1 tasks done")
assert.equal(current().proof, "Proof incomplete.")
assert.doesNotMatch(all(), /servers|question|approval|verified|Delivered|Planned/)

const pass: Proof = { id: "page", state: "ok", what: { page: "/draft" }, status: 200 }
const command: Proof = { id: "save", what: { run: "Private command" }, state: "ok",
  now: { key: "save", commit: "abc", tree: "abc", code: 0, ms: 10, at: 3, server: "one", last: "Private output" } }
const picture: Proof = { id: "shot", state: "none", what: { picture: "Draft" }, shot: "private.png" }
for (const proofs of [[command], [command, pass], [picture], [command, picture], [picture, command]]) {
  const complete = proofs.includes(command) && proofs.includes(picture)
  const planned = { ...task, prove: [command.what, picture.what], proofs }
  const linked = { ...q, proofs, asked: [{ of: 1, there: true, what: "Draft", saw: "", proofs: ["save", "shot"] }] }
  for (const quest of [q, linked]) {
    assert.equal(proofLine(quest, [planned], true), complete ? "1 of 1 proven." : "0 of 1 proven.")
    assert.equal(questSummary({ q: quest, tasks: [planned], connected: true }).proof.includes("verified"), complete)
  }
}
assert.equal(provenRows(q, [{ ...task, prove: [picture.what], proofs: [picture] }])[0]?.state, "picture")
// A stored "ok" must still demonstrate the planned failure on the old version.
const comparison = { ...command.what, before: true }
const oldFailure = { ...command.now!, code: 1, last: "FAIL draft lost" }
for (const before of [undefined, command.now, { ...oldFailure, late: true }, { ...oldFailure, code: 127 }, oldFailure]) {
  const proofs = [{ ...command, what: comparison, before }]
  const planned = { ...task, prove: [comparison], proofs }
  const linked = { ...q, proofs, asked: [{ of: 1, there: true, what: "Draft", saw: "", proofs: ["save"] }] }
  for (const quest of [q, linked]) {
    assert.equal(proofLine(quest, [planned], true), before === oldFailure ? "1 of 1 proven." : "0 of 1 proven.")
    assert.equal(questSummary({ q: quest, tasks: [planned], connected: true }).proof.includes("verified"), before === oldFailure)
  }
}
assert.equal(proofLine(q, [{ ...task, prove: [comparison], proofs: [command] }], true), "0 of 1 proven.")
task.prove = [pass.what, command.what]
task.proofs = [pass]
assert.equal(current().proof, "Proof incomplete.")
task.proofs.push(command)
assert.equal(current().proof, "1 of 1 verified.")
assert.doesNotMatch(all(), /Private/)
command.now!.code = 1
assert.match(current().proof, /failed/)
command.now!.code = 0
q.state = "judging"
q.asked = [{ of: 1, there: true, what: "Draft", saw: "Private verdict", proofs: ["page", "extra"] }]
q.proofs = [pass]
assert.equal(current().proof, "Proof incomplete.")
assert.equal(proofLine(q, [], true), "0 of 1 proven.")
for (const state of ["bad", "runs", "waits", "none"] as const) {
  q.proofs = [pass, { ...pass, state, id: "extra" }]
  assert.doesNotMatch(current().proof, /verified/)
  assert.equal(proofLine(q, [], true), "0 of 1 proven.", state)
  if (state === "bad") assert.equal(current().blocker, "A check failed.")
  if (state === "runs" || state === "waits") assert.match(current().proof, /pending/)
}
for (const extra of [
  { ...pass, status: 503 },
  { ...command, now: { ...command.now!, late: true } },
  { ...command, now: { ...command.now!, code: 1 } },
]) {
  q.proofs = [pass, { ...extra, id: "extra" }]
  assert.match(current().proof, /failed/)
  assert.equal(proofLine(q, [], true), "0 of 1 proven.")
}
q.proofs = [pass, { ...command, id: "extra", what: { run: "check", exit: 1 }, now: { ...command.now!, code: 1 } }]
assert.equal(current().proof, "1 of 1 verified.")
assert.equal(proofLine(q, [], true), "1 of 1 proven.")
q.proofs = [{ id: "page", what: { picture: "Draft" }, state: "ok", shot: "private.png" }]
q.asked[0]!.proofs = ["page"]
assert.equal(current().proof, "Pictures available. · Proof incomplete.")
q.proofs = [pass]
q.asked[0]!.there = false
assert.equal(current().proof, "Proof incomplete.")
q.asked[0]!.there = true
q.asked.push({ of: 2, there: false, what: "Subject", saw: "", proofs: [] })
assert.equal(current().proof, "1 of 2 verified.")
q.asked.pop()
q.findings = [{ n: 1, weight: "must", text: "The subject disappears.", open: true, rounds: [1] }]
assert.equal(current().blocker, "Required fix · The subject disappears.")
assert.doesNotMatch(current().proof, /verified/)
q.state = "working"
task.state = "running"
task.tries = 2
assert.match(current().progress, /Retrying · 0 of 1/)
assert.match(current().next, /repeat the checks/)
assert.doesNotMatch(all(), /Task finished|Drafts now|verified/)
q.findings[0]!.open = false
assert.equal(current().blocker, "")
assert.equal(current().proof, "New checks needed.")
task.state = "done"
q.state = "push?"
q.customers = "Drafts reopen with the subject."
assert.match(current().changed, /^Prepared · Drafts reopen/)
assert.equal(current().blocker, "Release approval needed.")
assert.match(current().next, /Review the proof/)
q.proofs = [{ ...pass, state: "bad" }]
assert.equal(current().blocker, "A check failed.")
assert.doesNotMatch(current().next, /approving/)
q.proofs = [pass]
q.state = "going"
assert.doesNotMatch(all(), /approval|Delivered/)
q.state = "delivered"
q.rest = { quest: 18, what: ["Add folders"] }
assert.match(current().changed, /^Delivered · Drafts reopen/)
assert.equal(current().remaining, "Follow-up in quest 18.")
assert.equal(current().next, "Follow quest 18.")
assert.equal(current().proof, "1 of 1 verified.")
assert.equal(questSummary({ q, tasks, connected: true, status: say(q, tasks, { live: true }) }).progress, "The changes are in the repository.")
q.ended = 4
q.commit = "a".repeat(40)
const verifiedTarget = "https://example.invalid/version"
q.liveProof = liveProof(q.commit, q.ended, verifiedTarget)
assert.equal(questSummary({ q, tasks, connected: true, status: say(q, tasks, { live: verifiedTarget }) }).progress, "This quest is live.")
q.broke = { at: 5, saw: ["Private log"] }
assert.match(current().blocker, /problem was reported/)
assert.doesNotMatch(all(), /verified|Private/)
q.state = "stopped"
q.undo = { state: "taken", at: 6 }
assert.equal(current().progress, "Taken back.")
assert.doesNotMatch(all(), /verified|Drafts reopen|Follow quest|Delivered/)
delete q.undo
delete q.broke
q.joined = 20
assert.equal(current().next, "Follow quest 20.")
assert.equal(current().remaining, "")

const history: Quest = { ...base, state: "delivered", campaign: { id: "a", name: "Mail", order: 2 },
  part: { from: "a", goal: "All mail features", words: 1 }, whole: 1, wordsCut: 9,
  words: ["All mail features", "Later request"], wish: "All mail features" }
const old = (patch: Partial<Quest>) => questSummary({ q: { ...history, ...patch }, tasks: [], connected: true })
assert.equal(old({}).wish, base.goal)
assert.equal(old({ goal: "" }).wish, "Drafts")
assert.equal(old({ goal: "", title: "" }).wish, "")
assert.equal(old({ built: "A saved change" }).proof, "No checks recorded.")
const report = old({ report: { short: "Drafts expire after a week.", text: "Private details", suggests: [] } })
assert.equal(report.changed, "Report delivered. · Drafts expire after a week.")
assert.doesNotMatch(Object.values(report).join(" "), /\blive\b|repository|verified|Private/)
assert.equal(old({ state: "paused" }).next, "Resume when ready.")
assert.equal(old({ state: "stuck", why: "The site is down." }).blocker, "The site is down.")
assert.match(old({ state: "stuck", why: "It did not pass in 3 rounds. Still wrong: draft lost." }).blocker, /Angel/)
assert.equal(old({ state: "stuck", why: "Internal failure on server north.",
  events: [{ at: 3, what: "stuck", cause: "error" }] }).blocker, "Something went wrong and the quest could not continue.")
assert.equal(old({ state: "stopped", why: "Cancelled." }).blocker, "Cancelled.")

const failedCheck = { state: "stuck", proofs: [{ ...pass, state: "bad" }] } satisfies Partial<Quest>
assert.equal(old(failedCheck).next, "Open Proof to review the failed check, then choose Try again.")
assert.equal(old({ ...failedCheck, may: [] }).next, "Waiting for the owner.")
assert.doesNotMatch(old({ ...failedCheck, events: [{ at: 3, what: "stuck", cause: "send" }] }).next, /Open Proof/)

const privateQuest: Quest = { ...base, state: "working", wish: "Private wish", goal: "Private goal",
  better: q.better, questions: [{ ...q.questions[0]!, state: "open" }], why: "Private reason" }
const input: Parameters<typeof questSummary>[0] = {
  q: privateQuest, tasks: [{ ...task, result: "Private result" }], connected: true,
  status: { group: "you", needs: true, now: "Private status", you: "Private action", next: "Private step" },
  glance: { id: q.id, n: q.n, title: "", gets: "Private plan", state: "", tone: "you", now: [], left: [], done: [],
    progress: 0, stats: [], why: "Private delay", you: { text: "Private decision", moves: [] } },
}
for (const restricted of [{ ...input, guest: true }, { ...input, q: { ...privateQuest, may: [] } }]) {
  const summary = questSummary(restricted)
  assert.doesNotMatch(JSON.stringify(summary), /Private|Include the subject|answer it/)
  assert.equal(summary.next, "Waiting for the owner.")
}
assert.equal(old({ state: "asking", may: [] }).next, "Waiting for the owner.")
assert.match(old({ state: "asking", may: ["go"] }).next, /choose Start/)
const waiting = questSummary({ ...input, q: { ...privateQuest, questions: [] } })
assert.equal(waiting.blocker, "Private decision")
assert.equal(waiting.next, "Private action")
const offline = questSummary({ ...input, connected: false })
assert.match(offline.progress, /^Last known/)
assert.equal(offline.next, "Reconnect for the latest update.")
const unsafe = old({ wish: "password=veryprivate1", goal: "bun run test\nPrivate log", built: "Judge checked drafts.",
  better: [{ at: 1, text: "/home/private/file", words: "" }] })
assert.equal(unsafe.wish, "Drafts")
assert.match(unsafe.changed, /Angel/)
assert.doesNotMatch(JSON.stringify(unsafe), /private|judge|bun run/i)
assert.equal(questSummary({ q: base, tasks: [{ ...task, quest: "other" }], connected: true }).proof, "No checks recorded.")

// The saved delivery link still identifies 102. Only 111 is holding the retry.
const recovering: Quest = { ...base, n: 112, state: "stuck", why: "Internal failure on server north.",
  after: [102, 111], behind: [111], help: { state: "waiting", after: 102, afterId: "q102", n: 1, total: 1, reasons: [] } }
const saved: Task[] = [1, 2, 3, 4].map(n => ({ id: "task" + n, n, title: "Copy " + n, brief: "", tries: 1,
  quest: n === 4 ? "other" : recovering.id, after: [], state: n === 3 ? "stuck" : "done" }))
const waitCard = (patch: Partial<Quest> = {}, guest = false, connected = true) =>
  questSummary({ q: { ...recovering, ...patch }, tasks: saved, guest, connected })
const partial = waitCard()
assert.equal(partial.progress, "Waiting · 2 of 3 tasks done")
assert.equal(partial.blocker, "Waits for quest 111.")
assert.equal(partial.next, "Ichor checks again when the earlier work is done.")
assert.doesNotMatch(JSON.stringify(partial), /102|Internal|verified|Stuck\./i)
assert.equal(waitCard({ behindOwner: [111] }).next, "Review the decision on the earlier quest.")
assert.equal(waitCard({ behindStopped: [111] }).next, "Check the stopped quest.")
assert.equal(waitCard({ behindStuck: [111] }).next, "Check the blocked quest.")
assert.equal(waitCard({ behind: [] }).blocker, "Prerequisites finished. Waiting for recovery.")
assert.equal(waitCard({ behind: [] }).next, "Check what still holds up recovery.")
assert.equal(waitCard({ questions: privateQuest.questions }).blocker, "A question needs an answer.")
assert.equal(waitCard({ questions: privateQuest.questions }).next, "Open the question and answer it.")
assert.equal(waitCard({ questions: privateQuest.questions }, true).next, "Waiting for the owner.")
assert.equal(waitCard({}, false, false).next, "Reconnect for the latest update.")
for (const hidden of [waitCard({ may: [], behindOwner: [111] }), waitCard({ behindStopped: [111] }, true)]) {
  assert.doesNotMatch(JSON.stringify(hidden), /111|102|Internal|Review|Check the|answer it/)
}
assert.equal(waitCard({ help: undefined }).progress, "Stuck.")
assert.equal(waitCard({ help: { ...recovering.help!, forIchor: true } }).progress, "Stuck.")
assert.equal(waitCard({ state: "paused" }).progress, "Paused.")
console.log("Quest summaries cover all saved states, evidence, recovery and restricted views.")
