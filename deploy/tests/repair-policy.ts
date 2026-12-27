import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Proof, Quest, QuestHelp, Question, Run, Task } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-repair-policy-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { save } = await import("../../src/store.ts")
  const { diagnoseRepair } = await import("../../src/repair-policy.ts")
  const project = save("project", {
    id: "p", name: "Example", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  })
  const run: Run = { server: "s", thread: "first", link: "", started: 2, model: "a/b" }
  const part = { text: "Should I fix this and retry?", choices: ["Retry", "No"], recommended: "Retry" }
  const ask: Question = {
    id: "a", n: 1, state: "open", who: "task", task: 1, thread: run.thread, server: run.server,
    at: 3, kind: "asked", about: "other", parts: [part],
  }
  const base: Quest = { id: "q", project: project.id, n: 1, title: "Work", goal: "Work", state: "working", round: 1, at: 1 }
  const task: Task = { id: "t", quest: base.id, n: 1, title: "Build", brief: "Build", after: [], state: "running", tries: 1, run, why: "read ECONNRESET" }
  const fixture = (x: Partial<Question> = {}, q: Partial<Quest> = {}, t: Partial<Task> = {}) => {
    save("task", { ...task, ...t })
    const question = { ...ask, ...x }
    const saved = save("quest", { ...base, questions: [question], ...q })
    return diagnoseRepair(saved, question)
  }

  assert.equal(fixture({}, {}, { why: undefined }), undefined, "a recommendation alone proves nothing")
  const { parseAsk } = await import("../../src/ask.ts")
  for (const marker of [{ kind: "approval" }, { about: "money" }, { about: "delete" }, { about: "live" }]) {
    const nested = parseAsk({ about: "other", ask: [{ question: "Retry?", ...marker }] })!
    assert.equal(fixture(nested), undefined, JSON.stringify(marker))
  }
  const initial = fixture()
  assert.ok(initial)
  assert.match(initial.action, /once/)
  assert.ok(initial.evidence.length < 160)
  for (const why of ["connection reset by peer", "2026-12-26T03:04:05Z fetch failed: ECONNRESET", '{"code":"ECONNRESET","address":"10.0.0.1"}']) {
    const next = fixture({ id: "b", thread: "second", n: 2, at: 40 }, {}, { why, run: { ...run, started: 30, thread: "second" } })
    assert.equal(next?.key, initial.key, why)
    assert.doesNotMatch(JSON.stringify(next), /10\.0\.0\.1|second|2026/)
  }
  for (const why of ["connect ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "ECONNREFUSED"]) {
    const next = fixture({}, {}, { why })
    assert.ok(next, why)
    assert.notEqual(next.key, initial.key)
  }
  const now = { key: "proof", commit: "abc", tree: "tree", code: null, error: "fetch failed: ECONNRESET",
    files: [], ms: 10, at: 2, server: "s", last: "" }
  const proof: Proof = { id: "p", what: { run: "bun test" }, state: "bad", now }
  const checkout = { why: undefined, commit: "abc", proofs: [proof] }
  assert.equal(fixture({}, {}, checkout)?.key, initial.key)
  assert.equal(fixture({}, {}, { ...checkout, commit: "def" }), undefined)
  assert.equal(fixture({}, {}, { ...checkout, proofs: [{ ...proof, now: { ...now, code: 1 } }] }), undefined)
  assert.equal(fixture({}, {}, { ...checkout, proofs: [{ ...proof, before: now, now: undefined }] }), undefined)
  const check = fixture({ who: "check" }, {}, { run: undefined, check: run })
  assert.ok(check)
  assert.notEqual(check.key, initial.key)
  const lost = { what: "lost", who: "task", n: 1, server: "s", cause: "server", why: "The server s did not answer for three minutes.", at: 2 } as const
  assert.ok(fixture({}, { events: [lost] }, { why: undefined }))
  assert.equal(fixture({}, { events: [{ ...lost, at: 1 }] }, { why: undefined }), undefined)

  for (const text of [
    "Delete saved data", "Spend $1", "Use my API key", "Invite a member", "Release", "Change the default",
    "Switch to another model", "Enable thread schedules", "Skip the Angel", "Retry and overwrite", "Which version?",
    "Do not retry", "Try again or migrate", "Paste your password", "Retry after approval", "ETIMEDOUT. Retry?", "",
  ]) {
    assert.equal(fixture({ parts: [part, { text, choices: [] }] }), undefined, text)
    assert.equal(fixture({ parts: [{ ...part, choices: [...part.choices, text] }] }), undefined, text)
  }
  const badQuestions: Partial<Question>[] = [
    { kind: "unread" }, { kind: "approval" }, { secret: true }, { state: "answered" }, { answer: "No" },
    { parts: [] }, { parts: [{ ...part, recommended: "No" }] }, { parts: [{ ...part, recommended: "Other" }] },
    { parts: [{ ...part, multi: true }] }, { thread: "gone" }, { server: "elsewhere" }, { at: 1 }, { task: 2 },
    { correction: { text: "Stop", revision: 1, note: "Correction" } },
  ]
  for (const about of ["keys", "money", "delete", "live", "unknown"] as const) badQuestions.push({ about })
  for (const x of badQuestions) assert.equal(fixture(x), undefined, JSON.stringify(x))
  for (const why of ["error", "maybe ECONNRESET", "ECONNRESET and EAI_AGAIN", "ECONNRESET: permission denied",
    "ECONNRESET during deployment", "ECONNRESET token=abc123456", "ECONNRESET and change scope", "The agent gave no verdict."]) {
    assert.equal(fixture({}, {}, { why }), undefined, why)
  }
  const blocked: Partial<Quest>[] = [
    { project: "missing" }, { after: [2] }, { behind: [1] }, { pushed: 3 }, { broke: { at: 2, saw: [] } },
    { words: ["Do not retry"] }, { wait: { n: 1, at: 1, key: "wait", cause: "quest" } },
    { wants: { tier: "party", model: "b/c", models: [] } }, { why: "ECONNREFUSED" },
  ]
  for (const state of ["stopped", "paused", "stuck", "going", "push?", "delivered", "asking"] as const) blocked.push({ state })
  for (const q of blocked) assert.equal(fixture({}, q), undefined, JSON.stringify(q))
  for (const t of [{ after: [2] }, { run: { ...run, ended: 3 } }, { run: { ...run, toolAsked: ["a"] } }, { run: { ...run, toolAsking: true } }]) {
    assert.equal(fixture({}, {}, t), undefined)
  }
  save("project", { ...project, archived: 1 })
  assert.equal(fixture(), undefined)
  save("project", project)
  save("task", task)
  const incoming = save("quest", base)
  const draft = { ...ask, id: "q-q1", atRunCount: 1 }
  assert.equal(diagnoseRepair(incoming, draft)?.key, initial.key)
  assert.equal(diagnoseRepair(incoming, { ...draft, n: 2 }), undefined)
  assert.equal(diagnoseRepair(incoming, { ...draft, id: "old" }), undefined)
  const old = save("quest", { ...base, questions: [ask] })
  assert.ok(diagnoseRepair(old, ask))
  assert.equal(diagnoseRepair(old, { ...ask }), undefined)
  const reply: Question = { ...ask, id: "owner", by: "owner", state: "answered", answer: "Wait" }
  const concurrent = save("quest", { ...old, questions: [ask, reply] })
  assert.equal(diagnoseRepair(old, ask), undefined)
  assert.equal(diagnoseRepair(concurrent, ask), undefined)
  const correction = { text: "Stop", revision: 2, note: "Changed" }
  assert.equal(diagnoseRepair(save("quest", { ...old, questions: [ask, { ...reply, sent: true, correction }] }), ask), undefined)

  const prior = { ...reply, sent: true, answer: "No" }
  const withReply = (x: Question) => diagnoseRepair(save("quest", { ...old, questions: [ask, x] }), ask)
  assert.equal(withReply(prior), undefined)
  assert.equal(withReply({ ...prior, task: 2 })?.key, initial.key)
  assert.equal(withReply({ ...prior, answer: "Yes", correction: { ...correction, sent: true } }), undefined)
  save("task", { ...task, why: undefined })
  assert.equal(withReply({ ...prior, answer: "Yes" }), undefined, "a prior yes cannot establish a failure")

  const help: QuestHelp = { state: "asked", question: "Try once more? Yes or no.", n: 1, reasons: [], total: 0 }
  save("task", { ...task, state: "stuck", run: { ...run, ended: 3 } })
  const stuck = (h: Partial<QuestHelp>, q: Partial<Quest> = {}) =>
    diagnoseRepair(save("quest", { ...base, state: "stuck", help: { ...help, ...h }, ...q }))
  assert.equal(stuck({})?.key, initial.key)
  assert.equal(stuck({ n: 9, question: "Retry?" })?.key, initial.key)
  const fallback = { question: 'Quest 1 "Work" is stuck: something went wrong. Try once more? Yes or no.' }
  const events = [{ what: "stuck", cause: "error", why: "read ECONNRESET", at: 4 }] as const
  assert.equal(stuck(fallback, { events: [...events] })?.key, initial.key)
  assert.equal(stuck(fallback, { events: [...events], title: "Different" }), undefined)
  assert.equal(stuck(fallback, { events: [...events], after: [7] }), undefined)
  const lostRun = { ...run, ended: 3, n: 1, role: "builder" as const, state: "lost" as const, why: "read ECONNRESET" }
  save("task", { ...task, state: "stuck", run: { ...run, ended: 3 }, why: undefined })
  assert.equal(stuck({}, { agents: [lostRun] })?.key, initial.key)
  assert.equal(stuck({}, { agents: [{ ...lostRun, thread: "stale" }] }), undefined)
  save("task", { ...task, state: "stuck", run: { ...run, ended: 3 } })
  const waits: Partial<QuestHelp>[] = [
    { state: "looking", question: undefined }, { state: "waiting" }, { afterId: base.id }, { after: 2 },
    { until: Date.now() + 5000 }, { mustAsk: true }, { question: "Retry and go live?" }, { question: undefined },
    { pending: { n: 1, do: "owner", text: "No" } },
  ]
  for (const h of waits) assert.equal(stuck(h), undefined, JSON.stringify(h))
  assert.equal(stuck({}, { events: [{ at: 4, what: "stuck", cause: "live" }] }), undefined)
  save("task", { ...task, state: "done", run: undefined, why: undefined })
  const twice: QuestHelp["case"] = {
    what: "twice", step: "leader", key: "leader:3", since: 4, line: "stopped twice without a result (server, server)",
    reasons: ["read ECONNRESET", "connection reset by peer"], causes: ["server", "server"],
  }
  assert.ok(stuck({ case: twice }, { state: "planning" }))
  assert.equal(stuck({ case: twice }, { state: "planning", leader: run }), undefined)
  assert.equal(stuck({ case: { ...twice, causes: ["answer", "server"] } }, { state: "planning" }), undefined)
  console.log("Only corroborated, current repair requests yield a bounded retry with a stable incident key.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
