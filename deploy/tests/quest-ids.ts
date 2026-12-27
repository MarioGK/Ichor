/** Exercise real posts and cold reloads against one isolated TerraScale store. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mock } from "bun:test"
import type { Quest, Task } from "../../src/types.ts"

const canonical = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/
const legacy = "0123456789abcdef01234567"
const deleted = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
const projects = ["ichor", "bryta"]
type Snapshot = { quests: Quest[]; tasks: Task[] }

async function cold(file: string, round: number) {
  // Record exact SDK results and inject collisions only at the generator boundary.
  const sdk = { ...await import("@terrascale/sdk") }
  const forced: string[] = [], generated: string[] = []
  mock.module("@terrascale/sdk", () => ({
    ...sdk,
    ulid() {
      const id = forced.shift() ?? sdk.ulid()
      generated.push(id)
      return id
    },
  }))
  const { all, get, newId, openStore, settled, taskForQuest } = await import("../../src/store.ts")
  const { post, tasksOf } = await import("../../src/quests.ts")
  const { resolveQuest } = await import("../../src/quest-ref.ts")
  await openStore()
  const previous: Snapshot = await Bun.file(file).json()
  for (const q of previous.quests) {
    assert.deepEqual(get("quest", q.id), q)
    assert.deepEqual(resolveQuest(q.id, new URLSearchParams()), q)
  }
  for (const task of previous.tasks) assert.deepEqual(taskForQuest(task.quest, task.id), task)
  assert.equal(get("message", "history")?.quest, legacy)
  assert.match(newId(), /^[a-f0-9]{24}$/)
  const [a, b] = projects.map(id => get("project", id)!)
  assert(a && b)
  const wish = { title: "Report", goal: "Export it", small: true }
  const batch = await Promise.all(Array.from({ length: 32 }, (_, i) =>
    Promise.resolve().then(() => post(i % 2 ? b : a, { ...wish, title: `Report ${round}-${i}` }))))
  const first = batch[0]!
  console.log(`Cold start ${round}: observed quest ID ${first.id} (${first.id.length} characters), numbers ${first.n}, ${batch[1]!.n}`)
  for (const q of batch) assert.match(q.id, canonical)
  assert.deepEqual(batch.map(q => q.id), generated)
  assert.deepEqual(batch.map(q => q.n), Array.from({ length: 32 }, (_, i) => (round - 1) * 17 + 1 + Math.floor(i / 2)))
  const ambiguous = resolveQuest(String(first.n), new URLSearchParams())
  assert(ambiguous && "status" in ambiguous && ambiguous.status === 409)
  for (const q of batch) {
    assert.equal(get("quest", q.id), q)
    assert.equal(resolveQuest(q.id, new URLSearchParams()), q)
    assert.equal(resolveQuest(String(q.n), new URLSearchParams({ project: q.project })), q)
    assert.equal(resolveQuest(q.id, new URLSearchParams({ project: q.project === a.id ? b.id : a.id })), undefined)
    assert.equal(get("quest", q.id.toLowerCase()), undefined)
    assert.equal(resolveQuest(q.id.toLowerCase(), new URLSearchParams()), undefined)
    const task = taskForQuest(q.id, `${q.id}-1`)
    assert(task && task.quest === q.id && task.title === q.title)
    assert.deepEqual(tasksOf(q), [task])
    assert.equal(taskForQuest(legacy, task.id), undefined)
  }

  const live = structuredClone(first)
  for (const collision of [live.id, deleted]) {
    forced.push(...Array(4).fill(collision))
    assert.throws(() => post(b, wish), /unique quest ID/)
    assert.equal(forced.length, 0)
  }
  for (const project of [a, b]) {
    forced.push(live.id, deleted)
    const recovered = post(project, wish)
    assert.equal(recovered.id, generated.at(-1))
    assert.match(recovered.id, canonical)
    assert.equal(recovered.n, round * 17)
    assert(taskForQuest(recovered.id, `${recovered.id}-1`))
  }
  assert.deepEqual(get("quest", live.id), live)
  assert.equal(get("quest", deleted), undefined)
  assert.equal(all("quest").length, previous.quests.length + 34)
  assert.equal(all("task").length, previous.tasks.length + 34)
  await settled()
  await Bun.write(file, JSON.stringify({ quests: all("quest"), tasks: all("task") }))
  process.exit(0)
}

if (process.argv[2] === "cold") await cold(process.argv[3]!, Number(process.argv[4]))

const { ulid } = await import("@terrascale/sdk")
const now = Date.now()
const sample = new Set(Array.from({ length: 10_000 }, () => ulid(now)))
assert.equal(sample.size, 10_000)
for (const id of sample) assert.match(id, canonical)
assert.equal(new Set([...sample].map(id => id.slice(0, 10))).size, 1)
console.log(`${sample.size} distinct SDK ULIDs at millisecond ${now}`)

const home = mkdtempSync(join(tmpdir(), "ichor-quest-ids-"))
const { fakeTs } = await import("../fake-ts.ts")
const ts = fakeTs()
try {
  for (const id of [...projects, "old"]) ts.seed("project", {
    id, name: id, url: "", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })
  ts.seed("quest", { id: legacy, project: "old", n: 42, title: "Original", goal: "Keep", state: "delivered", at: 1, round: 1 })
  ts.seed("task", { id: `${legacy}-1`, quest: legacy, n: 1, title: "Original", brief: "Keep", state: "done", tries: 1 })
  ts.seed("message", { id: "history", project: "old", quest: legacy, from: "you", text: "Keep", at: 1 })
  ts.seedPrivate("deleted_quests", deleted, { project: "old", n: 43 })
  const file = join(home, "snapshot.json")
  await Bun.write(file, JSON.stringify({ quests: ts.docs("quest"), tasks: ts.docs("task") }))
  for (const round of [1, 2]) {
    const before = ["quests", "tasks", "messages"].map(name => [name, structuredClone(ts.rawCollection(name))] as const)
    const child = Bun.spawn([process.execPath, import.meta.path, "cold", file, String(round)], {
      env: { ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", PATH: process.env.PATH },
      stdout: "inherit", stderr: "inherit",
    })
    assert.equal(await child.exited, 0)
    for (const [name, rows] of before) {
      for (const [key, data] of rows) assert.deepEqual(ts.rawCollection(name).get(key), data)
    }
    const snapshot: Snapshot = await Bun.file(file).json()
    for (const name of ["quests", "tasks"] as const) {
      const rows = ts.rawCollection(name)
      assert.equal(rows.size, 1 + round * 34)
      for (const { id, ...expected } of snapshot[name]) {
        const row = rows.get(id)
        assert(row, `Missing exact document key ${id}`)
        const { rev, ...payload } = row
        assert.deepEqual(payload, expected)
      }
    }
    assert.equal(ts.get("quest", deleted), undefined)
    console.log(`Verified ${snapshot.quests.length} exact quest and task keys and payloads, including unchanged legacy history.`)
  }
} finally {
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
