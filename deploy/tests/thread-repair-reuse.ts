/** Q138 on Husk. Use the same public decisions and scheduled pass on both engines. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/quests.ts"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-reuse-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const { save } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { collectStoreThreads, clearThreads } = await import("../../src/threads.ts")
const p = save("project", { id: "p", name: "Ichor", url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" } })
save("server", { id: "husk", ssh: "husk.invalid", on: true } as Server)
const q: Kept = { id: "quest", n: 138, project: p.id, title: "Work", goal: "Finish", state: "delivered",
  round: 1, at: 1, ended: 100, cleaned: true, threads: [], agents: [] }
const tasks: KeptTask[] = []
const old = new Date(1).toISOString()
const rows = ([[2, 13], [9, 15]] as const).map(([owner, repair]) => {
  const thread = "builder-" + owner, branch = `ichor/q138-${owner}-abcde`
  const run = { thread, branch, server: "husk", model: "test", link: "", started: 10, ended: 20 }
  q.threads!.push(thread)
  q.agents!.push({ ...run, role: "builder", n: owner, state: "done", ended: 40 })
  for (const n of [owner, repair]) {
    const commit = n.toString(16).repeat(40)
    tasks.push({ id: q.id + "-" + n, n, quest: q.id, title: "Work", brief: "Work", state: "done", tries: 1,
      after: [], commit, proved: commit, ...(n === owner ? { role: "builder", run } :
        { role: "repair", together: true, run: { ...run, started: 30, ended: 40, seen: "answer", seenCount: 1 } }) })
  }
  return { threadId: thread, title: `[Q138][T${owner}][BUILDER] Work`, branch, projectId: "t3-p",
    status: "completed", createdAt: old, updatedAt: old, link: "", settled: false }
})
const docs = { projects: [p], quests: [q], tasks, routines: [] }
const id = rows[0]!.threadId
for (const order of [tasks, [...tasks].reverse()]) {
  const snapshot = collectStoreThreads({ ...docs, tasks: order })
  assert.deepEqual(rows.filter(r => snapshot.blocked.has(r.threadId)).map(r => r.threadId), [],
    "Husk completed repairs 2/13 and 9/15 were blocked as duplicate claims")
}
function protectedCase(label: string, change: (owner: KeptTask, repair: KeptTask, quest: Kept) => void) {
  const copy = structuredClone(docs)
  change(copy.tasks[0]!, copy.tasks[1]!, copy.quests[0]!)
  assert(collectStoreThreads(copy).blocked.has(id), label)
}
protectedCase("other quest", (_, t) => { t.quest = "other" })
protectedCase("missing membership", (_, t, q) => { q.threads = [] })
protectedCase("wrong task ID", (_, t) => { t.id = "foreign" })
protectedCase("duplicate number", (a, t) => { t.n = a.n })
protectedCase("unrelated writer", (a, _, q) => { q.agents!.push({ ...q.agents![0]!, thread: "foreign", branch: a.run!.branch }) })
protectedCase("ordinary duplicate", (_, t) => { t.role = "builder" })
protectedCase("no reuse marker", (_, t) => { delete t.together })
protectedCase("unsent offer", (_, t) => { t.tries = 0 })
protectedCase("wrong owner", (_, t, q) => { q.agents![0]!.n = t.n })
protectedCase("wrong branch", (_, t) => { t.run!.branch = "ichor/q138-13-other" })
protectedCase("wrong server", (_, t) => { t.run!.server = "other" })
protectedCase("unrecorded send", (_, t) => { delete t.run!.seenCount })
protectedCase("nonfinite", (_, t) => { t.run!.started = NaN })
protectedCase("overlap", (_, t) => { t.run!.started = 19 })
protectedCase("unfinished", (_, t) => { delete t.run!.ended })
protectedCase("false proof", (a, t) => { t.proved = a.commit })
protectedCase("check collision", (a, t) => { a.check = t.run })
protectedCase("active", (_, t) => { t.run!.toolAsking = true })
protectedCase("parked", (_, t) => { t.parked = { thread: id } })
protectedCase("retry", (_, t) => { t.retryRun = true })
protectedCase("pending launch", (_, t) => { t.workerStart = { branch: t.run!.branch } as KeptTask["workerStart"] })

save("quest", q)
for (const t of tasks) save("task", t)
const calls: string[] = [], checked: string[] = []
const ok = (out = "") => ({ ok: true, out, err: "" })
let race = true
byAgent.run = async (_, script, env) => {
  if (script.includes("thread list")) return ok(JSON.stringify(rows))
  if (env.SQL) return ok('@projects [{"id":"t3-p","dir":""}]')
  if (env.MODE) return ok("@batch 0\n@done")
  if (env.COMMIT) {
    checked.push(env.COMMIT)
    if (race && env.COMMIT === tasks[1]!.commit) {
      const t = tasks[1]!
      save("task", { ...t, run: { ...t.run!, started: 31 } })
    }
    if (race && env.COMMIT === tasks[2]!.commit) return { ok: false, out: "", err: "unsaved" }
    return ok("@saved")
  }
  const row = rows.find(r => r.threadId === env.ID)!
  if (script.includes("thread show")) return ok(JSON.stringify({ thread: { ...row, worktreePath: "/" + row.threadId } }))
  if (script.includes("thread settle")) { calls.push(row.threadId); row.settled = true; return ok() }
  throw Error("Unexpected worker operation")
}
async function pass(id: string) {
  const at = 2_000_000_000_000
  const r = save("routine", { id, kind: "threads", project: "", at, state: "running", slot: at, manual: false })
  await clearThreads(r, { now: at })
}
await pass("changed")
assert(checked.includes(tasks[1]!.commit!) && checked.includes(tasks[2]!.commit!))
assert.deepEqual(calls, [], "changed receipt or unsaved original")
race = false
checked.length = 0
await pass("saved")
assert.deepEqual(checked.sort(), tasks.map(t => t.commit!).sort())
assert.deepEqual(calls, rows.map(r => r.threadId))
console.log("Husk 2/13 and 9/15 settled once each after all commits were saved and receipts stayed unchanged")
