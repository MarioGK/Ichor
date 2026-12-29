/** A lost settle reply, a sleeping worker, and conflicting T3 evidence. No remote worker or engine tick. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Listed } from "../../src/t3.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-settle-verified-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, T3CODE_HOME: home + "/.t3", ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
delete process.env.TS_URL
delete process.env.TS_DATABASE
const { all, get, save, remove } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { watchCleanup } = await import("../../src/engine/cleanup-wake.ts")
const { settleFinishedQuestThreads } = await import("../../src/quest-thread.ts")
const { recoverTerminalThreads } = await import("../../src/cleanup.ts")
const { checkQuiet, mergeListAndShow, hasLiveDescendant, liveSnapshot } = await import("../../src/threads.ts")
const { fastListAllRepos } = await import("../../src/quest-thread-inventory.ts")
const at = Date.now() - 10_000, stamp = new Date(at).toISOString()
const p = save("project", { id: "p", name: "Demo", branch: "main", url: home, push: "ask", rule: "any",
  servers: [], models: { leader: "", party: "", judge: "", helper: "", god: "" } })
const schedule = save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 360 }, from: at })
const load = { at, online: true, cores: 4, load1: 0, freeGb: 1, totalGb: 2 }
const server = save("server", { id: "s", ssh: "s.invalid", on: true, load, agent: { joined: at } })
const ok = (data: unknown) => ({ ok: true, out: JSON.stringify(data), err: "" })
const fail = { ok: false, out: "", err: "unavailable", lost: true as const }
const checks: string[] = []
function check(name: string, result: boolean) {
  console.log(result ? "PASS" : "FAIL", name)
  if (!result) checks.push(name)
}
const row = (n: number) => ({ threadId: "member-" + n, title: "[Q" + n + "][T1][SCOUT] Example", branch: "ichor/q" + n + "-1-abc",
  projectId: "workspace", status: "completed", link: "", pendingRequestCount: 0, activeRunId: null, runCount: 1,
  settled: false, updatedAt: stamp, createdAt: stamp })
const seed = (n: number) => {
  const r = row(n)
  const q = save("quest", { id: "q" + n, project: p.id, n, title: "Example", goal: "G", at, state: "working",
    round: 1, threads: [r.threadId] } as Kept)
  save("task", { id: r.threadId, quest: q.id, n: 1, title: "Example", brief: "", role: "scout",
    after: [], state: "done", tries: 1, summary: "Saved report",
    run: { server: server.id, thread: r.threadId, branch: r.branch, link: "", started: at - 100, ended: at, model: "test" } } satisfies KeptTask)
  return { q, r }
}
const removeQuest = (n: number) => { remove("task", row(n).threadId); remove("quest", "q" + n) }
let n = 1
const pending = (thread: string) => all("routine").some(r => r.lifecyclePending?.some(item => item.thread === thread))
const receipt = (thread: string) => all("routine").flatMap(r => r.threads ?? []).filter(item => item.thread === thread).length
for (const [name, listed, shown, change] of [
  ["listed read-only", { readOnly: true }, {}],
  ["shown read-only", {}, { readOnly: true }],
  ["moved workspace", { movedTo: { threadId: "new" } }, {}],
  ["disputed pin", { pinned: true }, { pinned: false }],
  ["disputed snooze", { snoozed: true }, { snoozed: false }],
  ["changed parent", {}, { parentThreadId: "new" }],
  ["changed run count", {}, { runCount: 2 }],
  ["missing current run state", {}, { activeRunId: undefined }],
  ["queued message", {}, { queuedMessageCount: 1 }],
  ["worker reenrolled", {}, {}, () => save("server", { ...server, agent: { joined: at + 1 } })],
  ["worker revoked", {}, {}, () => save("server", { ...server, agent: { joined: at, revoked: true } })],
  ["uncontested", {}, {}],
] as const) {
  const { q, r } = seed(n)
  let requests = 0
  byAgent.run = async (_, script, env) => {
    if (env.FAST_INVENTORY) return ok({ ok: true, threads: [{ ...r, ...listed }] })
    if (script.includes("thread list")) return ok([{ ...r, ...listed }])
    if (script.includes("thread show")) { change?.(); return ok({ thread: { ...r, ...shown } }) }
    if (script.includes("thread settle")) { requests++; return ok({ threadId: r.threadId, settled: true }) }
    throw Error("Unexpected worker command")
  }
  await settleFinishedQuestThreads(q.id)
  check("open quest " + name, requests === (name === "uncontested" ? 1 : 0) && !pending(r.threadId))
  save("server", server)
  removeQuest(n++)
}
const now = Date.now()
const quiet = (t: Parameters<typeof checkQuiet>[0]) => checkQuiet(t, { now, minAgeMs: 0, minUpdatedMs: 0, checkSnoozed: true }).ok
for (const extra of [{ activeRunId: "active" }, { queuedMessages: ["later"] }, { readOnly: true }, { pendingApprovalCount: 1 },
  { movedTo: "new" }, { pendingRequestCount: -1 }, { waitingForInput: true }, { pendingBackgroundTasks: 1 }, { pinned: true }]) {
  const parent = row(20)
  const child = { ...row(21), ...extra, settled: true, parentThreadId: parent.threadId }
  const observed = { ...parent, ...extra } as Listed
  const fresh = { ...parent, waitingForInput: false, pendingBackgroundTasks: 0, pinned: false }
  const property = Object.keys(extra)[0]!
  check("scheduled " + property, !quiet(mergeListAndShow(observed, fresh)))
  check("settled child " + property, hasLiveDescendant(parent.threadId, [parent, child], liveSnapshot(), now))
}
{
  const { q, r } = seed(22)
  const terminal = save("quest", { ...q, state: "delivered", cleaned: true, closed: true, ended: at,
    cleanup: { tries: 7, at, left: [{ kind: "thread", server: server.id, thread: r.threadId, why: "busy" }] } })
  let sends = 0
  byAgent.run = async (_, script, env) => {
    if (env.FAST_INVENTORY) return ok({ ok: true, threads: [r] })
    if (script.includes("thread list")) return ok([r])
    if (script.includes("thread show")) {
      save("server", { ...server, ssh: "changed.invalid" })
      return ok({ thread: r })
    }
    if (script.includes("thread settle")) { sends++; return ok({ threadId: r.threadId, settled: true }) }
    throw Error("Unexpected worker command")
  }
  await recoverTerminalThreads(terminal, new Set([r.threadId]))
  const left = get("quest", terminal.id)?.cleanup?.left[0]
  check("replaced terminal worker never receives a stale settle or uses an inspection", sends === 0 && left?.kind === "thread" && !left.repairTries)
  save("server", server)
  removeQuest(22)
}
{
  const multi = { ...p, repos: [{ id: "extra", name: "Extra", url: home + "/extra", branch: "main" }] }
  let index = 0
  byAgent.run = async (_, script, env) => {
    if (env.FAST_INVENTORY) return ok({ ok: true, threads: [{ ...row(23), status: index++ ? "running" : "completed" }] })
    throw Error("Unexpected worker command")
  }
  check("conflicting duplicate inventory fails closed", await fastListAllRepos(server, multi) === undefined)
}

// Simulate a new process seeing interrupted submissions before their worker has returned.
// Only the timer delay is scaled. The production watcher still drives admission, locks and writes.
const original = setTimeout
globalThis.setTimeout = new Proxy(original, {
  apply(target, receiver, args) {
    if ([2_000, 5_000, 15_000].includes(args[1])) args[1] = 10
    return Reflect.apply(target, receiver, args)
  },
})
let shows = 0, sends = 0, offline = 0, inventories = 0, unknown = true
const completed = row(24), uncertain = row(25)
const intent = (r: typeof completed) => ({ title: r.title, server: server.id, thread: r.threadId })
byAgent.run = async (s, script, env) => {
  if (!s.on || s.load?.online === false) offline++
  if (env.FAST_INVENTORY || script.includes("thread list")) inventories++
  if (script.includes("thread show")) {
    shows++
    if (env.ID === uncertain.threadId && unknown) return fail
    return ok({ thread: { ...(env.ID === completed.threadId ? completed : uncertain), settled: true } })
  }
  if (script.includes("thread settle")) sends++
  return fail
}
save("server", { ...server, load: { ...load, online: false } })
save("routine", { id: "interrupted", project: "", kind: "threads", state: "done", at,
  lifecyclePending: [intent(completed), intent(uncertain)] })
const stop = watchCleanup([], () => { throw Error("Unexpected terminal cleanup") })
try {
  await Bun.sleep(30)
  check("startup leaves unreachable workers alone", !offline && !shows && pending(completed.threadId))
  save("schedule", { ...schedule, on: false })
  save("server", server)
  await Bun.sleep(30)
  check("disabled schedule leaves interrupted intents alone", !shows && pending(completed.threadId))
  save("schedule", schedule)
  const waitFor = async (test: () => boolean) => {
    for (const until = Date.now() + 300; !test() && Date.now() < until;) await Bun.sleep(3)
  }
  await waitFor(() => receipt(completed.threadId) === 1)
  check("confirmed receipt without a second mutation", receipt(completed.threadId) === 1 && !pending(completed.threadId))
  check("unconfirmed receipt remains pending", pending(uncertain.threadId) && !receipt(uncertain.threadId))
  unknown = false
  await waitFor(() => receipt(uncertain.threadId) === 1)
  check("retry after transport recovers without a second store event", receipt(uncertain.threadId) === 1 && !pending(uncertain.threadId))
  save("server", { ...server, load: { ...load, online: false } })
  const late = row(26)
  save("routine", { id: "late", project: "", kind: "threads", state: "done", at, lifecyclePending: [intent(late)] })
  const beforeReturn = shows
  byAgent.run = async (s, script, env) => {
    if (!s.on || s.load?.online === false) offline++
    if (script.includes("thread show") && env.ID === late.threadId) {
      shows++
      return ok({ thread: { ...late, settled: true } })
    }
    sends++
    return fail
  }
  await Bun.sleep(30)
  check("no probes against a disconnected worker", shows === beforeReturn && !offline && pending(late.threadId))
  save("server", server)
  await waitFor(() => receipt(late.threadId) === 1)
  check("worker return resolves only the missing receipt", shows === beforeReturn + 1 && receipt(late.threadId) === 1 && !pending(late.threadId))
  const done = shows
  await Bun.sleep(45)
  console.log(JSON.stringify({ shows, sends, offline, inventories }))
  check("no recurring receipt poll, no unrelated inventory or settlement", shows === done && !sends && !offline && !inventories)
} finally {
  stop()
  globalThis.setTimeout = original
}
assert.deepEqual(checks, [])
