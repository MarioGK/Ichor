import assert from "node:assert/strict"
import type { Leader, Proof, Quest, Task } from "../../src/types.ts"
import { questMethod, validateMethod } from "../../src/skill-method.ts"

assert.ok(await Bun.file(new URL("../../src/hero-method.ts", import.meta.url)).exists(), "Heroes need verified methods")
const { heroMethod } = await import("../../src/hero-method.ts")
const marker = "FixtureCanary"
const hero: Leader = {
  id: marker, name: marker, project: "fixture", field: "permissions", avatar: 1, level: 20, xp: 99,
  delivered: 30, memory: [{ id: marker, text: "Expert in search", at: 1 }], skills: [], at: 1,
}
const q: Quest = {
  id: "one", hero: hero.id, project: hero.project, n: 1, round: 1, at: 1, state: "delivered",
  title: marker, goal: "Improve performance", built: "Added retries and access control.",
}
const run = { key: marker, commit: marker, tree: marker, code: 0, ms: 1, at: 1, server: marker, last: "Added search" }
const phone: Proof = { id: "p", n: 1, state: "ok", what: { run: "bun tests/phone.ts" }, now: run }
const page: Proof = { id: "s", state: "ok", what: { page: "https://fixture.invalid/search" }, status: 200 }
const picture: Proof = { id: "pic", state: "ok", what: { picture: "permissions" }, shot: marker }
const task: Task = {
  id: marker, quest: q.id, n: 1, title: "Search", brief: marker, tries: 1, after: [], state: "done",
  result: "Fixed mobile overflow. Added permissions. FixtureCanary /tmp/example token=fake user@fixture.invalid",
  proofs: [phone, picture],
}
const mobile = heroMethod(hero, [q], [task])
validateMethod(mobile.name, mobile.text)
assert.equal(mobile.name, "check-responsive-layout")
assert.match(mobile.text, /narrowest width/)
assert.match(mobile.text, /exit code/)
assert.doesNotMatch(mobile.text, /fixture|tmp\/example|token|fake|permissions|access control|retry|performance|picture|search|repair a regression/i)
assert.deepEqual(mobile, heroMethod({ ...hero, avatar: 9, level: 1, memory: [], field: "documentation" },
  [q], [{ ...task, result: "Changed responsive layout. Added cache.", proofs: [phone, page] }]))

function insufficient(quest: Quest, part: Task) {
  assert.throws(() => heroMethod(hero, [quest], [part]), /Hero with verified deliveries/)
}
for (const change of [{ hero: "another" }, { project: "another" }, { state: "working" as const }])
  insufficient({ ...q, ...change }, task)
for (const change of [
  { state: "running" as const }, { role: "scout" as const }, { quest: "other" }, { result: "Done." },
  { result: "Mobile work is unverified." }, { prove: [{ run: "missing" }] },
  { proofs: undefined }, { proofs: [picture] }, { proofs: [page] }, { proofs: [{ ...phone, n: 2 }] },
  { proofs: [{ ...phone, now: undefined }] }, { proofs: [{ ...phone, now: { ...run, code: null } }] },
  { proofs: [phone, { ...page, status: 500 }] }, { proofs: [phone, { ...page, state: "waits" as const }] },
  { proofs: [{ ...phone, what: { ...phone.what, before: true } }] },
]) insufficient(q, { ...task, ...change })
insufficient(q, JSON.parse(JSON.stringify({ ...task, proofs: [null] })))
insufficient({ ...q, proofs: [page] }, { ...task, proofs: undefined, result: "Added search." })

const wish = { of: 1, there: true, what: "Mobile layout", saw: "Checked phone layout", proofs: ["p"] }
const scoped = { ...q, asked: [wish], proofs: [phone, page] }
assert.deepEqual(heroMethod(hero, [scoped], [{ ...task, summary: "Added search." }]), mobile)
for (const change of [{ there: false }, { proofs: ["p", "missing"] }, { proofs: ["s"] }, { what: "Search" }])
  insufficient({ ...scoped, asked: [{ ...wish, ...change }] }, task)
insufficient({ ...scoped, proofs: undefined }, task)
insufficient({ ...scoped, proofs: [{ ...phone, now: { ...run, code: 1 } }, page] }, task)
assert.deepEqual(mobile, heroMethod(hero, [{ ...scoped, proofs: [{ ...phone, n: undefined }] }], []))
const mixed = { ...task, n: 2, result: "Added search.", proofs: [{ ...page, status: 404 }] }
assert.deepEqual(mobile, heroMethod(hero, [q], [mixed, task]))
insufficient(scoped, { ...task, state: "running" })

const second = { ...q, id: "two", n: 2 }
const search = { ...task, quest: second.id, result: "Added filtering.", proofs: [page] }
const both = heroMethod(hero, [q, second], [task, search])
assert.deepEqual(both, heroMethod(hero, [second, q], [search, task]))
assert.match(both.text, /page boundaries/)
assert.match(both.text, /successful response/)
assert.match(both.text, /narrowest width/)
validateMethod(both.name, both.text)
const research = { ...second, reviewOnly: true }
const review = heroMethod(hero, [research], [search])
assert.match(review.text, /report on search results/)
assert.doesNotMatch(review.text, /repairing|apply them/)
assert.deepEqual(mobile, heroMethod(hero, [research, q], [search, task]))
assert.match(questMethod(q, [{ ...task, proofs: undefined }]).text, /narrowest width/)
console.log("Hero drafts use only verified delivery topics, isolate research and preserve quest extraction.")
