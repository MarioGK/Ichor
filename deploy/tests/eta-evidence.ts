import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Quest, Task } from "../../src/types.ts"

assert.ok(existsSync(join(import.meta.dir, "../eta-evidence.json")), "ETA history lacks its reviewed cutoff and evidence gaps")
const { projectHistory, questFacts, readEvidence } = await import("../eta-evidence.ts")

const captured = readEvidence()
assert.equal(captured.source, "live-ichor-api")
assert.equal(captured.cutoff, 1798234187216)
assert.equal(captured.quests.length, 64)
assert.equal(captured.tasks.length, 327)
assert.equal(captured.quests.flatMap(q => q.events ?? []).length, 3368)
assert.equal(Object.values(captured.facts).filter(f => f.finish?.kind === "unknown").length, 32)
assert.ok(Object.values(captured.facts).every(f => !f.first && f.gaps.length))
assert.ok(captured.gaps.some(g => g.includes("401")))
assert.deepEqual(captured.repairs, [
  { cause: "capacity", n: 17 }, { cause: "retry", n: 19 }, { cause: "deployment", n: 47 },
])
assert.deepEqual(readEvidence(join(import.meta.dir, "../eta-history.json")), captured)

const at = 1_790_000_000_000
const secret = "PRIVATE"
const q: Quest = {
  id: "p1-q1", project: "p1", n: 1, at, round: 1, state: "delivered", ended: at + 5000,
  title: secret, goal: secret, commit: secret, by: secret, files: ["/PRIVATE/path"],
  events: [{ at, what: "posted", why: secret, server: secret, model: secret },
    { at: at + 1, what: "waits", cause: "room" }, { at: at + 5001, what: "delivered" }],
}
const t: Task = {
  id: secret, quest: q.id, n: 1, title: secret, brief: secret, after: [], state: "done", tries: 1,
  model: secret, run: { started: at, ended: at + 6000, thread: secret, model: secret,
    server: secret, link: "https://PRIVATE/?key=PRIVATE" },
}
const older: Quest = { ...q, state: "working", ended: undefined, events: q.events!.slice(0, 1) }
const data = {
  version: 1, capturedFrom: "live-ichor-api", quests: [q, older, q, { ...q, id: "p2-q1", project: "p2" }],
  tasks: [t, t], repairs: [{ cause: "retry", n: 99 }], facts: { [q.id]: { first: secret } },
}
const clean = projectHistory(data)
assert.equal(clean.quests.length, 2)
assert.equal(clean.tasks.length, 1)
assert.equal(clean.cutoff, at + 6000)
assert.equal(clean.quests[0]?.events?.[1]?.cause, "room")
assert.deepEqual(clean.repairs, [])
assert.ok(!JSON.stringify(clean).includes(secret))
assert.throws(() => projectHistory({ ...data, quests: [q, { ...q, state: "stopped" }] }))
for (const capturedFrom of ["file", "made-up", "", secret]) {
  assert.throws(() => projectHistory({ ...data, capturedFrom }))
}
for (const bad of [{ at: 42 }, { what: secret }, { step: secret }, { cause: secret }, { n: -1 }]) {
  const malformed = { ...q, events: [{ at, what: "posted", ...bad }] } as Quest
  assert.throws(() => projectHistory({ ...data, quests: [malformed] }))
}
const dir = mkdtempSync(join(tmpdir(), "eta-evidence-"))
try {
  const path = join(dir, "forged.json")
  writeFileSync(path, JSON.stringify(data))
  assert.throws(() => readEvidence(path))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const first = { quest: q.id, at, revision: 0, wording: "Live about 12 min after your Go" }
const revised = { ...first, at: at + 1, revision: 1, wording: "Live in about 30 min, at most 1 h" }
const observed = questFacts(q, [revised, first, first])
assert.deepEqual(observed.first, { at, kind: "observed", target: "live", condition: "go", midMin: 12 })
assert.ok(observed.gaps.includes("Trigger unverified"))
assert.equal(questFacts(q, [revised]).first, undefined)
assert.equal(questFacts(q, [first, { ...revised, revision: 0 }]).first, undefined)
assert.equal(questFacts(q, [{ ...first, wording: secret }, revised]).first, undefined)
assert.equal(questFacts(q, [{ ...revised, revision: 0 }]).first?.highMin, 60)
assert.deepEqual(questFacts(q, [{ ...first, wording: "Done in at most 1 h 5 after you decide" }]).first,
  { at, kind: "observed", target: "done", condition: "decision", highMin: 65 })

const live = { quest: q.id, at: q.ended!, kind: "live" as const, ref: q.commit! }
const repository = { ...live, kind: "repository" as const }
assert.equal(questFacts(q, [], [live]).finish?.kind, "live")
assert.equal(questFacts(q, [], [repository]).finish?.kind, "repository")
assert.equal(questFacts(q, [], [live, repository]).finish?.kind, "unknown")
for (const mismatch of [{ ref: "wrong" }, { at }, { quest: "p2-q1" }]) {
  assert.equal(questFacts(q, [], [{ ...live, ...mismatch }]).finish?.kind, "unknown")
}
const report = { short: secret, text: secret, ref: secret, suggests: [] }
const result = questFacts({ ...q, report }, [], [{ ...live, kind: "report" }])
assert.equal(result.finish?.kind, "report")
assert.ok(!JSON.stringify(result).includes(secret))
console.log("ETA evidence: pinned history, privacy, revisions, original wording and delivery receipts")
