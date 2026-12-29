/** Only public lifecycle entry points, including on the pre-repair engine. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Ran } from "../../src/servers.ts"
import type { AgentRun, LeftOver } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-repairs-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, T3CODE_HOME: home + "/.t3", ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const { all, get, save, saveQuiet, show } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { recoverRepairs } = await import("../../src/cleanup.ts")
const { dispatchEnd } = await import("../../src/quests.ts")
const { watchCleanup } = await import("../../src/engine/cleanup-wake.ts")
const at = Date.now() - 10_000, stamp = new Date(at).toISOString()
const schedule = save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 30 }, from: at })
const load = { at, online: true, cores: 4, load1: 0, freeGb: 1, totalGb: 2 }
const husk = save("server", { id: "husk", on: true, ssh: "husk.invalid", load })
save("server", { ...husk, id: "other", ssh: "other.invalid" })
const repo = home + "/ichor/projects/test", root = home + "/.t3/worktrees"
const project = save("project", { id: "test", name: "Test", branch: "main", url: home + "/origin", push: "ask",
  rule: "any", servers: [], models: { leader: "", party: "", judge: "", helper: "", god: "" } })
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd: home })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString().trim()
}
mkdirSync(root, { recursive: true })
mkdirSync(home + "/ichor/projects", { recursive: true })
git("init", "-q", "-b", "main", project.url)
const commits = ["builder", "repair"].map(message => {
  git("-C", project.url, "commit", "-q", "--allow-empty", "-m", message)
  return git("-C", project.url, "rev-parse", "HEAD")
})
git("clone", "-q", project.url, repo)
const rows = new Map<string, ReturnType<typeof member>>()
function member(n: number, i: number) {
  const threadId = "thread-" + n + "-" + i
  return { threadId, title: `[Q${n}][T${i}][BUILDER] Work`, branch: `ichor/q${n}-${i}-abcde`, worktreePath: root + "/" + threadId,
    status: "completed", projectId: "workspace", link: "", createdAt: stamp, updatedAt: stamp, settled: false,
    activeRunId: null, pendingRequestCount: 0, runCount: 2 }
}
const unrelated: LeftOver = { kind: "worktree", path: root + "/personal", server: "other", final: true, why: "locked" }
function seed(n: number, pairs: number[][], cleaned = true) {
  const quest = "q" + n, agents: AgentRun[] = [], left: LeftOver[] = [unrelated]
  for (const pair of pairs) {
    const row = member(n, pair[0]!), thread = row.threadId
    rows.set(thread, row)
    git("-C", repo, "worktree", "add", "-q", "-b", row.branch, row.worktreePath, "origin/main")
    left.push({ kind: "thread", server: husk.id, thread, title: row.title, why: "thread is active or protected" },
      { kind: "worktree", server: husk.id, path: row.worktreePath, why: "its thread is not settled", final: false })
    pair.forEach((number, i) => {
      const run = { server: husk.id, thread, link: "", model: "test", branch: row.branch, started: at + 100 * i, ended: at + 100 * i + 50,
        ...(i && { seen: "prior answer", seenCount: 1 }) }
      if (!i) agents.push({ ...run, n: number, role: "builder", state: "done", ended: at + 150 })
      const task: KeptTask = { id: quest + "-" + number, n: number, quest, title: "Work", brief: "Work", after: [], role: i ? "repair" : "builder",
        state: "done", tries: 1, run, commit: commits[i], proved: commits[i], together: !!i }
      save("task", task)
    })
  }
  const delivered: Kept = { id: quest, n, project: project.id, title: "Work", goal: "Work", state: "delivered", closed: true,
    cleaned, at, ended: at + 500, round: 1, agents, threads: agents.map(a => a.thread), commit: commits[1],
    cleanup: { tries: 7, at, left, ...(!cleaned && { next: Date.now() + 60_000 }) } }
  return save("quest", delivered)
}
const events: string[] = [], settlements: string[] = [], folders: string[] = [], unexpected: string[] = []
const ok = (out = "") => ({ ok: true, out, err: "" })
let unavailable = false, locked = ""
let folderReply: Ran | undefined
let child = "", foreign = "", race = "", changed = "", dirty = ""
byAgent.run = async (s, script, env, _, __, recheck) => {
  if (s.id !== husk.id) unexpected.push(s.id)
  const id = env.ID!
  if (script.includes("thread list")) {
    events.push("list")
    if (unavailable) return { ok: false, lost: true, out: "", err: "worker unavailable" }
    const list: object[] = [...rows.values()]
    if (child) list.push({ threadId: "child", parentThreadId: child, projectId: "workspace", status: "running", title: "Child" })
    return ok(JSON.stringify(list))
  }
  if (script.includes("thread show")) {
    events.push("show " + id)
    const row = rows.get(id)
    return ok(JSON.stringify({ thread: { ...row, ...(id === foreign && { projectId: "another" }) }, messages: [] }))
  }
  if (script.includes("thread settle")) {
    settlements.push(id)
    events.push("settle " + id)
    rows.get(id)!.settled = true
    return ok()
  }
  if (script.includes("echo @saved")) {
    events.push(env.BRANCH + " " + env.COMMIT)
    if (env.BRANCH === race) saveQuiet("task", { ...get("task", "q140-16")!, proved: commits[0] } as KeptTask)
    if (env.BRANCH === changed) rows.get("thread-140-7")!.runCount++
    if (env.BRANCH === dirty) writeFileSync(env.WT! + "/unsaved", "keep")
  } else if (env.REPAIR_BRANCH) {
    recheck?.()
    folders.push(env.REPAIR_BRANCH)
    if (folderReply) return folderReply
  } else if (env.FAST_INVENTORY) {
    return { ok: false, out: "", err: "unavailable" }
  } else {
    unexpected.push("unscoped cleanup")
    return { ok: false, out: "", err: "unexpected command" }
  }
  // Hold the actual project lock in a separate file description while
  // running the unchanged verification script.
  const prefix = locked && locked === env.BRANCH ? 'exec 8>>"$HOME/ichor/projects/$ID.lock"\nflock -x 8\n' : ""
  const r = Bun.spawnSync(["bash", "-c", prefix + script], { cwd: home, env: { ...process.env, ...env } })
  return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
}
async function until(done: () => boolean, message: string) {
  for (const end = Date.now() + 8000; !done(); ) {
    assert(Date.now() < end, message + " " + JSON.stringify(events))
    await Bun.sleep(10)
  }
}
const record = (n: number) => get("quest", "q" + n)!.cleanup!
const q = seed(138, [[2, 13], [9, 15]])
const personal = member(138, 30)
rows.set(personal.threadId, personal)
const unrelatedQuest: Kept = { ...q, id: "unrelated", n: 222, threads: [], agents: [], cleanup: { tries: 7, at, left: [unrelated] } }
save("quest", unrelatedQuest)
let stop = watchCleanup(all("quest"), dispatchEnd)
await until(() => record(138).left.length === 1, "Delivered Husk pairs stayed protected after listener startup")
stop()
assert.deepEqual(record(138).left, [unrelated])
assert.equal(record(138).tries, 7)
assert.deepEqual(settlements, ["thread-138-2", "thread-138-9"])
for (const id of settlements) {
  const row = rows.get(id)!
  const first = events.indexOf(row.branch + " " + commits[0]), last = events.indexOf(row.branch + " " + commits[1])
  const fresh = events.indexOf("list", last + 1), detail = events.indexOf("show " + id, fresh + 1)
  assert(first >= 0 && last > first && fresh > last && detail > fresh && events.indexOf("settle " + id) > detail)
  assert(!existsSync(row.worktreePath))
}
console.log("Startup recovered both Husk pairs", events, folders)
const delayed = seed(139, [[2, 13]], false)
rows.get("thread-139-2")!.settled = true
show("server", { ...husk, load: { ...load, online: false } })
const reads = events.length
stop = watchCleanup(all("quest"), dispatchEnd)
await Bun.sleep(30)
assert.equal(events.length, reads)
show("server", husk)
show("server", husk)
await until(() => record(139).left.length === 1, "Returning worker did not clear an already settled checkout")
assert.equal(record(139).next, delayed.cleanup!.next)
assert.equal(settlements.length, 2)
stop()
console.log("Delayed checkout cleared without repeating settlement or delivery", record(139))

const protectedQuest = seed(140, Array.from({ length: 9 }, (_, i) => [i + 1, i + 11]))
const row = (i: number) => rows.get("thread-140-" + i)!
dirty = row(1).branch
git("-C", row(2).worktreePath, "commit", "-q", "--allow-empty", "-m", "local only")
child = row(3).threadId
foreign = row(4).threadId
save("schedule", { ...schedule, keep: [row(5).threadId] })
race = row(6).branch
changed = row(7).branch
save("task", { id: "pending", n: 20, quest: protectedQuest.id, state: "waiting", title: "Start", brief: "", tries: 0, after: [],
  workerStart: { server: husk.id, model: "test", key: "pending", token: "pending", title: row(8).title,
    branch: row(8).branch, base: "origin/main", had: 0 } } as KeptTask)
stop = watchCleanup(all("quest"), dispatchEnd)
await until(() => !existsSync(row(9).worktreePath), "Protected members blocked an eligible sibling")
await until(() => !record(140).left.some(x => x.kind === "thread" && x.thread === row(9).threadId), "Missing durable progress")
stop()
assert.deepEqual(settlements.slice(2), [row(9).threadId])
assert.equal(folders.length, 4)
for (let i = 1; i <= 8; i++) assert(existsSync(row(i).worktreePath))
assert(!personal.settled)
assert.deepEqual(unexpected, [])
console.log("Dirty, unpushed, descendant, foreign, Take back, changed proof, changed T3 and pending launch retained", record(140).left.length)

function tries(n: number) {
  const item = record(n).left.find(x => x.kind === "thread")
  assert(item?.kind === "thread")
  return item.repairTries ?? 0
}

// No charge for an unavailable list. An admitted but lock-blocked probe
// must return its reservation before a restart, without spinning.
const busy = seed(142, [[2, 13]])
unavailable = true
const beforeList = events.length
stop = watchCleanup([busy], dispatchEnd)
await until(() => events.length > beforeList, "Missing initial inventory")
await Bun.sleep(50)
stop()
assert.equal(tries(142), 0)
assert.deepEqual(events.slice(beforeList), ["list"])
unavailable = false
locked = member(142, 2).branch
stop = watchCleanup([get("quest", busy.id)!], dispatchEnd)
await until(() => events.includes(locked + " " + commits[0]) && tries(142) === 0, "Busy lock spent a recovery attempt")
await Bun.sleep(50)
stop()
assert.equal(events.filter(e => e === locked + " " + commits[0]).length, 1)
assert(!rows.get("thread-142-2")!.settled)
locked = ""
stop = watchCleanup([get("quest", busy.id)!], dispatchEnd)
await until(() => record(142).left.length === 1, "Lock release did not restore cleanup")
stop()
assert.deepEqual(record(142).left, [unrelated])
assert.equal(settlements.filter(id => id === "thread-142-2").length, 1)
console.log("Inventory loss and a real busy Git lock preserved recovery", events.slice(beforeList))

// A confirmed settlement survives folder contention. The next pass
// rechecks the checkout without spending another settlement or losing a try.
const racing = seed(146, [[2, 13]])
const target = rows.get("thread-146-2")!
const fetchRace = { ok: false, out: "", err: "Worktrees changed during fetch\n" }
const retryFolder = (path: string) => ok(`@retry worktree changed or is in use\t${path}\n@done\n`)
for (const [reply, expected] of [
  [fetchRace, 0], [retryFolder(target.worktreePath), 0], [fetchRace, 0],
  [retryFolder(target.worktreePath + "-other"), 1], [{ ...fetchRace, lost: true }, 2],
] as const) {
  folderReply = reply
  const count: number = folders.length
  stop = watchCleanup([get("quest", racing.id)!], dispatchEnd)
  await until(() => folders.length > count, "Missing repair folder check")
  await Bun.sleep(50)
  stop()
  assert.equal(tries(146), expected, JSON.stringify(reply))
  assert.equal(folders.length, count + 1)
  assert(target.settled && existsSync(target.worktreePath))
}
folderReply = undefined
stop = watchCleanup([get("quest", racing.id)!], dispatchEnd)
await until(() => record(146).left.length === 1, "Folder contention exhausted recovery")
stop()
assert.deepEqual(record(146).left, [unrelated])
assert(!existsSync(target.worktreePath))
assert.equal(settlements.filter(id => id === target.threadId).length, 1)
console.log("Three folder deferrals, two charged uncertain replies, one settlement", record(146))

// Only an old exhausted record with a pending ordinary deadline can
// advance. A held checkout must not repeat on subsequent startups.
const legacy = seed(143, [[2, 13], [9, 15]], false)
dirty = member(143, 9).branch
const exhausted = save("quest", { ...legacy, cleanup: { ...legacy.cleanup!,
  left: legacy.cleanup!.left.map(item => item.kind === "thread" ? { ...item, repairTries: 3 } : item) } })
stop = watchCleanup([exhausted], dispatchEnd)
await until(() => record(143).left.length === 3 && events.includes(dirty + " " + commits[0]), "Legacy ordinary pass did not run")
stop()
assert.equal(tries(143), 3)
assert.equal(record(143).next, legacy.cleanup!.next)
assert.equal(record(143).tries, legacy.cleanup!.tries)
assert.deepEqual(record(143).left[0], unrelated)
assert.equal(settlements.filter(id => id === "thread-143-2").length, 1)
const afterLegacy = events.length
stop = watchCleanup([get("quest", legacy.id)!], dispatchEnd)
await Bun.sleep(50)
stop()
assert.equal(events.length, afterLegacy)
console.log("Early ordinary cleanup left the original deadline and capped dirty member intact", record(143))

// A restart or reconnect can accelerate a retry, never replenish the budget.
const retry = seed(141, [[2, 13]])
dirty = member(141, 2).branch
const probes = () => events.filter(e => e === dirty + " " + commits[0]).length
for (let i = 1; i <= 3; i++) {
  stop = watchCleanup([get("quest", retry.id)!], dispatchEnd)
  await until(() => probes() === i, "Missing bounded attempt " + i)
  await Bun.sleep(25)
  assert.equal(tries(141), i)
  assert.equal(probes(), i, "cleanup's own write triggered another attempt")
  stop()
}
stop = watchCleanup([get("quest", retry.id)!], dispatchEnd)
show("server", { ...husk, load: { ...load, online: false } })
show("server", husk)
await Bun.sleep(50)
stop()
assert.equal(probes(), 3)
assert.equal(record(141).tries, 7)
assert.equal(tries(141), 3)
assert.deepEqual(unexpected, [])
console.log("Dirty checkout remained protected across restarts and worker return", probes())

// The first race follows a confirmed settlement. The next inventory sees
// the receipt's settled thread, but the exact checkout is still in use.
const folderQuest = seed(144, [[2, 13]])
const folderTarget = rows.get("thread-144-2")!
const inspectFolder = () => recoverRepairs(get("quest", folderQuest.id)!, new Set([folderTarget.threadId]))
const changedList = { ok: false, out: "", err: "Worktrees changed during fetch\n" }
for (const reply of [changedList, ok(`@retry worktree changed or is in use\t${folderTarget.worktreePath}\n@done\n`)]) {
  folderReply = reply
  const outcome = await inspectFolder()
  console.log("Folder contention", folderReply.err || folderReply.out, outcome, tries(144))
  assert.equal(outcome, "deferred")
  assert.equal(tries(144), 0)
  assert(folderTarget.settled && existsSync(folderTarget.worktreePath))
}
folderReply = { ...changedList, lost: true }
assert.equal(await inspectFolder(), "held")
assert.equal(tries(144), 1)
folderReply = ok(`@retry origin history changed\t${folderTarget.worktreePath}-other\n@done\n`)
assert.equal(await inspectFolder(), "held")
assert.equal(tries(144), 2)
folderReply = undefined
stop = watchCleanup([get("quest", folderQuest.id)!], dispatchEnd)
await until(() => record(144).left.length === 1, "Restart stranded the settled checkout")
stop()
assert.deepEqual(record(144).left, [unrelated])
assert(!existsSync(folderTarget.worktreePath))
assert.equal(settlements.filter(id => id === folderTarget.threadId).length, 1)
assert.equal(folders.filter(branch => branch === folderTarget.branch).length, 5)
assert.deepEqual(unexpected, [])
console.log("Lost and wrong-path replies charged, restart cleared the folder after one settlement", record(144))

// Phase 2: Already-cleaned delivered/stopped quest with a non-repair leftover thread
// settles the thread on startup without touching worktrees or exceeding the 3-try cap.
{
  const nonRepairRow = member(148, 1)
  nonRepairRow.runCount = 1
  rows.set(nonRepairRow.threadId, nonRepairRow)
  git("-C", repo, "worktree", "add", "-q", "-b", nonRepairRow.branch, nonRepairRow.worktreePath, "origin/main")
  const tRun = { server: husk.id, thread: nonRepairRow.threadId, link: "", model: "test", branch: nonRepairRow.branch, started: at, ended: at + 50 }
  save("task", {
    id: "q148-1", n: 1, quest: "q148", title: "Work", brief: "Work", after: [], role: "builder",
    state: "done", tries: 1, run: tRun, commit: commits[0], proved: commits[0],
  } as KeptTask)
  const cleanedQ = save("quest", {
    id: "q148", n: 148, project: project.id, title: "Work", goal: "Work", state: "delivered", closed: true,
    cleaned: true, at, ended: at + 500, round: 1,
    agents: [{ ...tRun, n: 1, role: "builder", state: "done" }],
    threads: [nonRepairRow.threadId], commit: commits[0],
    cleanup: {
      tries: 7, at,
      left: [
        unrelated,
        { kind: "thread", server: husk.id, thread: nonRepairRow.threadId, title: nonRepairRow.title, why: "thread is active or protected" },
      ],
    },
  } as Kept)
  const foldersBefore = folders.length
  stop = watchCleanup([cleanedQ], dispatchEnd)
  await until(() => record(148).left.length === 1, "Cleaned terminal quest non-repair leftover thread did not settle")
  stop()
  assert.deepEqual(record(148).left, [unrelated])
  assert(nonRepairRow.settled, "Non-repair leftover thread must be settled")
  assert.equal(folders.length, foldersBefore, "recoverTerminalThreads must never remove worktrees")
  assert(existsSync(nonRepairRow.worktreePath), "recoverTerminalThreads must leave checkout untouched")
  assert.deepEqual(unexpected, [])
  console.log("Cleaned terminal quest non-repair leftover thread settled without touching folder", record(148))
}

// Phase 3: recoverTerminalThreads strict inventory, identity matching, and renewed final guard after intent persistence.
{
  const { recoverTerminalThreads } = await import("../../src/cleanup.ts")
  const seedNonRepair = (n: number) => {
    const row = member(n, 1)
    row.runCount = 1
    rows.set(row.threadId, row)
    git("-C", repo, "worktree", "add", "-q", "-b", row.branch, row.worktreePath, "origin/main")
    const tRun = { server: husk.id, thread: row.threadId, link: "", model: "test", branch: row.branch, started: at, ended: at + 50 }
    save("task", {
      id: `q${n}-1`, n: 1, quest: `q${n}`, title: "Work", brief: "Work", after: [], role: "builder",
      state: "done", tries: 1, run: tRun, commit: commits[0], proved: commits[0],
    } as KeptTask)
    const q = save("quest", {
      id: `q${n}`, n, project: project.id, title: "Work", goal: "Work", state: "delivered", closed: true,
      cleaned: true, at, ended: at + 500, round: 1,
      agents: [{ ...tRun, n: 1, role: "builder", state: "done" }],
      threads: [row.threadId], commit: commits[0],
      cleanup: {
        tries: 7, at,
        left: [
          unrelated,
          { kind: "thread", server: husk.id, thread: row.threadId, title: row.title, why: "thread is active or protected" },
        ],
      },
    } as Kept)
    return { q, row }
  }

  // 3a. Missing checkout / missing inventory row must defer (not clear cleanup.left or settle)
  {
    const { q, row } = seedNonRepair(149)
    const beforeSettles = settlements.length
    const beforeFolders = folders.length
    const origRun = byAgent.run!
    byAgent.run = async (s, script, env, stdin, ms, recheck) => {
      if (script.includes("thread list")) {
        // Strict CLI exits non-zero when checkout is missing; loose CLI returns [].
        if (script.includes("exit 1")) return { ok: false, out: "", err: "missing checkout" }
        return ok("[]")
      }
      return origRun(s, script, env, stdin, ms, recheck)
    }
    const res = await recoverTerminalThreads(get("quest", q.id)!, new Set([row.threadId]))
    byAgent.run = origRun
    assert.equal(res, "deferred", `missing checkout must defer, got ${String(res)}`)
    assert.equal(settlements.length, beforeSettles, "missing checkout must send zero settle commands")
    assert.equal(record(149).left.length, 2, "missing checkout must retain leftover evidence")
    assert.equal(folders.length, beforeFolders)
    assert(existsSync(row.worktreePath), "folder must remain untouched")
  }

  // 3b. Conflicting projectId, title, or branch in thread show must hold with zero settle commands
  for (const [n, patch] of [
    [150, { projectId: "other-workspace" }],
    [151, { title: "[Q999][T1][BUILDER] Different" }],
    [152, { branch: "ichor/q999-1-other" }],
  ] as const) {
    const { q, row } = seedNonRepair(n)
    const beforeSettles: number = settlements.length
    const beforeFolders: number = folders.length
    const origRun: NonNullable<typeof byAgent.run> = byAgent.run!
    byAgent.run = async (s, script, env, stdin, ms, recheck) => {
      if (script.includes("thread show") && env.ID === row.threadId) {
        return ok(JSON.stringify({ thread: { ...row, ...patch }, messages: [] }))
      }
      return origRun(s, script, env, stdin, ms, recheck)
    }
    await recoverTerminalThreads(get("quest", q.id)!, new Set([row.threadId]))
    byAgent.run = origRun
    assert.equal(settlements.length, beforeSettles, `conflict ${JSON.stringify(patch)} must send zero settle commands`)
    assert(!row.settled, `conflict ${JSON.stringify(patch)} must keep thread unsettled`)
    assert.equal(record(n).left.length, 2, `conflict ${JSON.stringify(patch)} must retain leftover evidence`)
    assert.equal(folders.length, beforeFolders)
    assert(existsSync(row.worktreePath))
  }

  // 3c. New active claim / block arriving during intent persistence must abort settleQuestThread before submission
  {
    const { q, row } = seedNonRepair(153)
    const beforeSettles = settlements.length
    const beforeFolders = folders.length
    let injected = false
    const { listen } = await import("../../src/store.ts")
    const off = listen(c => {
      if (injected || c.kind !== "routine" || !("doc" in c)) return
      if (!c.doc.lifecyclePending?.some(x => x.thread === row.threadId)) return
      injected = true
      save("quest", { id: "q-active-153", n: 953, project: project.id, title: "Active", goal: "G", state: "working", at, round: 1 } as Kept)
      save("task", {
        id: "q-active-153-1", n: 1, quest: "q-active-153", title: "Active", brief: "Active", state: "running", tries: 1, after: [],
        run: { server: husk.id, thread: row.threadId, branch: row.branch, link: "", model: "test", started: at },
      } as KeptTask)
    })
    await recoverTerminalThreads(get("quest", q.id)!, new Set([row.threadId]))
    off()
    assert(injected, "test must inject active claim during intent persistence")
    assert.equal(settlements.length, beforeSettles, "new active claim during intent persistence must send zero settle commands")
    assert(!row.settled, "thread must stay unsettled when active claim arrives during intent persistence")
    assert.equal(record(153).left.length, 2, "leftover evidence must be retained")
    assert.equal(folders.length, beforeFolders)
    assert(existsSync(row.worktreePath), "folder must remain untouched")
  }
  console.log("Targeted terminal recovery strict inventory, conflict checks, and post-intent guard passed")
}
