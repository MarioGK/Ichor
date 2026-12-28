import assert from "node:assert/strict"
import { provenRows } from "../../src/proven.ts"
import type { Proof, Quest } from "../../src/types.ts"

// On the comparison checkout, exercise the original Proof view against the same assertions.
const wishProofRows = await Bun.file(new URL("../../src/wish-proof.ts", import.meta.url)).exists()
  ? (await import("../../src/wish-proof.ts")).wishProofRows
  : (q: Quest) => provenRows(q, [])

const first = "Show 🌍 on the map."
const second = "Save  my draft."
const third = "Export a copy."
const text = [first, second, third].join(" ")
const photo: Proof = { id: "P1", what: { picture: "Map" }, state: "none", shot: "map.png" }
const run: Proof = {
  id: "P2", what: { run: "bun draft.ts" }, state: "ok",
  now: { key: "draft", commit: "head", tree: "tree", code: 0, ms: 10, at: 1, server: "local", last: "draft restored" },
}
const other: Proof = { ...run, id: "P3", what: { run: "bun unrelated.ts" } }
const link = (s: string, ...proofs: string[]) => ({ start: text.indexOf(s), end: text.indexOf(s) + s.length, proofs })
const links = [link(first, "P1"), link(second, "P2")]
const asked = { of: 2, what: "A summary", there: true, saw: "All passed", proofs: ["P3"], promises: links }
const quest: Quest = {
  id: "q", n: 1, project: "test", goal: "Generated plan", title: "Map", state: "delivered", at: 1,
  round: 1, merges: 0, events: [{ what: "passed", at: 2 }, { what: "delivered", at: 3 }],
  words: [`  ${text}  `], asked: [asked], proofs: [photo, run, other],
}
const rows = (patch: Partial<Quest> = {}) => wishProofRows({ ...quest, ...patch })
const actual = rows()
assert.deepEqual(actual.map(r => [r.what, r.state, r.proofs.map(p => p.id)]), [
  [first, "picture", ["P1"]], [second, "proven", ["P2"]], [third, "not", []],
])
assert.equal(actual[0]!.proofs[0], photo)
assert.equal(actual[1]!.proofs[0], run)
assert.ok(actual[2]!.why)
assert.equal(provenRows(quest, [])[0]!.state, "proven")
assert.equal(new Set(actual.map(r => r.key)).size, 3)
assert.deepEqual(rows({ asked: undefined }).map(r => r.key), actual.map(r => r.key))

const mapped = (...promises: typeof links) => {
  const entry = { ...asked, promises }
  return rows({ asked: [entry] })
}
assert.deepEqual(mapped(link(second, "P2")).map(r => r.state), ["not", "proven", "not"])
assert.deepEqual(mapped(link(text, "P2")).map(r => r.state), ["not", "not", "not"])
assert.deepEqual(mapped(link(first, "P1"), link(first, "P2"))[0]!.proofs, [])
assert.equal(mapped(link(first, "P2", "gone"))[0]!.state, "not")
assert.equal(mapped(link(first, "P2", "P1"))[0]!.state, "proven")
assert.equal(mapped({ start: -1, end: 4, proofs: ["P2"] })[0]!.state, "not")
assert.equal(rows({ asked: [asked, asked] })[0]!.state, "not")
assert.equal(rows({ asked: [{ ...asked, there: false }] })[1]!.state, "not")
assert.deepEqual(rows({ proofs: [photo, run, run] })[1]!.proofs, [])
assert.equal(rows({ proofs: [{ ...photo, shot: undefined }] })[0]!.state, "not")
for (const state of ["bad", "runs", "waits", "ok"] as const) {
  const entry = { ...asked, promises: [link(first, "P1", "P2")] }
  const row = rows({ asked: [entry], proofs: [photo, { ...run, state, now: undefined }] })[0]!
  assert.equal(row.state, "not")
  assert.ok(row.why)
}

const partial = mapped(link("Save", "P2"))
assert.deepEqual(partial.map(r => r.what), [first, "Save", "my draft.", third])
assert.deepEqual(partial.map(r => r.state), ["not", "proven", "not", "not"])
assert.deepEqual(rows({ words: ["1. Show a map.\n2. Save my draft; export a copy"], asked: [] }).map(r => r.what),
  ["Show a map.", "Save my draft", "export a copy"])
const legacy = { of: 2, what: second, there: true, saw: "", proofs: ["P2"] }
assert.equal(rows({ words: [second], asked: [legacy] })[0]!.state, "proven")
assert.equal(rows({ words: [first], asked: [legacy] })[0]!.state, "not")
assert.ok(rows({ asked: [{ ...legacy, what: text }] }).every(r => !r.proofs.length))
const amendments = rows({ words: ["", second, third], asked: [legacy] })
assert.deepEqual(amendments.map(r => r.state), ["proven", "not"])
assert.match(amendments[1]!.what, /Amendment.*Export a copy/)
assert.match(rows({ wordsCut: 1 })[0]!.what, /unavailable/)
for (const words of [undefined, [], ["Something was added"]]) {
  const restricted = rows({ words, proofs: undefined })
  assert.ok(restricted.length && restricted.every(r => r.state === "not" && !r.proofs.length))
  assert.doesNotMatch(JSON.stringify(restricted), /A summary|All passed|Generated plan|map.png/)
}
for (const scope of [{ whole: 1 }, { part: { from: "root", goal: "Shared", words: 1 } }]) {
  const scoped = rows({ ...scope, words: ["Shared", second], asked: [legacy] })
  assert.doesNotMatch(JSON.stringify(scoped), /Shared/)
  assert.equal(scoped.at(-1)!.state, "proven")
}
console.log("Owner clauses keep their picture, verified run and missing proof through delivery.")
