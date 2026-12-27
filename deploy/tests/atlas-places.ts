import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { mergePlaces, proposePlaces } from "../../src/city-places.ts"
import type { Leader, Project } from "../../src/types.ts"
import { remember, worldModel, type SlotMemory } from "../../src/web/atlas/cities.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { counts } from "../../src/web/counts.ts"
import { NOW } from "../made-up.ts"
import { madeUpWorld } from "../made-up-worlds.ts"

const { project, leaders, tasks } = madeUpWorld({ cities: 7, quests: 0 })

function browser(project: Project, leaders: Leader[], cache?: SlotMemory) {
  const memory = project.places ?? cache
  // Place tests vary the crew. Give each current field real work without creating
  // unrelated settlements for the Leaders absent from this particular snapshot.
  const quests = leaders.filter(l => !l.archived && l.project === project.id).map((l, i) => ({
    id: `place-${l.id}`, n: i + 1, project: project.id, hero: l.id, title: l.field, goal: "",
    state: "posted" as const, round: 1, at: NOW,
  }))
  const input = { quests, tasks, leaders, messages: [], now: NOW }
  const scope = counts({ ...input, projects: [project] }).forProject(project.id)
  const model = atlasModel({ ...input, project, sending: [] })
  const world = worldModel({ ...input, project, scope, model, memory })
  const slots = Object.fromEntries(world.cities.map(c => [c.key, c.slot]))
  const next = remember(world, memory)
  return { slots, next, proposal: proposePlaces(project, next, leaders) }
}

const original = browser(project, leaders)
assert.equal(Object.keys(original.slots).length, 7)
const removed = leaders[5]!
const early = { ...removed, id: "early", field: "Storage", at: leaders[0]!.at - 1 }
const changed = [...leaders.filter(l => l !== removed), early]
const stale = browser(project, changed, original.next)
const empty = browser(project, changed)
const keys = Object.keys(empty.slots)
assert.equal(keys.length, 7)
const differences = keys.filter(key => empty.slots[key] !== stale.slots[key])
console.log("Browser only", { empty: empty.slots, stale: stale.slots, differences })
assert.equal(differences.length, 6)

const known = mergePlaces(project, leaders, original.proposal)
assert.deepEqual(known, original.next)
const shared = { ...project, places: known }
const pending = browser(shared, changed, empty.next)
assert.deepEqual(pending.proposal, { storage: pending.next.storage })
const places = mergePlaces(shared, changed, pending.proposal)
const saved = { ...project, places }
const fresh = browser(saved, changed)
const returning = browser(saved, changed, original.next)
console.log("Shared", { empty: fresh.slots, stale: returning.slots, proposal: fresh.proposal })
assert.deepEqual(fresh.slots, returning.slots)
assert.deepEqual(fresh.slots, stale.slots)
assert.deepEqual(browser(saved, changed, empty.next).slots, fresh.slots)
assert.equal(fresh.proposal, undefined)
assert.equal(returning.proposal, undefined)
for (const [key, slot] of Object.entries(original.slots)) {
  assert.equal(places[key]!.slot, slot)
  if (key !== "conversations") assert.equal(fresh.slots[key], slot)
}
const back = browser(saved, [...changed, removed])
assert.equal(back.slots.conversations, original.slots.conversations)
assert.equal(new Set(Object.values(back.slots)).size, 8)
console.log("Returned", back.slots)

for (const [first, second] of [[stale, empty], [empty, stale]] as const) {
  const winner = mergePlaces(project, changed, first.proposal)
  assert.equal(Object.hasOwn(winner, "conversations"), false)
  const again = mergePlaces({ ...project, places: winner }, changed, second.proposal)
  assert.strictEqual(again, winner)
  const actual = browser({ ...project, places: again }, changed, second.next)
  assert.deepEqual(actual.slots, first.slots)
  console.log("First proposal kept", actual.slots)
}

const renamed = { ...removed, field: "  Team\t  CHAT " }
const rename = { " Team  Chat ": { founder: renamed.id, slot: 99 }, storage: { founder: early.id, slot: 5 } }
const before = structuredClone({ known, rename })
const moved = mergePlaces(shared, [...changed, renamed], rename)
assert.deepEqual({ known, rename }, before)
assert.deepEqual(moved["team chat"], known.conversations)
assert.equal(Object.hasOwn(moved, "conversations"), false)
assert.equal(moved.storage!.slot, 7)
console.log("Rename and collision", moved["team chat"], moved.storage)

assert.deepEqual(known.interface, { slot: 0, founder: "mw-lead-1" })
const design = leaders.map(l => l.id === "mw-lead-1" ? { ...l, field: "Design" } : l)
const split = browser(shared, design)
const afterSplit = mergePlaces(shared, design, split.proposal)
const successor = { slot: 0, founder: "mw-lead-extra-1" }
assert.deepEqual(afterSplit.interface, successor)
assert.deepEqual(afterSplit, { ...known, interface: successor, design: { slot: 7, founder: "mw-lead-1" } })
const corrected = { ...project, places: afterSplit }
assert.strictEqual(mergePlaces(corrected, design, original.proposal), afterSplit)
assert.strictEqual(mergePlaces(corrected, design, split.proposal), afterSplit)

// A workspace that already saved Design may still have the old Interface founder.
const legacy = { ...project, places: { ...known, design: afterSplit.design! } }
const correction = browser(legacy, design).proposal
assert.deepEqual(correction, { interface: successor })
assert.deepEqual(mergePlaces(legacy, design, correction), afterSplit)
const wrongSlot = { interface: { ...successor, slot: 99 } }
assert.deepEqual(mergePlaces(legacy, design, wrongSlot), afterSplit)
assert.strictEqual(mergePlaces(corrected, design, wrongSlot), afterSplit)
assert.strictEqual(mergePlaces(shared, leaders, wrongSlot), known)

const frontend = design.map(l => l.id === successor.founder ? { ...l, field: "Frontend" } : l)
const transfer = browser(corrected, frontend)
const transferred = mergePlaces(corrected, frontend, transfer.proposal)
const { interface: previous, ...unchanged } = afterSplit
assert.deepEqual(transferred, { ...unchanged, frontend: previous })
assert.equal(Object.hasOwn(transferred, "interface"), false)
const settled = { ...project, places: transferred }
assert.strictEqual(mergePlaces(settled, frontend, split.proposal), transferred)
for (const view of [browser(settled, frontend), browser(settled, frontend, original.next)]) {
  assert.deepEqual(view.slots, transfer.slots)
  assert.equal(view.slots.frontend, 0)
  assert.equal(view.proposal, undefined)
}
console.log("Interface founder changed", afterSplit.interface, "then Frontend inherited", transferred.frontend)

const duplicate = { storage: { founder: early.id, slot: 4 }, conversations: { founder: removed.id, slot: 4 } }
const collision = mergePlaces(project, [...changed, removed], duplicate)
assert.deepEqual(collision, mergePlaces(project, [...changed, removed], {
  conversations: duplicate.conversations, storage: duplicate.storage,
}))
assert.deepEqual(Object.values(collision).map(p => p.slot).sort(), [0, 4])
assert.equal(duplicate.storage.slot, 4)
console.log("Duplicate requests", collision)

const archived = { ...early, archived: NOW }
const foreign = { ...early, id: "foreign", project: "elsewhere", field: "Foreign" }
const later = { ...early, at: early.at + 1, id: "a" }
const tied = { ...early, id: "z" }
const mixed = [foreign, later, tied, archived]
const cached = {
  storage: { slot: 9, founder: early.id },
  invented: { slot: 8, founder: early.id },
  foreign: { slot: 7, founder: foreign.id },
}
const eligible = { storage: cached.storage }
const hidden = browser(project, [archived, foreign], cached)
assert.deepEqual(hidden.slots, {})
assert.deepEqual(hidden.proposal, eligible)
assert.deepEqual(proposePlaces(project, cached, mixed), eligible)
assert.deepEqual(mergePlaces(project, mixed, cached), eligible)
for (const wrong of [later, tied, foreign]) {
  const forged = { storage: { slot: 9, founder: wrong.id } }
  assert.strictEqual(mergePlaces(shared, mixed, forged), known)
  assert.equal(proposePlaces(shared, forged, mixed), undefined)
}
const archivedProposal = proposePlaces({ ...project, archived: NOW }, cached, mixed)
assert.equal(archivedProposal, undefined)
console.log("Eligible cached reservation", proposePlaces(project, cached, mixed), "archived workspace", archivedProposal)

const invalid = [
  null, [], "places", new Date(), undefined, 3,
  ...[null, [], {}, ...[-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER, "1"].map(slot => ({ slot, founder: early.id })),
    ...["", " ", null, 1].map(founder => ({ founder, slot: 0 })),
  ].map(broken => ({ ...eligible, broken })),
]
for (const input of invalid) {
  assert.throws(() => mergePlaces(shared, changed, input), /city place/)
  assert.deepEqual(known, before.known)
}
console.log("Malformed proposals refused without changes", invalid.length)

// Save both field edits before opening Atlas, through the same store used by Heroes.
const home = mkdtempSync(`${tmpdir()}/ichor-atlas-places-`)
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { saveLeaderEdit, setField } = await import("../../src/leaders.ts")
  for (const source of ["plan", "Heroes"]) {
    save("project", shared)
    for (const leader of leaders) save("leader", leader)
    function edit(id: string, field: string) {
      if (source === "plan") return setField(id, field)
      const leader = get("leader", id)!
      return saveLeaderEdit(leader, { ...leader, field, named: "owner" })
    }
    edit("mw-lead-1", "Design")
    assert.deepEqual(get("project", project.id)!.places!.interface, successor)
    edit("mw-lead-extra-1", "Frontend")
    const closed = get("project", project.id)!
    const crew = all("leader")
    const opened = browser(closed, crew)
    assert.deepEqual(opened.slots, transfer.slots)
    const merged = mergePlaces(closed, crew, opened.proposal)
    assert.deepEqual(merged, transferred)
    assert.equal(browser({ ...closed, places: merged }, crew, original.next).proposal, undefined)
    console.log(source, "two edits before opening Atlas", opened.slots)
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
