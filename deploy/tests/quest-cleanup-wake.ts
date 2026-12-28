/** No engine ticks. The first tasks are already saved when the listener starts. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-cleanup-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, T3CODE_HOME: home + "/.t3", TS_KEY: "", ICHOR_TEST: "1" })
delete process.env.TS_KEY_FILE
const { all, get, listen, remove, save, saveQuiet, show } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const engine = await import("../../src/quests.ts")
const { cleanQuest, cleanupTiming } = await import("../../src/cleanup.ts")
const at = Date.now() - 1000
const p = save("project", { id: "test", name: "Test", branch: "main", url: home + "/origin", push: "ask",
  rule: "any", servers: [], models: { leader: "", party: "", judge: "", helper: "", god: "" } })
const schedule = save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 360 }, from: at })
const load = { at, online: true, cores: 4, load1: 0, freeGb: 1, totalGb: 2 }
const alpha = save("server", { id: "alpha", ssh: "a.invalid", on: true, load })
const beta = save("server", { id: "bravo", ssh: "b.invalid", on: true, load })
const ok = (out = "") => ({ ok: true, out, err: "" })
const offline = { ok: false, out: "", err: "temporarily unavailable" }
async function until(ready: () => boolean, why: string) {
  for (const end = Date.now() + 8000; !ready();) {
    assert(Date.now() < end, why)
    await Bun.sleep(5)
  }
}
const quest = (n: number, state: Kept["state"] = "working") => save("quest", {
  id: "q" + n, project: p.id, n, title: "Example", goal: "Example", round: 1, at, state,
})
const requests: string[] = [], hidden = new Set<string>()
const rows = new Map<string, ReturnType<typeof row>>()
function row(n: number, i: number, server: string) {
  return { server, threadId: `thread-${n}-${i}`, title: `[Q${n}][T${i}][SCOUT] Example`, branch: `ichor/q${n}-${i}-abc`,
    projectId: "workspace", status: "completed", link: "", activeRunId: null, pendingRequestCount: 0,
    updatedAt: new Date(at).toISOString(), createdAt: new Date(at - 100).toISOString() }
}
function done(n: number, i = 1, server = alpha.id) {
  const t = row(n, i, server)
  rows.set(t.threadId, t)
  return save("task", { id: t.threadId, quest: "q" + n, n: i, title: "Example", brief: "", role: "scout", after: [],
    state: "done", tries: 1, summary: "Saved report", run: { server, thread: t.threadId, branch: t.branch,
      link: "", started: at - 100, ended: at, model: "test" } } satisfies KeptTask)
}
const gate = () => Promise.withResolvers<void>()
let slow: ReturnType<typeof gate> | undefined
let holdBeta: ReturnType<typeof gate> | undefined
let inspecting: ReturnType<typeof gate> | undefined
let started = false, drops = 0
const folders: string[] = [], reads: string[] = []
byAgent.run = async (s, script, env) => {
  const id = env.ID!
  if (s.load?.online === false || env.FAST_INVENTORY) return offline
  if (script.includes("thread list")) {
    reads.push(s.id)
    if (s.id === "alias") return offline
    if (s.id === alpha.id && slow) await slow.promise
    if (s.id === beta.id && holdBeta) await holdBeta.promise
    return ok(JSON.stringify([...rows.values()].filter(t => t.server === s.id).map(t => ({ ...t, settled: hidden.has(t.threadId) }))))
  }
  if (script.includes("thread show")) {
    if (inspecting) { started = true; await inspecting.promise }
    return ok(JSON.stringify({ thread: { ...rows.get(id), settled: hidden.has(id), runCount: 1 }, messages: [] }))
  }
  if (script.includes("thread settle")) {
    requests.push(id)
    hidden.add(id)
    return ok()
  }
  if (script.includes("echo @saved")) {
    throw Error("Open-quest settlement must not run Git probes")
  }
  if (env.QN === "11") return { ok: false, out: "", err: "Worktrees changed during fetch" }
  if (env.QN) { folders.push(s.id); return ok("@done") }
  if (env.PARKED !== undefined) { drops++; return ok("@ready") }
  throw Error("Unexpected worker command")
}

// Check the persisted delay through the same cleanup entry point on both engines.
// Retire this fixture before starting the listener so only the real Git race retries.
const probe = save("quest", { ...quest(11), state: "stopped", closed: true, ended: at })
await cleanQuest(probe)
const initial = get("quest", probe.id)?.cleanup
assert(initial && initial.tries === 1 && initial.next !== undefined)
assert.match(initial.left[0]!.why, /Worktrees changed during fetch/)
assert.equal(initial.next - initial.at, 2_000, "A transient fetch race must retry after two seconds")
remove("quest", probe.id)

const { watchCleanup } = await import("../../src/engine/cleanup-wake.ts")
const { dispatchEnd, busy } = engine
quest(1)
quest(2, "judging")
const first = done(1), second = done(2)
let taskEvents = 0
const off = listen(c => { if (c.kind === "task") taskEvents++ })
let stop = watchCleanup(all("quest"), dispatchEnd)
await until(() => hidden.has(first.id) && hidden.has(second.id), "missing saved review or working task")
assert.equal(taskEvents, 0)
off()
console.log("Saved working and review tasks settled without a task write or tick", requests)

const q = quest(3)
const a = done(3), b = done(3, 2, beta.id)
save("quest", { ...q, state: "judging" })
await until(() => hidden.has(a.id) && hidden.has(b.id), "completion followed by immediate review")
assert.deepEqual(requests.slice().sort(), [first.id, second.id, a.id, b.id].sort())
assert.equal(folders.length, 0)
inspecting = gate()
const review = quest(4, "judging")
const repair = done(4)
await until(() => started, "first inspection")
save("quest", { ...review, state: "working" })
save("task", { ...repair, state: "running", run: { ...repair.run!, ended: undefined } })
const next = done(4, 2)
inspecting.resolve()
inspecting = undefined
await until(() => hidden.has(next.id), "lost completion during inspection")
assert(!hidden.has(repair.id))
save("schedule", { ...schedule, on: false })
quest(5)
const paused = done(5)
await Bun.sleep(25)
assert(!hidden.has(paused.id))
save("schedule", schedule)
await until(() => hidden.has(paused.id), "re-enabled cleanup")
save("quest", { ...q, state: "paused" })
show("server", { ...beta, load: { ...load, online: false } })
quest(6)
const away = done(6, 1, beta.id)
await Bun.sleep(50)
assert(!hidden.has(away.id))
reads.length = 0
show("server", beta)
await until(() => hidden.has(away.id), "returning worker")
assert(!reads.includes(alpha.id), "unaffected worker revisited")
assert.equal(new Set(requests).size, requests.length)
quest(8)
const shared = done(8)
const conflict = save("task", { ...shared, id: "other", n: 2, state: "running" })
await Bun.sleep(25)
assert(!hidden.has(shared.id))
save("task", { ...conflict, run: undefined })
await until(() => hidden.has(shared.id), "released ownership conflict")
quest(9)
const late = done(9)
rows.get(late.id)!.status = "running"
await Bun.sleep(30)
assert(!hidden.has(late.id))
rows.get(late.id)!.status = "completed"
await until(() => hidden.has(late.id), "T3 completion without another store event")
// Finished leader in "asking" wakes cleanup when leader.ended is saved.
const askingRow = { ...row(31, 1, alpha.id), title: "[Q31][LEADER] Example", branch: "ichor/q31-plan-1" }
rows.set(askingRow.threadId, askingRow)
const askingQuest = save("quest", { ...quest(31, "asking"), threads: [askingRow.threadId],
  leader: { server: alpha.id, thread: askingRow.threadId, branch: askingRow.branch, link: "", started: at - 100, model: "test" } } as Kept)
await Bun.sleep(25)
assert(!hidden.has(askingRow.threadId), "running leader in asking must not settle")
save("quest", { ...askingQuest, leader: { ...askingQuest.leader!, ended: at } })
await until(() => hidden.has(askingRow.threadId), "finished leader in asking did not wake cleanup")
console.log("Concurrent review, repair reversal, wake during inspection, pause, worker return and finished asking leader", requests)
stop()

// Eight admitted quests, one with two hosts. Count actual whole-store passes
// using an unrelated project's agent history, read once by eligibility().
const backlog = [20, 21, 22, 23, 24, 25, 26, 27, 28].map(n => quest(n))
const held = done(20)
const healthy = backlog.flatMap(x => [done(x.n, 2, beta.id), done(x.n, 3, beta.id)])
let scans = 0
const marker = save("project", { ...p, id: "scan-marker", get godTurns() { scans++; return [] } })
scans = 0
reads.length = 0
slow = gate()
holdBeta = gate()
stop = watchCleanup(backlog, dispatchEnd)
await until(() => scans >= 8 && reads.includes(alpha.id) && reads.includes(beta.id),
  "initial quests and both hosts must overlap without an engine tick")
assert.deepEqual(reads.slice().sort(), [alpha.id, beta.id], "one shared preliminary list per host while both gates are held")
assert.equal(scans, 8, "a ninth quest entered before a slot was free")
holdBeta.resolve()
holdBeta = undefined
await until(() => healthy.every(t => hidden.has(t.id)), "healthy backlog waited for a blocked sibling")
assert(!hidden.has(held.id))
slow.resolve()
slow = undefined
await until(() => all("routine").some(r => r.threads?.some(t => t.thread === held.id)), "blocked worker receipt")
assert.equal(scans, backlog.length, "intent, confirmation and retry checks must reuse unchanged quest evidence")
assert.equal(requests.length, new Set(requests).size)
stop()
console.log("Startup dispatch, eight slots, independent hosts, members and store passes", healthy.length + 1, scans)
remove("project", marker.id)

// No listener or retry can hide a stale decision. Insert a competing branch
// quietly during inspection, then a scheduled reservation at intent save.
const { settleFinishedQuestThreads } = await import("../../src/quest-thread.ts")
const target = quest(29), foreign = quest(30), member = done(29)
inspecting = gate()
started = false
const pass = settleFinishedQuestThreads(target.id)
await until(() => started, "inspection gate")
const writer = saveQuiet("task", { ...member, id: "foreign", quest: foreign.id, state: "running",
  run: { ...member.run!, thread: "other-writer", ended: undefined } })
inspecting.resolve()
inspecting = undefined
await pass
assert(!requests.includes(member.id), "quiet conflicting branch was ignored")
remove("task", writer.id)
let reserved = false
const unlisten = listen(c => {
  if (c.kind !== "routine" || !("doc" in c) || !c.doc.lifecyclePending?.some(x => x.thread === member.id)) return
  reserved = true
  saveQuiet("routine", { id: "reservation", project: "", kind: "threads", state: "running", at,
    pendingThread: { server: alpha.id, thread: member.id, title: "reserved" } })
})
await settleFinishedQuestThreads(target.id)
unlisten()
assert(reserved)
assert(!requests.includes(member.id), "final guarded validation ignored a new reservation")
assert(!all("routine").some(r => r.lifecyclePending?.some(x => x.thread === member.id)))
const { questSnapshot } = await import("../../src/quest-thread-snapshot.ts")
const { sending } = await import("../../src/thread-sending.ts")
const current = questSnapshot(target.id)
assert(current().blocked.has(member.id))
remove("routine", "reservation")
assert(!current().blocked.has(member.id))
sending.set(member.id, Promise.resolve())
assert(current().activeRunIds.has(member.id))
sending.delete(member.id)
assert(!current().activeRunIds.has(member.id))
await settleFinishedQuestThreads(target.id)
assert.equal(requests.filter(id => id === member.id).length, 1)
console.log("Quiet writer and final reservation blocked submission until removed", member.id)

// Terminal settlement has an independent slot per host, including a failed alias.
save("server", { ...alpha, id: "alias" })
const ended = save("quest", { ...quest(7), state: "stopped", closed: true, ended: at })
for (const r of [row(7, 1, alpha.id), row(7, 2, beta.id)]) rows.set(r.threadId, r)
slow = gate()
const pending = cleanQuest(ended)
await until(() => hidden.has("thread-7-2"), "healthy worker waited for slow host")
assert(!get("quest", ended.id)?.cleanup)
save("quest", { ...ended, ended: at + 1 })
slow.resolve()
slow = undefined
await pending
assert(!hidden.has("thread-7-1"))
assert(!get("quest", ended.id)?.cleanup)
await cleanQuest(get("quest", ended.id)!)
assert(hidden.has("thread-7-1"))
assert.equal(folders.filter(s => s === alpha.id).length, 1)
assert(!folders.includes("alias"))
console.log("Healthy host settled before the cleanup record, stale generation stopped, alias fell back", folders)

// The offline deadline is persisted. Returning early spends exactly one
// existing slot even when two notifications arrive before the queue drains.
show("server", { ...beta, load: { ...load, online: false } })
stop = watchCleanup(all("quest"), dispatchEnd)
const waiting = save("quest", { ...quest(10), state: "stopped", ended: at, closed: true })
await until(() => get("quest", waiting.id)?.cleanup?.tries === 1, "terminal save did not dispatch")
const retry = get("quest", waiting.id)!.cleanup!
assert(retry.left.some(x => x.server === beta.id))
assert(retry.next! > Date.now())
show("server", beta)
show("server", beta)
await until(() => !!get("quest", waiting.id)?.cleaned, "did not accelerate on worker recovery")
assert.equal(get("quest", waiting.id)?.cleanup?.tries, 2)
assert.equal(drops, 1)
stop()
console.log("Worker returned before", retry.next, "cleaned at", get("quest", waiting.id)?.cleanup?.at)
drops = 0

// returned(server) ignores quests kept for worktree or protected thread guards,
// and still wakes quests with a server failure for that server.
const future = Date.now() + 600_000
const wtOnly = save("quest", { ...quest(12), state: "stopped", ended: at, closed: true, cleaned: false,
  cleanup: { tries: 1, at, next: future, left: [{ kind: "worktree", server: beta.id, path: home + "/wt-12", why: "worktree changed or is in use", final: false }] } })
const thrOnly = save("quest", { ...quest(13), state: "stopped", ended: at, closed: true, cleaned: false,
  cleanup: { tries: 1, at, next: future, left: [{ kind: "thread", server: beta.id, thread: "t-13", why: "thread is active or protected (blocked)" }] } })
const srvFail = save("quest", { ...quest(14), state: "stopped", ended: at, closed: true, cleaned: false,
  cleanup: { tries: 1, at, next: future, left: [{ kind: "server", server: beta.id, why: "server does not answer" }] } })
show("server", { ...beta, load: { ...load, online: false } })
stop = watchCleanup(all("quest"), dispatchEnd)
show("server", beta)
await until(() => !!get("quest", srvFail.id)?.cleaned, "server failure quest did not wake on worker recovery")
await Bun.sleep(40)
assert.equal(get("quest", wtOnly.id)?.cleanup?.next, future, "worktree-only quest must not reset next on reconnect")
assert.equal(get("quest", wtOnly.id)?.cleanup?.tries, 1)
assert.equal(get("quest", thrOnly.id)?.cleanup?.next, future, "protected-thread quest must not reset next on reconnect")
assert.equal(get("quest", thrOnly.id)?.cleanup?.tries, 1)
stop()
remove("quest", wtOnly.id)
remove("quest", thrOnly.id)
remove("quest", srvFail.id)
drops = 0
console.log("returned(server) skipped worktree-only and protected-thread quests, woke server-failure quest")

// A real upload-pack changes registration after the locked pre-fetch listing.
// Only temporary clones and worktrees in this private HOME are touched.
for (const s of all("server")) if (s.id !== alpha.id) save("server", { ...s, on: false })
const repo = home + "/ichor/projects/test", tree = home + "/.t3/worktrees/builder"
mkdirSync(home + "/ichor/projects", { recursive: true })
mkdirSync(home + "/.t3/worktrees", { recursive: true })
function git(...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd: home })
  assert.equal(result.exitCode, 0, result.stderr.toString())
}
git("init", "-q", "-b", "main", p.url)
git("-C", p.url, "-c", "user.name=Trial", "-c", "user.email=trial@localhost", "commit", "-q", "--allow-empty", "-m", "base")
git("clone", "-q", p.url, repo)
git("-C", repo, "worktree", "add", "-q", "-b", "ichor/q109-1-test", tree, "origin/main")
const upload = home + "/upload"
writeFileSync(upload, `#!/bin/sh
set -e
if [ ! -e "$HOME/racing" ]; then
  git -C "$HOME/ichor/projects/test" worktree add -q --detach "$HOME/racing" HEAD
fi
exec git upload-pack "$@"
`, { mode: 0o700 })
git("-C", repo, "config", "remote.origin.uploadpack", upload)
byAgent.run = async (_, script, env) => {
  if (script.includes("thread list")) return ok("[]")
  if (env.PARKED !== undefined) { drops++; return ok("@ready") }
  assert.equal(env.QN, "109")
  const r = Bun.spawnSync(["bash", "-c", script], { cwd: home, env: { ...process.env, ...env } })
  return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
}
save("schedule", { ...schedule, on: false })
const race = save("quest", { ...quest(109), state: "stopped", closed: true, ended: at })
await cleanQuest(race)
const record = get("quest", race.id)!.cleanup!
assert.match(record.left[0]!.why, /Worktrees changed during fetch/)
assert(existsSync(tree))
assert.equal(record.tries, 1)
assert(record.next! > Date.now() && record.next! - record.at <= 3000)
assert.equal(cleanupTiming.waits[0], 600000)
console.log(record.left[0]!.why, "normal wait", cleanupTiming.waits[0], "persisted wait", record.next! - record.at)
stop = watchCleanup(all("quest"), dispatchEnd)
await until(() => !!get("quest", race.id)?.cleaned && !busy.has("end " + race.id), "restart did not honor the saved deadline")
stop()
assert.equal(get("quest", race.id)?.cleanup?.tries, 2)
assert(!existsSync(tree))
assert(existsSync(home + "/racing"))
assert.equal(drops, 1)
console.log("Fresh locked fetch after restart", get("quest", race.id)?.cleanup, "branch passes", drops)
