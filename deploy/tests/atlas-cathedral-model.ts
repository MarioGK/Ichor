import assert from "node:assert/strict"
import type { Finding, Proof, Quest, Run, Task } from "../../src/types.ts"

const model = "../../src/web/atlas/cathedral-model.ts"
assert.ok(await Bun.file(new URL(model, import.meta.url)).exists(), "The Atlas must provide a Cathedral review model")
const { cathedralReviews } = await import("../../src/web/atlas/cathedral-model.ts")

function quest(n: number, extra: Partial<Quest> = {}): Quest {
  return { id: `q${n}`, n, project: "home", title: "Wish", goal: "", state: "judging", round: 1, at: 1, ...extra }
}

function run(thread: string): Run {
  return { server: "beta", thread, started: 1, link: "", model: "" }
}

function task(quest: Quest, n: number, ...proofs: Proof[]): Task {
  return { id: `${quest.id}-${n}`, quest: quest.id, n, title: "Part", brief: "", after: [], state: "done", tries: 1, proofs }
}

function rows(quests: Quest[], tasks: Task[] = []) {
  return cathedralReviews("home", quests, tasks).map(r =>
    [r.quest.n, r.state, r.active, r.round, r.proven, r.total, r.pending, r.failed])
}

const ok: Proof = { id: "ok", what: { page: "/" }, state: "ok", status: 200 }
const bad: Proof = { id: "bad", what: { run: "private command" }, state: "bad", why: "private output" }
const pending: Proof = { id: "pending", what: { run: "check" }, state: "runs" }
const picture: Proof = { id: "shot", what: { picture: "Page" }, state: "ok", shot: "image" }
const first = quest(1, { hero: "same", judge: run("one") })
const second = quest(2, { hero: "same", judge: run("two") })
const citadel = quest(3)
const away = quest(4, { project: "away", judge: run("one") })
assert.deepEqual(rows([]), [])
assert.deepEqual(rows([away], [task(away, 1, bad)]), [])
const concurrent = [away, citadel, second, first, first, quest(5, { judge: run("one") })]
const parts = [task(first, 1, ok), task(first, 2, picture), task(first, 3, pending),
  { ...task(first, 4, bad), role: "scout" as const }, task(away, 1, bad), task(second, 1, bad, pending)]
const expected = [
  [2, "failed", true, 1, 0, 1, 0, 1],
  [1, "reviewing", true, 1, 1, 3, 1, 0],
  [3, "waiting", false, 1, 0, 0, 0, 0],
]
assert.deepEqual(rows(concurrent, parts), expected)
assert.deepEqual(rows([...concurrent].reverse(), parts), expected)
assert.equal(rows(Array.from({ length: 10 }, (_, i) => quest(i, { hero: "same", judge: run(String(i)) }))).length, 10)
assert.deepEqual(rows([first, quest(6, { judge: { ...run("one"), server: "gamma" } })]).map(r => r[0]), [1, 6])

const finding: Finding = { n: 1, weight: "must", open: true, rounds: [1], text: "private finding" }
const repair = quest(7, { state: "working", round: 2, findings: [finding] })
assert.deepEqual(rows([repair]), [[7, "failed", false, 2, 0, 0, 0, 0]])
assert.deepEqual(rows([{ ...repair, findings: [{ ...finding, open: false }, { ...finding, weight: "later" }] }]), [])
const retry = quest(7, { round: 2, findings: [finding], judge: run("retry") })
assert.deepEqual(rows([retry], [task(retry, 1, ok)]), [[7, "reviewing", true, 2, 1, 1, 0, 0]])
assert.deepEqual(rows([quest(8, { state: "stuck", proofs: [bad] })]), [[8, "failed", false, 1, 0, 0, 0, 0]])
// A retained failed check does not turn a delivery problem into a new Angel review.
const release = quest(11, { state: "stuck", commit: "abc1234", proofs: [bad] })
for (const cause of ["send", "live", "error"] as const) {
  const stuck = { ...release, pushed: cause === "send" ? undefined : 2, events: [{ what: "stuck" as const, cause, at: 3 }] }
  assert.deepEqual(rows([stuck]), [], `Delivery stuck on ${cause} after review`)
}
assert.deepEqual(rows([{ ...release, events: [{ what: "stuck", cause: "rounds", at: 3 }] }]),
  [[11, "failed", false, 1, 0, 0, 0, 0]])
assert.deepEqual(rows([quest(8, { state: "working", proofs: [ok], events: [{ what: "back", at: 1, cause: "fault" }] })]), [])

const asked = quest(9, {
  proofs: [ok, pending, bad],
  asked: ["ok", "pending", "missing", "bad"].map((id, of) => ({ of, what: id, there: true, saw: "", proofs: [id] })),
})
assert.deepEqual(rows([asked], [task(asked, 1, ok)]), [[9, "failed", false, 1, 1, 4, 1, 1]])
assert.deepEqual(rows([{ ...asked, asked: asked.asked!.slice(0, 1) }]), [[9, "waiting", false, 1, 1, 1, 0, 0]])
const mixed = { ...asked, judge: run("checking"), asked: [{ ...asked.asked![0]!, proofs: ["ok", "extra"] }] }
for (const extra of [bad, { ...ok, status: 503 }]) {
  assert.deepEqual(rows([{ ...mixed, proofs: [ok, { ...extra, id: "extra" }] }]), [[9, "failed", true, 1, 0, 1, 0, 1]])
}
assert.deepEqual(rows([{ ...mixed, proofs: [ok, { ...pending, id: "extra" }] }]), [[9, "reviewing", true, 1, 0, 1, 1, 0]])
assert.deepEqual(rows([{ ...mixed, proofs: [ok, bad, { ...ok, id: "extra" }] }]), [[9, "reviewing", true, 1, 1, 1, 0, 0]])
assert.deepEqual(rows([citadel], [task(citadel, 1)]), [[3, "waiting", false, 1, 0, 1, 0, 0]])
for (const review of cathedralReviews("home", [repair, second, asked], parts)) {
  assert.doesNotMatch(review.detail, /private|judge/i)
}

assert.deepEqual(rows([
  quest(10, { judge: { ...run("ended"), ended: 0 } }),
  quest(11, { judge: run("helper"), short: { judged: "commit", by: run("helper") } }),
  quest(12, { events: [{ what: "passed", n: 1, at: 1 }] }),
  quest(13, { state: "working", behind: [1] }),
  quest(14, { state: "stuck", why: "No server" }),
  quest(15, { state: "paused", before: "judging", judge: run("paused") }),
]), [])
for (const state of ["push?", "pushing", "going", "delivered", "stopped"] as const) {
  assert.deepEqual(rows([{ ...first, state, findings: [finding], proofs: [bad] }]), [])
}
console.log("Cathedral review membership, concurrent Angels, proof counts and retries passed")
