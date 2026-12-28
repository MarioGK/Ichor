/** Confirmed deletion, including stale engine writes and a cold TerraScale reload. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Quest, Run } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-delete-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const { all, get, listen, save, saveQuiet } = await import("../../src/store.ts")
const t3 = { ...await import("../../src/t3.ts") }
const halted: string[] = []
mock.module("../../src/t3.ts", () => ({
  ...t3,
  stop: async (r: Run) => { halted.push(r.thread) },
  listThreads: async () => [],
}))
const { byAgent } = await import("../../src/servers.ts")
const { cleanupTiming, cleanQuest } = await import("../../src/cleanup.ts")
const { deleteQuest, post, tasksOf } = await import("../../src/quests.ts")
const { writeQuest } = await import("../../src/engine/record.ts")
const owner = save("user", { id: "owner", role: "owner", email: "owner@example.test", name: "Owner", at: 1 })
save("user", { ...owner, id: "guest", role: "guest", email: "guest@example.test" })
const p = save("project", {
  id: "a", name: "A", url: "", branch: "main", rule: "any", servers: [], push: "ask", members: ["guest"],
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
const b = save("project", { ...p, id: "b" })
const wish = { title: "Report", goal: "Export data", small: true }
const unrelated = post(b, wish)
const sibling = post(p, wish)
const history = save("message", { id: "history", project: p.id, from: "you", text: "Keep this", at: 1 })
const existing = structuredClone({ quests: all("quest"), tasks: all("task") })
const run = (thread: string): Run => ({ server: "worker", thread, link: "", model: "test", started: 1 })
const q = save("quest", { ...post(p, wish), leader: run("leader"), questions: [{
  id: "ask", n: 1, who: "task", thread: "build", server: "worker", at: 1, about: "other",
  kind: "asked", state: "open", parts: [{ text: "Continue?", choices: [] }],
}] })
const task = save("task", { ...tasksOf(q)[0]!, state: "running", run: run("build"), check: run("check") })
const erase = (id: string) => deleteQuest(p.id, id, owner.id)
for (const result of [deleteQuest(b.id, q.id, owner.id), deleteQuest(p.id, q.id, "guest"),
  deleteQuest(p.id, q.id, "missing"), erase("missing")]) {
  assert(!result.ok && result.why)
}
save("project", { ...p, archived: 1 })
assert(!erase(q.id).ok)
save("project", p)
assert.equal(get("quest", q.id), q)
assert.equal(get("task", task.id), task)

save("server", { id: "worker", on: true, ssh: "worker.invalid" })
cleanupTiming.waits = [1]
const sweeps: string[] = []
byAgent.run = async (_, script, env) => {
  if (env.FAST_INVENTORY) return { ok: false, out: "", err: "unavailable" }
  sweeps.push(`${env.ID}/${env.QN}/${script.includes("git push")}`)
  return { ok: sweeps.length > 1, out: "@done", err: "" }
}
let stopped: Quest | undefined
const unlisten = listen(c => {
  if (c.kind === "quest" && "doc" in c && c.doc.id === q.id && c.doc.state === "stopped") stopped = c.doc
})
assert(erase(q.id).ok)
unlisten()
assert.equal(stopped?.questions?.[0]?.state, "closed")
assert(erase(q.id).ok)
assert(!deleteQuest(b.id, q.id, owner.id).ok)
assert(!deleteQuest(p.id, q.id, "guest").ok)
writeQuest(q, { state: "judging" })
saveQuiet("quest", q)
save("task", task)
save("task", { ...task, id: "late" })
await cleanQuest(stopped!)
for (let i = 0; i < 100 && sweeps.length < 2; i++) await Bun.sleep(5)
assert.deepEqual(halted.sort(), ["build", "check", "leader"])
assert.deepEqual(sweeps, Array(2).fill(`a/${q.n}/false`))
assert.deepEqual({ quests: all("quest"), tasks: all("task") }, existing)
assert.equal(get("message", history.id), history)
assert.equal(get("quest", unrelated.id), unrelated)
assert.equal(get("quest", sibling.id), sibling)
console.log("Owner only. Closed the question, halted three runs and retried safe cleanup without restoring work or changing shared history.")

const next = post(p, wish)
assert.equal(next.n, q.n + 1)
const old = save("quest", { ...next, state: "stopped", ended: 2, questions: q.questions })
const child = post(p, { ...wish, small: false, after: [old.n] })
assert(!erase(old.id).ok)
assert.equal(get("quest", child.id), child)
assert.equal(get("quest", old.id), old)
assert(child.hero)
assert.equal(get("leader", child.hero)?.quest, child.id)
assert(erase(child.id).ok)
assert.notEqual(get("leader", child.hero)?.quest, child.id)
assert(erase(old.id).ok)
assert(!get("quest", old.id))
assert.equal(tasksOf(old).length, 0)
const boundary = post(p, wish)
for (const patch of [
  { state: "pushing" }, { state: "going" }, { state: "delivered" },
  { state: "stuck", pushed: 1 }, { state: "stopped", pushed: 1 },
  { state: "stopped", undo: { state: "taken", at: 1 } },
  { state: "stopped", events: [{ what: "pushing", at: 1 }] },
] satisfies Partial<Quest>[]) {
  const unsafe = save("quest", { ...boundary, ...patch })
  assert(!erase(unsafe.id).ok)
  assert.equal(get("quest", unsafe.id), unsafe)
}
console.log("Stopped work can be removed. Dependencies and release history prevent unsafe deletion.")

// Two distinct processes share only the fake database. Replay old rows between
// starts to exercise recovery when private and public writes finish separately.
const ts = fakeTs()
try {
  ts.seed("project", p)
  ts.seed("user", owner)
  ts.seed("quest", q)
  ts.seed("task", task)
  ts.seed("quest", sibling)
  for (const first of [true, false]) {
    const proc = Bun.spawn([process.execPath, "-e", `
      import assert from "node:assert/strict"
      import { get, openStore, settled, save } from "./src/store.ts"
      import { deleteQuest, post } from "./src/quests.ts"
      await openStore()
      const id = "${q.id}"
      assert.equal(!!get("quest", id), ${first})
      assert.equal(!!get("task", "${task.id}"), ${first})
      assert(deleteQuest("a", id, "owner").ok)
      if (!${first}) {
        save("quest", ${JSON.stringify(q)})
        save("task", ${JSON.stringify(task)})
        assert(!get("quest", id) && !get("task", "${task.id}"))
        assert.equal(post(get("project", "a"), ${JSON.stringify(wish)}).n, ${q.n + 1})
      }
      await settled()
      process.exit(0)
    `], {
      cwd: join(import.meta.dir, "../.."), stderr: "inherit",
      env: { ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", PATH: process.env.PATH },
    })
    assert.equal(await proc.exited, 0)
    assert(!ts.get("quest", q.id) && !ts.get("task", task.id))
    assert(ts.get("quest", sibling.id))
    if (first) {
      ts.seed("quest", q)
      ts.seed("task", task)
    }
  }
  console.log("Cold reload discarded replayed rows, accepted an owner retry and reserved the deleted number.")
} finally {
  await ts.close()
}
