import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { EtaBoundary, EtaReceipt } from "../../src/eta-release.ts"
import type { FirstEta } from "../../src/first-eta.ts"
import type { Quest, Task } from "../../src/types.ts"
import { auditRows } from "../eta-outcomes.ts"
import type { RealInput } from "../eta-real.ts"
import { fakeTs } from "../fake-ts.ts"

assert.ok(await Bun.file(join(import.meta.dir, "../eta-real.ts")).exists(), "The audit needs a reader for real ETA observations")
const { collectReal, readReal } = await import("../eta-real.ts")

const at = 1_790_000_000_000
const end = at + 600_000
const secret = "PRIVATE"
const q: Quest = {
  id: "PRIVATE1", project: "PRIVATEa", n: 1, title: secret, goal: secret, state: "working", at, round: 1,
  events: [{ at, what: "posted", why: secret }, { at: at + 1, what: "planned" },
    { at: at + 2, what: "go" }, { at: at + 4, what: "answered" },
    { at: at + 5, what: "go" }, { at: at + 6, what: "begun", n: 1, model: secret, server: secret }],
}
const t: Task = { id: secret, quest: q.id, n: 1, title: secret, brief: secret, after: [], state: "done", tries: 8 }
const done: Quest = { ...q, state: "delivered", commit: secret, pushed: end - 10, ended: end,
  events: [...q.events!, { at: end - 20, what: "done", n: 1 }, { at: end, what: "delivered" }] }
const first: FirstEta = { quest: q.id, at: at + 3, start: "go", target: "live", middleMin: 2,
  upperMin: 3, source: "page", version: "eta-2:kept" }
const receipt: EtaReceipt = { quest: q.id, at: end, kind: "live", ref: secret }
const release: EtaBoundary = { version: "eta-2", at, ref: secret }
const other: Quest = { ...q, id: "PRIVATE2", project: "PRIVATEb" }
const early = collectReal([q], [t], [first], [], [release], end - 30)
assert.deepEqual(collectReal([done, q, done], [t, t], [first, first, { ...first, at: end }],
  [receipt], [release, release, { ...release, at: end }], end - 30), early)
assert.deepEqual(collectReal([done], [t], [first], [receipt], [release], end - 30), early)
assert.equal(early.evidence.tasks[0]?.state, "running")
assert.equal(early.evidence.tasks[0]?.quest, early.evidence.quests[0]?.id)
const open = auditRows(early.evidence)[0]!
assert.equal(open.startAt, at + 5)
assert.equal(open.midOverdue && open.highOverdue, true)
assert.equal(open.outcome, "unfinished")
assert.equal(early.versions[open.id], first.version)
assert.equal(early.boundaries.length, 1)
const full = collectReal([q, done, other, done], [t], [first], [receipt, receipt], [release], end)
assert.deepEqual(full, collectReal([done, other, q], [t], [first], [receipt], [release], end))
assert.equal(full.evidence.quests.length, 2)
assert.equal(new Set(full.evidence.quests.map(x => x.project)).size, 2)
assert.equal(Object.keys(full.versions).length, 1)
assert.equal(full.evidence.facts[open.id]?.finish?.kind, "live")
assert.equal(auditRows(full.evidence).filter(r => r.outcome === "completed").length, 1)
assert.ok(full.evidence.gaps.some(g => g === "Missing or conflicting first observations (1)"))
assert.doesNotMatch(JSON.stringify([early, full]), /PRIVATE|first_eta|https?:/)
const repository: EtaReceipt = { ...receipt, kind: "repository" }
function row(receipts: EtaReceipt[], quest = done, seen = first, cutoff = end) {
  return auditRows(collectReal([quest], [], [seen], receipts, [], cutoff).evidence)[0]!
}
assert.equal(row([repository]).outcome, "mismatch")
assert.equal(row([receipt, repository]).outcome, "unverified")
assert.equal(row([{ ...receipt, ref: "wrong" }, { ...receipt, at: end - 1 }]).outcome, "unverified")
assert.equal(row([], done, first, at + 4).outcome, "pending")
assert.equal(row([], done, { ...first, start: "shown" }).startAt, first.at)
const conflict = collectReal([done], [], [first, { ...first, upperMin: 99 }], [receipt], [], end)
assert.equal(conflict.evidence.facts[open.id]?.first, undefined)
assert.deepEqual(conflict.versions, {})
const stopped: Quest = { ...done, state: "stopped" }
const ambiguous = collectReal([done, stopped], [], [first], [receipt], [], end)
assert.deepEqual(ambiguous, collectReal([stopped, done], [], [first], [receipt], [], end))
assert.equal(ambiguous.evidence.quests.length, 0)
assert.match(ambiguous.evidence.gaps.join(), /conflicting/)

const decision: FirstEta = { ...first, start: "decision", middleMin: undefined }
const asked: Quest = { ...q, questions: [{ id: secret, n: 1, thread: secret, server: secret, who: "leader",
  at: at + 1, parts: [], kind: "asked", about: "other", state: "answered", by: "owner", ended: at + 9 }],
  events: [...q.events!, { at: at + 7, what: "on" }, { at: at + 8, what: "answered", who: "task" },
    { at: at + 9, what: "answered", who: "leader", why: secret }] }
assert.equal(row([], asked, decision, at + 8).outcome, "pending")
assert.equal(row([], asked, decision).startAt, at + 9)
assert.equal(row([], asked, decision).midDueAt, undefined)
assert.equal(row([], { ...asked, questions: [{ ...asked.questions![0]!, by: "god" }] }, decision).outcome, "pending")
const approved: Quest = { ...q, events: [{ at: at + 1, what: "passed" }, { at: at + 6, what: "pushing" }] }
assert.equal(row([], approved, decision).startAt, at + 6)
assert.equal(row([], { ...done, report: { short: secret, text: secret, suggests: [] } }).finish, "report")
assert.equal(row([], { ...done, proofs: [{ id: secret, what: { page: "/" }, state: "ok", status: 200 }] }).finish, "live")
assert.equal(row([], { ...done, proofs: [{ id: secret, what: { page: "/" }, state: "none",
  why: "The workspace has no live address." }] }).finish, "repository")
assert.equal(row([]).finish, "unknown")

// Only children with an explicit loopback store may read persistent records.
if (process.argv[2] === "read") {
  assert.match(process.env.TS_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
  const capture = await readReal(end)
  assert.deepEqual(await readReal(end), capture)
  await Bun.write(Bun.stdout, JSON.stringify(capture))
  process.exit(0)
}
const home = mkdtempSync(join(tmpdir(), "ichor-eta-real-"))
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, TS_KEY: "" })
delete process.env.TS_KEY_FILE
const ts = fakeTs({ trackMutations: true })
async function restart(): Promise<RealInput> {
  const child = Bun.spawn([process.execPath, import.meta.path, "read"], {
    env: { ...ts.env, HOME: home, ICHOR_HOME: home, PATH: process.env.PATH }, stdout: "pipe", stderr: "inherit",
  })
  const json = await new Response(child.stdout).text()
  assert.equal(await child.exited, 0)
  assert.doesNotMatch(json, /PRIVATE|fake-ts-key/)
  return JSON.parse(json)
}
try {
  await assert.rejects(readReal(end), /unavailable/)
  assert.deepEqual((await restart()).evidence.quests, [])
  for (let i = 0; i < 501; i++) {
    ts.seed("quest", { ...q, id: "padding" + i, n: i + 2, events: [] })
    ts.seedPrivate("padding", "p" + i, { text: secret })
  }
  ts.seed("quest", q)
  ts.seed("quest", other)
  ts.seed("task", t)
  ts.seedPrivate("first_eta", q.id, first)
  ts.seedPrivate("first_eta", other.id, { ...first, quest: other.id })
  ts.seedPrivate("deleted_quests", other.id, { project: other.project, n: other.n })
  const before = await restart()
  assert.equal(before.evidence.quests.length, 502)
  assert.deepEqual(before.versions, early.versions)
  assert.equal(before.evidence.facts[open.id]?.finish, undefined)
  ts.seed("project", { id: q.project, tried: { commit: secret, at: end - 1, how: "browser",
    checks: [{ what: "page", ok: true, saw: secret }] } })
  ts.seed("quest", done)
  const after = await restart()
  assert.deepEqual(await restart(), after)
  assert.deepEqual(after.versions, before.versions)
  assert.equal(after.evidence.facts[open.id]?.finish?.kind, "live")
  assert.equal(Object.values(after.evidence.facts).filter(f => f.finish).length, 1)
  assert.deepEqual(ts.mutations(), [])
  console.log("ETA cutoff, conflicts, conditions, receipts, pagination, deletion, restart and refresh passed.")
} finally {
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
