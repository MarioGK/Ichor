import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FirstEta } from "../../src/first-eta.ts"
import { fakeTs } from "../fake-ts.ts"

assert.ok(await Bun.file(new URL("../../src/first-eta.ts", import.meta.url)).exists(), "The first ETA must be recorded privately")
const role = process.argv[2]
const home = mkdtempSync(join(tmpdir(), "ichor-first-eta-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY_FILE
if (!role) process.env.TS_KEY = ""
else assert.match(process.env.TS_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/)

const { get, save, remove, openStore, settled } = await import("../../src/store.ts")
const { firstEta, recordFirstEta } = await import("../../src/first-eta.ts")
const { post, deleteQuest } = await import("../../src/quests.ts")
const { privateTable } = await import("../../src/private-store.ts")
const table = privateTable<FirstEta>("first_eta")
const original: FirstEta = {
  quest: "race", middleMin: 15, upperMin: 25, at: 1700000000000,
  source: "page", start: "shown", target: "live", version: "private-original",
}
const revision: FirstEta = {
  quest: "race", upperMin: 40, at: original.at + 5000,
  source: "cli", start: "decision", target: "done", version: "private-revised",
}

if (role) {
  await openStore()
  if (role === "write") {
    await assert.rejects(recordFirstEta(original), /write refused/)
    assert.equal(firstEta("race"), undefined)
    const [one, two] = await Promise.all([recordFirstEta(original), recordFirstEta(revision)])
    assert.ok(one)
    assert.deepEqual(one, two)
    assert.deepEqual(one, one.source === "page" ? original : revision)
    assert.deepEqual(firstEta("race"), one)

    // Delete before the database request can finish. No local row exists yet.
    const late = recordFirstEta({ ...original, quest: "late" })
    assert.equal(table.has("late"), false)
    assert.ok(deleteQuest("p", "late", "owner").ok)
    assert.equal(await late, undefined)
    assert.equal(table.has("late"), false)
  } else {
    const winner = JSON.parse(process.env.WINNER!) as FirstEta
    assert.deepEqual(firstEta("race"), winner)
    assert.deepEqual(await recordFirstEta(winner.source === "page" ? revision : original), winner)
    assert.equal(firstEta("late"), undefined)
    assert.equal(await recordFirstEta({ ...original, quest: "late" }), undefined)
    assert.ok(deleteQuest("p", "late", "owner").ok)
    assert.equal(table.has("late"), false)
  }
  await settled()
  process.exit(0)
}

const owner = save("user", { id: "owner", name: "Owner", email: "owner@example.test", role: "owner", at: 1 })
const guest = save("user", { ...owner, id: "guest", role: "guest", email: "guest@example.test" })
const p = save("project", {
  id: "p", name: "P", url: "", branch: "main", rule: "any", servers: [], push: "ask", members: [guest.id],
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
const q = post(p, { title: "Export", goal: "Export data" })
const stale = structuredClone(q)
const shown = { ...original, quest: q.id }
assert.equal(firstEta(q.id), undefined)
assert.equal(await recordFirstEta(original), undefined)
for (const invalid of [
  { middleMin: undefined, upperMin: undefined }, { middleMin: 0 }, { upperMin: -1 },
  { middleMin: 1.5 }, { upperMin: Infinity }, { middleMin: 26 }, { at: NaN }, { at: 0 },
  { source: "guest" }, { target: "later" }, { start: "maybe" }, { version: " " },
]) assert.equal(await recordFirstEta({ ...shown, ...invalid } as FirstEta), undefined)
assert.deepEqual(table.all(), [])
assert.deepEqual(get("quest", q.id), stale)

const input = { ...shown }
const writing = recordFirstEta(input)
input.middleMin = 1
const recorded = await writing
assert.deepEqual(recorded, shown)
recorded!.version = "changed"
firstEta(q.id)!.at = 2
assert.deepEqual(await recordFirstEta(shown), shown)
assert.deepEqual(get("quest", q.id), stale)
for (const state of ["working", "planning", "paused", "working", "stuck", "working", "delivered"] as const) {
  save("quest", { ...stale, state })
  assert.deepEqual(await recordFirstEta({ ...revision, quest: q.id }), shown)
  assert.deepEqual(firstEta(q.id), shown)
}
assert.equal(deleteQuest(p.id, q.id, owner.id).ok, false)
assert.deepEqual(firstEta(q.id), shown)
const { docsFor } = await import("../../src/shared.ts")
for (const user of [owner, guest]) {
  const docs = docsFor({ id: user.id, owner: user === owner, session: "test" })
  assert.doesNotMatch(JSON.stringify(docs), /private-original|first_eta|firstEta/)
}
remove("quest", q.id)
assert.equal(firstEta(q.id), undefined)
save("quest", stale)
assert.deepEqual(firstEta(q.id), shown)
console.log("Legacy history, validation, defensive copies, stale saves, retry, pause, delivery and private visibility passed.")

const upper = post(p, { title: "Bound", goal: "Only an upper bound" })
const bound = { ...revision, quest: upper.id }
assert.deepEqual(await recordFirstEta(bound), bound)
assert.deepEqual(firstEta(upper.id), bound)

const other = post(p, { title: "Other", goal: "Test deletion" })
const conditional: FirstEta = { ...shown, quest: other.id, start: "go", source: "api" }
delete conditional.upperMin
assert.deepEqual(await recordFirstEta(conditional), conditional)
assert.ok(deleteQuest(p.id, other.id, owner.id).ok)
assert.equal(table.has(other.id), false)
save("quest", other)
assert.equal(await recordFirstEta(conditional), undefined)
assert.equal(firstEta(other.id), undefined)

let attempts = 0
const both = Promise.withResolvers<void>()
const ts = fakeTs({
  async beforeCreate(collection, id) {
    if (collection !== "private_kv" || id !== "first_eta__k_race") return
    if (++attempts === 1)
      return Response.json({ error: { code: "forbidden", message: "write refused" } }, { status: 403 })
    if (attempts === 3) both.resolve()
    await both.promise
  },
})
async function child(name: string, winner?: FirstEta) {
  const proc = Bun.spawn([process.execPath, import.meta.path, name], {
    env: { ...ts.env, HOME: home, PATH: process.env.PATH, WINNER: JSON.stringify(winner) },
    stderr: "inherit",
  })
  const timeout = setTimeout(() => proc.kill(), 30_000)
  try {
    assert.equal(await proc.exited, 0, name)
  } finally {
    clearTimeout(timeout)
  }
}
try {
  ts.seed("project", p)
  ts.seed("user", owner)
  ts.seed("quest", { ...stale, id: "race" })
  ts.seed("quest", { ...stale, id: "late", n: 2, state: "stopped", closed: true })
  await child("write")
  assert.equal(attempts, 3)
  const [winner] = ts.privateRows<FirstEta>("first_eta")
  assert.ok(winner)
  assert.equal(winner.quest, "race")
  assert.deepEqual(ts.privateRows("first_eta"), [winner])
  // Replay an old document and its evidence after the permanent tombstone reached disk.
  ts.seed("quest", { ...stale, id: "late", n: 2 })
  ts.seedPrivate("first_eta", "late", { ...original, quest: "late" })
  await child("restart", winner)
  assert.deepEqual(ts.privateRows("first_eta"), [winner])
  console.log("Refused write, racing creates, late deletion, restart and tombstone replay passed.")
} finally {
  both.resolve()
  await ts.close()
}
