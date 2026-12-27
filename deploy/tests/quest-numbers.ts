/** Exercise project numbering through real posts, follow-ups and cold TerraScale loads. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-quest-numbers-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.TS_KEY = ""
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

const { all, get, remove, save } = await import("../../src/store.ts")
const { post } = await import("../../src/quests.ts")
const { nextQuest } = await import("../../src/engine/hour.ts")
const project = (id: string) => save("project", {
  id, name: id, url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
const a = project("apple"), b = project("berry"), c = project("cherry")
const wish = { title: "Export", goal: "Export the report." }
const first = post(a, wish)
const alternating = [first.n, post(b, wish).n, post(a, wish).n, post(b, wish).n]
console.log("apple, berry, apple, berry:", JSON.stringify(alternating))
assert.deepEqual(alternating, [1, 1, 2, 2])

const { privateTable } = await import("../../src/private-store.ts")
const { deletedQuests } = await import("../../src/deleted-quests.ts")
const counters = privateTable<{ highest: number }>("quest_numbers")
save("project", { ...c, archived: Date.now() })
const legacy = save("quest", { ...first, id: "legacy", project: c.id, n: 410 })
save("quest", { ...legacy, id: "earlier", n: 17 })
const follow = nextQuest(a, first, ["Export to CSV"], ["Export to PDF"])
assert.equal(follow.project, a.id)
assert.equal(follow.n, 3)
assert.deepEqual(follow.after, [first.n])
assert.equal(post(b, wish).n, 3)
assert.equal(post(save("project", c), wish).n, 411)
assert.equal(get("quest", legacy.id)?.n, 410)
console.log("Follow-up", follow.n, "depends on", follow.after, "and restored cherry continued after", legacy.n)

const batch = await Promise.all(Array.from({ length: 32 }, (_, i) =>
  Promise.resolve().then(() => post(i % 2 ? a : b, { ...wish, small: true }))))
for (const p of [a, b]) {
  const local = batch.filter(q => q.project === p.id)
  assert.deepEqual(local.map(q => q.n), Array.from({ length: 16 }, (_, i) => i + 4))
  const history = all("quest").filter(q => q.project === p.id)
  assert.equal(history.length, 19)
  assert.equal(new Set(history.map(q => q.n)).size, history.length)
  console.log(p.id, "queued posts:", local.map(q => q.n).join(", "))
  remove("quest", local.at(-1)!.id)
  assert.equal(post(p, wish).n, 20)
}

save("quest", { ...first, id: "import", n: 600 })
remove("quest", "import")
assert.equal(post(a, wish).n, 601)
assert.equal(post(b, wish).n, 21)
const empty = project("empty")
deletedQuests().set("gone", { project: empty.id, n: 800 })
assert.equal(post(empty, wish).n, 801)
assert.equal(post(a, wish).n, 602)

const { n: _, ...partial } = legacy
save("quest", { ...partial, id: "partial" } as typeof legacy)
save("quest", { ...legacy, id: "fraction", n: 999.5 })
assert.equal(post(c, wish).n, 412)
save("quest", { ...legacy, id: "limit", n: Number.MAX_SAFE_INTEGER })
assert.throws(() => post(c, wish), /No safe quest number/)
counters.set("project:apple", { highest: -1 })
assert.throws(() => post(a, wish), /Invalid stored quest number/)
assert.equal(post(b, wish).n, 22)
counters.set("project:apple", { highest: Number.MAX_SAFE_INTEGER })
assert.throws(() => post(a, wish), /No safe quest number/)
assert.equal(post(b, wish).n, 23)
console.log("Reservations after imported removal, tombstone and isolated exhaustion:", counters.entries())

// Start each process without public quests. Only private rows can carry numbers across restarts.
const ts = fakeTs()
try {
  for (const p of [a, b, project("global")]) ts.seed("project", p)
  ts.seedPrivate("quest_numbers", "global", { highest: 700 })
  ts.seedPrivate("quest_numbers", "project:apple", { highest: 37 })
  ts.seedPrivate("deleted_quests", "removed", { project: b.id, n: 84 })
  for (const round of [1, 2]) {
    assert.equal(ts.docs("quest").length, 0)
    const child = Bun.spawn([process.execPath, "-e", `
      import { openStore, get, settled } from "./src/store.ts"
      import { post } from "./src/quests.ts"
      await openStore()
      for (const id of ["apple", "berry", "global"]) post(get("project", id), ${JSON.stringify(wish)})
      await settled()
      process.exit(0)
    `], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...ts.env, ICHOR_HOME: home, ICHOR_TEST: "1", HOME: home, PATH: process.env.PATH },
      stderr: "inherit",
    })
    assert.equal(await child.exited, 0)
    const saved = ts.docs<typeof first>("quest")
    const observed = Object.fromEntries(saved.map(q => [q.project, q.n]))
    console.log("Cold start", round, observed)
    assert.deepEqual(observed, { apple: 37 + round, berry: 84 + round, global: round })
    const rows = ts.docs<{ ns: string; k: string; v: unknown }>("private_kv").filter(r => r.ns === "quest_numbers")
    assert.deepEqual(Object.fromEntries(rows.map(r => [r.k, r.v])), {
      global: { highest: 700 },
      "project:apple": { highest: observed.apple },
      "project:berry": { highest: observed.berry },
      "project:global": { highest: observed.global },
    })
    for (const q of saved) assert(ts.remove("quest", q.id))
  }
} finally {
  await ts.close()
}
