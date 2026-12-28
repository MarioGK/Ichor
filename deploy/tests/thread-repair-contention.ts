/** Run unchanged on de7cfaeb1. Only the worker transport and its clock are simulated. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentRun, LeftOver } from "../../src/types.ts"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-contention-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const { all, get, listen, save, show } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { dispatchEnd } = await import("../../src/quests.ts")
const { watchCleanup } = await import("../../src/engine/cleanup-wake.ts")
const { readQuestInventory } = await import("../../src/quest-thread-inventory.ts")
const { checkSavedThread } = await import("../../src/thread-safety.ts")
const { liveSnapshot } = await import("../../src/threads.ts")
const { threadInfo } = await import("../../src/t3.ts")
const { groupOf } = await import("../../src/groups.ts")

const at = Date.now() - 10_000, stamp = new Date(at).toISOString(), next = at + 3_600_000
const schedule = save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 30 }, from: at })
const load = { at, online: true, cores: 4, load1: 0, freeGb: 1, totalGb: 2 }
const husk = save("server", { id: "husk", on: true, ssh: "husk.invalid", load })
const alias = save("server", { ...husk, id: "alias" })
const fast = save("server", { ...husk, id: "fast", ssh: "fast.invalid" })
save("server", { ...husk, id: "unrelated", ssh: "unrelated.invalid" })
const project = save("project", { id: "test", name: "Test", branch: "main", url: home + "/origin", push: "ask",
  rule: "any", servers: [], models: { leader: "", party: "", judge: "", helper: "", god: "" } })
const host = (server: string) => server === alias.id ? husk.id : server
const base = (server: string) => join(home, host(server))
const repo = (server: string) => join(base(server), "ichor/projects/test")
const workerEnv = (server: string) => ({ ...process.env, HOME: base(server), T3CODE_HOME: base(server) + "/.t3" })
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
    { cwd: home, env: workerEnv(husk.id) })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString().trim()
}
for (const s of [husk, fast]) mkdirSync(base(s.id) + "/.t3/worktrees", { recursive: true })
git("init", "-q", "-b", "main", project.url)
const commits = ["builder", "repair"].map(message => {
  git("-C", project.url, "commit", "-q", "--allow-empty", "-m", message)
  return git("-C", project.url, "rev-parse", "HEAD")
})
for (const s of [husk, fast]) git("clone", "-q", project.url, repo(s.id))

const rows = new Map<string, ReturnType<typeof member>>()
const attempts = new Map<string, number[]>()
const unrelated: LeftOver = { kind: "worktree", path: home + "/personal", server: "unrelated", final: true, why: "locked" }
function member(n: number, i: number, server: string) {
  const threadId = `q${n}-t${i}`
  return { threadId, server, title: `[Q${n}][T${i}][BUILDER] Work`, branch: `ichor/q${n}-${i}-abcde`,
    worktreePath: base(server) + "/.t3/worktrees/" + threadId, status: "completed", projectId: "workspace",
    link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null, pendingRequestCount: 0, runCount: 2,
    group: groupOf({ id: "q" + n, n, title: "Work" }).id }
}
function seed(n: number, server = husk.id, pairs = [[2, 13]], exhausted = false) {
  const quest = "q" + n, agents: AgentRun[] = [], left: LeftOver[] = [unrelated]
  for (const pair of pairs) {
    const row = member(n, pair[0]!, server), thread = row.threadId
    rows.set(thread, row)
    attempts.set(thread, [])
    git("-C", repo(server), "worktree", "add", "-q", "-b", row.branch, row.worktreePath, "origin/main")
    left.push({ kind: "thread", server, thread, title: row.title, why: "thread is active or protected",
      ...(exhausted && { repairTries: 3 }) },
      { kind: "worktree", server, path: row.worktreePath, why: "its thread is not settled", final: false })
    pair.forEach((number, i) => {
      const run = { server, thread, link: "", model: "test", branch: row.branch, started: at + 100 * i, ended: at + 100 * i + 50,
        ...(i && { seen: "prior answer", seenCount: 1 }) }
      if (!i) agents.push({ ...run, n: number, role: "builder", state: "done", ended: at + 150 })
      const task: KeptTask = { id: quest + "-" + number, n: number, quest, title: "Work", brief: "Work", after: [],
        role: i ? "repair" : "builder", state: "done", tries: 1, run, commit: commits[i], proved: commits[i], together: !!i }
      save("task", task)
    })
  }
  const delivered: Kept = { id: quest, n, project: project.id, title: "Work", goal: "Work", state: "delivered", closed: true,
    cleaned: false, at, ended: at + 500, round: 1, agents, threads: agents.map(a => a.thread), commit: commits[1],
    cleanup: { tries: 7, at, next, left } }
  return save("quest", delivered)
}
listen(c => {
  if (c.kind !== "quest" || !("doc" in c)) return
  for (const item of c.doc.cleanup?.left ?? []) if (item.kind === "thread") {
    const history = attempts.get(item.thread)!, value = item.repairTries ?? 0
    if (history.at(-1) !== value) history.push(value)
  }
})
const row = (n: number, i = 2) => rows.get(`q${n}-t${i}`)!
const visible = (n: number) => [...rows.values()].filter(r => r.group === row(n).group && !r.settled).map(r => r.threadId)
const record = (n: number) => get("quest", "q" + n)!.cleanup!
const cleared = (n: number) => record(n).left.length === 1
const events: string[] = [], unexpected: string[] = [], durations: number[] = []
const count = (prefix: string) => events.filter(e => e.startsWith(prefix)).length
const ok = (out = "") => ({ ok: true, out, err: "" })
let gate: Promise<void> | undefined, busy = 0, peak = 0, locked = false
let child = "", active = "", foreign = ""
// The simulated worker runs real Git synchronously on the scheduler's thread.
// Only discount that blocked time from polling, never from production deadlines.
let blockedMs = 0
const pollingTime = () => performance.now() - blockedMs
const turn = () => new Promise<void>(resolve => setImmediate(resolve))
byAgent.run = async (s, script, env, _, ms, recheck) => {
  const server = s.id, slow = host(server) === husk.id, id = env.ID!
  if (server === "unrelated") unexpected.push(server)
  if (env.FAST_INVENTORY) return { ok: false, out: "", err: "unavailable" }
  if (script.includes("thread list")) {
    if (id !== project.id || !script.includes('|| exit 1')) unexpected.push("non-strict list " + id)
    if (slow) {
      peak = Math.max(peak, ++busy)
      // Compress transport latency 100x. Admission and release are controlled
      // separately so overlap never depends on which Git command finishes first.
      const duration = 7000 + durations.length % 4 * 1000
      durations.push(duration)
      try { await gate; await Bun.sleep(duration / 100) } finally { busy-- }
      if (ms < duration) return { ok: false, out: "", err: "inventory deadline" }
    }
    events.push("list " + server)
    const list: object[] = [...rows.values()].filter(r => host(r.server) === host(server))
    if (child && slow) list.push({ threadId: "child", parentThreadId: child, projectId: "workspace", status: "running", title: "Child" })
    return ok(JSON.stringify(list))
  }
  if (script.includes("thread show") || script.includes("thread settle")) {
    const item = rows.get(id)
    if (!item || item.server !== server) unexpected.push("wrong target " + id)
    if (script.includes("thread show")) {
      events.push("show " + id)
      return ok(JSON.stringify({ thread: { ...item, ...(id === active && { activeRunId: "live" }),
        ...(id === foreign && events.includes("saved " + id + " " + commits[1]) && { projectId: "other" }) }, messages: [] }))
    }
    events.push("settle " + id)
    item!.settled = true
    return ok()
  }
  const probe = script.includes("echo @saved")
  const target = [...rows.values()].find(r => r.branch === (probe ? env.BRANCH : env.REPAIR_BRANCH))
  if (!target || target.server !== server || target.worktreePath !== (probe ? env.WT : env.REPAIR_PATH)) {
    unexpected.push("unscoped command")
    return { ok: false, out: "", err: "unexpected command" }
  }
  recheck?.()
  const started = performance.now()
  const r = Bun.spawnSync(["bash", "-c", script], { cwd: base(server), env: { ...workerEnv(server), ...env } })
  blockedMs += performance.now() - started
  const result = { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
  if (!probe) events.push("folder " + target.threadId)
  else if (locked && slow && result.out.trim() !== "@saved") events.push("locked " + target.threadId)
  else events.push((r.success && result.out.trim() === "@saved" ? "saved " : "held ") + target.threadId + " " + env.COMMIT)
  return result
}

async function until(done: () => boolean, ms = 30_000) {
  const end = pollingTime() + ms
  while (!done() && pollingTime() < end) await Bun.sleep(15)
  return done()
}
function reconnect() {
  for (let i = 0; i < 10; i++) {
    show("server", { ...husk, load: { ...load, online: false } })
    show("server", husk)
  }
}
function report(label: string, ns: number[]) {
  console.log(label, JSON.stringify(ns.map(n => ({ n, visible: visible(n), members: (get("quest", "q" + n) as Kept).threads!.map(id => ({
    id, attempts: attempts.get(id), folder: existsSync(rows.get(id)!.worktreePath), settled: rows.get(id)!.settled,
  })) }))), "Git blocked ms", Math.round(blockedMs), "cumulative", Object.fromEntries(["list", "show", "locked", "saved", "held", "settle", "folder"].map(k => [k, count(k + " ")])))
}
function verified(n: number, i = 2) {
  const r = row(n, i), id = r.threadId
  let cursor = -1
  for (const event of ["list " + r.server, "show " + id, ...commits.map(c => "saved " + id + " " + c),
    "list " + r.server, "show " + id, "settle " + id, "folder " + id]) {
    cursor = events.indexOf(event, cursor + 1)
    assert(cursor >= 0, "missing ordered evidence " + event)
  }
  for (const op of ["settle", "folder"]) assert.equal(events.filter(e => e === op + " " + id).length, 1)
  assert.equal(all("routine").flatMap(r => r.threads ?? []).filter(t => t.thread === id).length, 1)
  assert(r.settled && !existsSync(r.worktreePath))
  assert(!git("-C", repo(r.server), "worktree", "list", "--porcelain").includes("worktree " + r.worktreePath + "\n"))
}
async function eligible(n: number) {
  const start = events.length
  const snap = liveSnapshot(undefined, { questId: "q" + n })
  for (const id of visible(n)) {
    const r = rows.get(id)!, proof = snap.repairReuses.get(id)!
    assert.deepEqual(proof.commits, commits)
    assert(!snap.blocked.has(id) && !snap.activeRunIds.has(id))
    const list = await readQuestInventory(husk, project, "fresh"), info = await threadInfo(husk, id)
    assert(list?.some(t => t.threadId === id && !t.settled && t.status === "completed"))
    assert(info.ok && info.thread.worktreePath === r.worktreePath && info.thread.activeRunId === null)
    for (const commit of commits) assert((await checkSavedThread(husk, project.id, r.branch, r.worktreePath, commit)).ok)
  }
  const checks = events.splice(start)
  assert.equal(checks.filter(e => e.startsWith("saved ")).length, 4)
  console.log("Dispatch off, eligible", visible(n), "four saved commits checked, activeRunId=null")
}

const pairs = [[2, 13], [9, 15]]
const original = seed(138, husk.id, pairs)
save("quest", { ...original, id: "personal", n: 999, cleaned: true, agents: [], threads: [],
  cleanup: { tries: 7, at, left: [unrelated] } } as Kept)
seed(139, fast.id)
seed(140, alias.id)
seed(141)
seed(142)
await eligible(138)
const personal = member(999, 1, husk.id)
rows.set(personal.threadId, personal)
// Keep the real lock across several retry intervals, including between commands.
const holder = Bun.spawn(["flock", repo(husk.id) + ".lock", "bash", "-c", 'touch "$1"; cat >/dev/null', "lock", home + "/ready"],
  { stdin: "pipe" })
assert(await until(() => existsSync(home + "/ready"), 5000))
locked = true
const barrier = Promise.withResolvers<void>()
gate = barrier.promise
const pressure = [alias, husk, alias, husk].map(s => readQuestInventory(s, project, "fresh"))
await turn()
assert.equal(busy, 1)
let stop = watchCleanup(all("quest"), dispatchEnd)
const independent = await until(() => cleared(139), 8000)
gate = undefined
barrier.resolve()
const admitted = await Promise.all(pressure)
assert(admitted.every(Boolean))
console.log("Strict Husk inventories, modeled ms", [...new Set(durations)], "one active + three queued, fast completed", independent)
const hit = await until(() => count("locked ") > 0 || [2, 9].every(i => attempts.get(row(138, i).threadId)!.includes(3)), 15_000)
await Bun.sleep(6500)
report("Inventory admission + persistent flock, Q138 2/13 9/15", [138, 139, 140, 141, 142])
holder.stdin.end()
await holder.exited
locked = false
const exhausted = [2, 9].filter(i => attempts.get(row(138, i).threadId)!.at(-1) === 3)
assert.deepEqual(exhausted, [], "Eligible Q138 builders exhausted three attempts before Git inspection")
assert.deepEqual(visible(138), ["q138-t2", "q138-t9"])
assert(existsSync(row(138).worktreePath) && existsSync(row(138, 9).worktreePath))
assert(hit && count("locked ") > 0 && count("locked ") <= 30, "missing lock collision or unbounded retries")
assert(independent, "independent worker blocked behind Husk")
const batch = [138, 139, 140, 141, 142]
await until(() => batch.every(cleared), 60_000)
stop()
report("After release, Q140 aliases Husk", batch)
for (const n of batch) {
  assert.deepEqual(visible(n), [], "stranded eligible Q" + n)
  assert.deepEqual(record(n).left, [unrelated])
  verified(n)
}
verified(138, 9)
assert.equal(peak, 1)
console.log("Modeled strict Husk lists (ms)", [...new Set(durations)], "peak", peak, "fresh list/show after both saved commits per member")

seed(143, husk.id, pairs, true)
await eligible(143)
stop = watchCleanup(all("quest"), dispatchEnd)
await until(() => cleared(143), 45_000)
stop()
report("Restart, legacy 3/3, ordinary deadline +1h", [143])
assert.deepEqual(record(143).left, [unrelated], "legacy cleanup left recorded members")
assert.deepEqual(visible(143), [], "eligible legacy backlog stranded before ordinary retry")
verified(143)
verified(143, 9)
const quiet = events.length
stop = watchCleanup(all("quest"), dispatchEnd)
reconnect()
await Bun.sleep(2500)
stop()
assert.equal(events.length, quiet, "reconnect repeated completed work")

seed(144, husk.id, [[2, 13], [9, 15]])
seed(145, husk.id, [[2, 13], [3, 14], [4, 15], [5, 16], [6, 17]])
writeFileSync(row(145).worktreePath + "/dirty", "keep")
git("-C", row(145, 3).worktreePath, "commit", "-q", "--allow-empty", "-m", "local only")
child = row(145, 4).threadId
active = row(145, 5).threadId
foreign = row(145, 6).threadId
const keep = [row(144, 9).threadId]
save("schedule", { ...schedule, on: false, keep })
stop = watchCleanup(all("quest"), dispatchEnd)
reconnect()
await Bun.sleep(100)
assert.equal(events.length, quiet, "disabled cleanup dispatched")
save("schedule", { ...schedule, keep })
await until(() => row(144).settled && count("held q145-t3 ") >= 3 && count("show q145-t6") >= 1, 35_000)
await Bun.sleep(500)
stop()
verified(144)
assert.deepEqual(visible(144), keep)
const dirtyProbes = count("held q145-t2 ")
assert.equal(dirtyProbes, 3)
assert.equal(count("held q145-t3 "), 3)
assert.equal(attempts.get(row(145).threadId)!.at(-1), 3)
stop = watchCleanup(all("quest"), dispatchEnd)
reconnect()
await Bun.sleep(2500)
stop()
report("Disabled then enabled, Take back last member, dirty, unsaved, child, active, foreign", [144, 145])
assert.equal(count("held q145-t2 "), dirtyProbes, "restart replenished durable attempts")
assert.equal(visible(145).length, 5)
for (const id of [...visible(145), ...keep]) {
  assert(!rows.get(id)!.settled && existsSync(rows.get(id)!.worktreePath))
  assert(!events.includes("folder " + id))
}
for (const n of [...batch, 143, 144, 145]) {
  assert.equal(record(n).tries, 7)
  assert.equal(record(n).next, next)
}
assert([...attempts.values()].every(values => values.every(v => v >= 0 && v <= 3)))
assert(!personal.settled && !events.includes("show " + personal.threadId))
assert.deepEqual(unexpected, [])
assert(durations.length <= 90 && count("show ") <= 100 && count("settle ") === 9 && count("folder ") === 9)
assert.equal(peak, 1)
assert(!events.includes("settle q144-t9"))
assert(count("show q145-t5") > 0)
assert(count("show q145-t4") > 0)
const foreignGit = events.indexOf("saved " + foreign + " " + commits[1])
assert(foreignGit >= 0 && events.indexOf("show " + foreign, foreignGit + 1) > foreignGit)
assert(existsSync(row(145).worktreePath + "/dirty"))
assert.notEqual(git("-C", row(145, 3).worktreePath, "rev-parse", "HEAD"), commits[1])
console.log("Bounded Husk inventories", durations.length, "unrelated calls", unexpected.length, "dirty probes after reconnect", dirtyProbes)
