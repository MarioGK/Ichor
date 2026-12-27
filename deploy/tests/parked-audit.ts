import assert from "node:assert/strict"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import { compare, snapshot } from "../parked-audit.ts"

const saved = "a".repeat(40), pickup = "b".repeat(40), resumed = "c".repeat(40)
const secret = "do not print this"
const run = { server: "awake", thread: "first", started: 1, ended: 2, branch: "ichor/q6-1-old", model: secret, link: secret }
const next = { ...run, thread: "second", started: 3, ended: 4, branch: "ichor/q6-1-new" }
const q: Kept = {
  project: "one", id: "q", n: 6, title: secret, goal: secret, at: 1, round: 1, state: "working",
  agents: [{ ...run, n: 1, role: "builder", state: "lost" }],
  events: [{ at: 1, what: "begun", n: 1, why: secret }],
}
const other = { ...q, project: "two", id: "elsewhere" }
const task: KeptTask = {
  quest: q.id, id: "task", n: 1, title: secret, brief: secret, after: [], state: "waiting", tries: 1, run,
  parked: { thread: run.thread, branch: run.branch, snapshot: saved, said: secret },
  proofs: [{ id: "P1", what: { run: secret }, state: "ok" }],
}
const done: KeptTask = { ...task, n: 2, id: "done", parked: undefined, run: { ...run, thread: "finished" },
  state: "done", commit: saved, result: secret }
const git = {
  tip: (ref: string) => ref === "refs/remotes/origin/" + next.branch + "-parked" ? pickup : undefined,
  contains: (a: string, b: string) => (a === saved && b === pickup) || (a === pickup && b === resumed),
}
const input = [task, done, { ...task, quest: other.id, id: "foreign" }]
const untouched = structuredClone({ q, input })
const before = snapshot("one", [6], [other, q], input, git)
assert.deepEqual(before.rows.map(r => r.task), ["task", "done"])
assert.equal(before.rows[0]?.attemptCount, 1)
assert.equal(before.rows[0]?.threadCount, 1)
assert.deepEqual(snapshot("one", [6], [other, q], input, git), before)
assert.deepEqual({ q, input }, untouched)
assert.equal(JSON.stringify(before).includes(secret), false)
assert.deepEqual(snapshot("one", [6, 10], [q, { ...q, id: "again" }], input).gaps,
  ["Q6 ambiguous quest", "Q10 missing quest"])
assert.deepEqual(snapshot("one", [6], [q], []).gaps, ["Q6 missing tasks"])
assert.throws(() => compare(before, snapshot("two", [6], [other], input)))
const completed: KeptTask = { ...task, state: "done", tries: 2, parked: undefined, run: next, commit: resumed }
const later: Kept = { ...q, events: [...q.events!, { at: 4, what: "done", n: 1 }] }
const read = (t: KeptTask, quest = later, sibling = done) => snapshot("one", [6], [quest], [t, sibling], git)
const after = read(completed)
const result = compare(JSON.parse(JSON.stringify(before)), after, git)
assert.deepEqual(result[0]?.flags, ["verified resumption"])
assert.deepEqual(result[0]?.progress, ["4/done/"])
assert.deepEqual(result[1]?.flags, [])
assert.deepEqual(compare(after, after, git)[0]?.flags, [])
assert.deepEqual(compare(before, before, git)[0]?.flags, ["pickup unproven"])
assert.deepEqual(compare(before, read({ ...task, tries: 2 }, q), git)[0]?.flags, ["pickup unproven"])
assert.ok(compare(before, after)[0]?.flags.includes("unavailable ancestry"))
assert.ok(compare(before, after, { ...git, contains: () => false })[0]?.flags.includes("divergent work"))
const twice = read(completed, { ...later, agents: [...q.agents!,
  { ...next, thread: "duplicate", role: "builder", n: 1, state: "running" }] })
assert.ok(compare(before, twice, git)[0]?.flags.includes("possible duplicate execution"))
assert.ok(compare(before, read({ ...completed, proofs: [] }), git)[0]?.flags.includes("lost evidence"))
assert.ok(compare(before, read(completed, later, { ...done, result: "changed" }), git)[1]?.flags.includes("changed completed work"))
assert.ok(compare(before, snapshot("one", [6], [q], []), git)[0]?.flags.includes("lost evidence"))
const held = read({ ...task, after: [2] }, q, { ...done, state: "running" })
assert.deepEqual(held.rows[0]?.dependencies, [2])
assert.ok(compare(before, held, git)[0]?.flags.includes("dependency hold"))
const missing = { ...task, parked: { thread: run.thread, branch: run.branch } }
assert.equal(read(missing).rows[0]?.evidence, "missing saved commit")
assert.equal(snapshot("one", [6], [q], [missing]).rows[0]?.evidence, "unavailable saved commit")
assert.ok(compare(read(missing), after, git)[0]?.flags.includes("unverified source"))
assert.equal(read({ ...task, parked: { thread: run.thread, branch: "wrong" } }).rows[0]?.evidence, "ambiguous")
const pending = read({ ...task, workerStart: { server: next.server, model: secret, title: secret, key: secret,
  token: secret, phase: "submit", branch: next.branch, base: "origin/" + next.branch + "-parked", had: 0 } }, q)
assert.equal(JSON.stringify(pending).includes(secret), false)
assert.ok(compare(before, pending, git)[0]?.flags.includes("launch hold"))
assert.deepEqual(compare(pending, after, git)[0]?.flags, ["verified resumption"])
console.log("Saved-work audit: scoped, read-only, repeated, held, missing, conflicting, duplicate and resumed fixtures passed")
