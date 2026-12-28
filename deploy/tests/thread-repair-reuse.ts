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

// --- Option A1: finished [LEADER], repair-on-repair, model fallback, open-quest reuse, terminal lost, superseded ---
const { eligibility } = await import("../../src/thread-eligibility.ts")
const { completedRepairReuse } = await import("../../src/thread-repair-reuse.ts")

const c1 = "1".repeat(40), c2 = "2".repeat(40)
const mkBaseOpenQuest = (state: Kept["state"] = "working"): Kept => ({
  id: "q-open", n: 200, project: p.id, title: "Open", goal: "Ship", state, round: 1, at: 1,
  threads: [], agents: [],
})

// 1. Finished [LEADER] eligible in working and asking; protected in planning or pending state
for (const state of ["working", "asking", "judging", "push?"] as const) {
  const lq = mkBaseOpenQuest(state)
  const lRun = { thread: "leader-200", branch: "ichor/q200-plan-1", server: "husk", model: "test", link: "", started: 10, ended: 20 }
  lq.leader = lRun
  lq.threads = [lRun.thread]
  lq.agents = [{ ...lRun, role: "leader", state: "done" }]
  const res = eligibility({ projects: [p], quests: [lq], tasks: [], routines: [] }, { questId: lq.id })
  const entry = res.completions.get(lRun.thread)
  assert.equal(entry?.finishedLeader, true, `finished leader must be eligible in ${state}`)
  assert.equal(entry?.tag, "[Q200][LEADER]")
  assert(!res.blocked.has(lRun.thread), `finished leader must not be blocked in ${state}`)
}
for (const [label, mutate] of [
  ["planning", (lq: Kept) => { lq.state = "planning" }],
  ["toolAsking", (lq: Kept) => { lq.leader!.toolAsking = true }],
  ["active turn", (lq: Kept) => { lq.leader!.turn = { id: "turn-1", at: 21 } as unknown as Kept["leader"] extends infer R ? R extends { turn?: infer T } ? T : never : never }],
  ["sending prompt", (lq: Kept) => { lq.leader!.asked = { state: "sending" } as Kept["leader"] extends infer R ? R extends { asked?: infer A } ? A : never : never }],
  ["unset leader.ended", (lq: Kept) => { delete lq.leader!.ended }],
  ["mismatched leader.ended", (lq: Kept) => { lq.leader!.ended = 21 }],
  ["mismatched leader.server", (lq: Kept) => { lq.leader!.server = "other" }],
  ["mismatched leader.branch", (lq: Kept) => { lq.leader!.branch = "ichor/q200-plan-2" }],
] as const) {
  const lq = mkBaseOpenQuest("asking")
  const lRun = { thread: "leader-200", branch: "ichor/q200-plan-1", server: "husk", model: "test", link: "", started: 10, ended: 20 }
  lq.leader = { ...lRun }
  lq.threads = [lRun.thread]
  lq.agents = [{ ...lRun, role: "leader", state: "done" }]
  mutate(lq)
  const res = eligibility({ projects: [p], quests: [lq], tasks: [], routines: [] }, { questId: lq.id })
  assert(!res.completions.has(lRun.thread), `leader must stay protected: ${label}`)
}

// 2. Repair-on-repair thread reuse (both terminal and open) and model fallback
const mkRepairOnRepair = (state: Kept["state"], ended?: number) => {
  const rq: Kept = {
    id: "q-ror", n: 201, project: p.id, title: "RoR", goal: "Fix", state, round: 1, at: 1,
    ...(ended !== undefined && { ended }),
    threads: ["rep-5"],
    agents: [{ thread: "rep-5", branch: "ichor/q201-5-abcde", server: "husk", model: "orig", started: 10, ended: 40, role: "repair", n: 5, state: "done" }],
  }
  const rt: KeptTask[] = [
    { id: "q-ror-5", n: 5, quest: rq.id, title: "R1", brief: "R1", state: "done", tries: 1, after: [],
      role: "repair", together: true, commit: c1, proved: c1,
      run: { thread: "rep-5", branch: "ichor/q201-5-abcde", server: "husk", model: "orig", link: "", started: 10, ended: 20, seen: "a", seenCount: 1 } },
    { id: "q-ror-8", n: 8, quest: rq.id, title: "R2", brief: "R2", state: "done", tries: 1, after: [],
      role: "repair", together: true, commit: c2, proved: c2,
      run: { thread: "rep-5", branch: "ichor/q201-5-abcde", server: "husk", model: "fallback", link: "", started: 30, ended: 40, seen: "b", seenCount: 2 } },
  ]
  return { rq, rt }
}
{
  const { rq, rt } = mkRepairOnRepair("delivered", 100)
  const reuse = completedRepairReuse(rq, rt, "rep-5")
  assert(reuse, "repair-on-repair with model fallback must qualify")
  assert.deepEqual(reuse.commits, [c1, c2])
  const emptyModel = structuredClone(rt)
  emptyModel[1]!.run!.model = ""
  assert.equal(completedRepairReuse(rq, emptyModel, "rep-5"), undefined, "empty model must be rejected")
  const badRole = structuredClone(rq)
  badRole.agents![0]!.role = "builder"
  assert.equal(completedRepairReuse(badRole, rt, "rep-5"), undefined, "mismatched agent.role must be rejected")
  const badBuilderTogether = structuredClone({ rq, rt })
  badBuilderTogether.rq.agents![0]!.role = "builder"
  badBuilderTogether.rt[0]!.role = "builder"
  assert.equal(completedRepairReuse(badBuilderTogether.rq, badBuilderTogether.rt, "rep-5"), undefined, "first builder with together must be rejected")
  // stopped terminal quest qualifies
  const stopped = mkRepairOnRepair("stopped", 100)
  assert(completedRepairReuse(stopped.rq, stopped.rt, "rep-5"), "stopped quest repair reuse must qualify")
  const stopSnap = collectStoreThreads({ projects: [p], quests: [stopped.rq], tasks: stopped.rt, routines: [] })
  assert(stopSnap.repairReuses.has("rep-5"))
  assert(!stopSnap.blocked.has("rep-5"))
}

// 3. Open-quest completed repair reuse settles promptly without polluting terminal repairReuses
for (const state of ["working", "judging"] as const) {
  const { rq, rt } = mkRepairOnRepair(state)
  for (const order of [rt, [...rt].reverse()]) {
    const snap = collectStoreThreads({ projects: [p], quests: [rq], tasks: order, routines: [] }, { questId: rq.id })
    assert(!snap.blocked.has("rep-5"), `open-quest repair reuse must not be blocked in ${state}`)
    assert.equal(snap.repairReuses.size, 0, "open-quest repair reuse must NOT pollute terminal repairReuses")
    const entry = snap.completions.get("rep-5")
    assert.equal(entry?.reusedRepair, true)
    assert.equal(entry?.tag, "[Q201][T5][REPAIR]")
    assert.equal(entry?.task, "q-ror-8")
    assert.equal(entry?.commit, c2)
    assert.equal(entry?.ended, 40)
  }
  // without lifecycle, open-quest reuse stays blocked
  const nonLife = collectStoreThreads({ projects: [p], quests: [rq], tasks: rt, routines: [] })
  assert(nonLife.blocked.has("rep-5"))
  assert(!nonLife.completions.has("rep-5"))
}
{
  // builder + repair reuse on open quest uses original [BUILDER] tag
  const { rq, rt } = mkRepairOnRepair("working")
  rq.agents![0]!.role = "builder"
  rt[0]!.role = "builder"
  delete rt[0]!.together
  const snap = collectStoreThreads({ projects: [p], quests: [rq], tasks: rt, routines: [] }, { questId: rq.id })
  assert.equal(snap.completions.get("rep-5")?.tag, "[Q201][T5][BUILDER]")
  assert.equal(snap.completions.get("rep-5")?.reusedRepair, true)
  // blocked in asking
  const asking = { ...rq, state: "asking" as const }
  const askSnap = collectStoreThreads({ projects: [p], quests: [asking], tasks: rt, routines: [] }, { questId: rq.id })
  assert(!askSnap.completions.has("rep-5"))
  // blocked when latest peer is retrying / parked / active
  for (const mutate of [
    (x: KeptTask[]) => { x[1]!.retryRun = true },
    (x: KeptTask[]) => { x[1]!.parked = { thread: "rep-5" } },
    (x: KeptTask[]) => { x[1]!.run!.toolAsking = true },
    (x: KeptTask[]) => { delete x[1]!.run!.ended },
  ]) {
    const copy = structuredClone(rt)
    mutate(copy)
    const bad = collectStoreThreads({ projects: [p], quests: [rq], tasks: copy, routines: [] }, { questId: rq.id })
    assert(!bad.completions.has("rep-5"))
    assert(bad.blocked.has("rep-5"))
  }
}

// 4. Terminal quest with ended lost agent / lostTasks is not permanently blocked
for (const state of ["delivered", "stopped"] as const) {
  const tq: Kept = {
    id: "q-lost-" + state, n: 202, project: p.id, title: "Lost", goal: "End", state, round: 1, at: 1, ended: 100,
    threads: ["lost-a", "lost-t"],
    agents: [{ thread: "lost-a", branch: "ichor/q202-1-abcde", server: "husk", model: "test", started: 10, ended: 20, role: "builder", n: 1, state: "lost" }],
    lostTasks: [{ n: 2, title: "Gone", run: { thread: "lost-t", branch: "ichor/q202-2-abcde", server: "husk", model: "test", link: "", started: 10, ended: 25 } } as unknown as NonNullable<Kept["lostTasks"]>[number]],
  }
  const snap = eligibility({ projects: [p], quests: [tq], tasks: [], routines: [] })
  assert(!snap.blocked.has("lost-a"), `ended lost agent on ${state} must not block`)
  assert(!snap.blocked.has("lost-t"), `ended lostTask on ${state} must not block`)
  // non-ended still blocked
  tq.agents![0]!.ended = undefined
  tq.lostTasks![0]!.run!.ended = undefined
  const blockedSnap = eligibility({ projects: [p], quests: [tq], tasks: [], routines: [] })
  assert(blockedSnap.blocked.has("lost-a"), `non-ended lost agent on ${state} must block`)
  assert(blockedSnap.blocked.has("lost-t"), `non-ended lostTask on ${state} must block`)
}
{
  const oq = mkBaseOpenQuest("working")
  oq.threads = ["lost-a", "lost-t"]
  oq.agents = [{ thread: "lost-a", branch: "ichor/q200-1-abcde", server: "husk", model: "test", started: 10, ended: 20, role: "builder", n: 1, state: "lost" }]
  oq.lostTasks = [{ n: 2, title: "Gone", run: { thread: "lost-t", branch: "ichor/q200-2-abcde", server: "husk", model: "test", link: "", started: 10, ended: 25 } } as unknown as NonNullable<Kept["lostTasks"]>[number]]
  const snap = eligibility({ projects: [p], quests: [oq], tasks: [], routines: [] })
  assert(snap.blocked.has("lost-a"), "open quest lost agent must still block")
  assert(snap.blocked.has("lost-t"), "open quest lostTask must still block")
}

// 5. Superseded/replaced failed task thread on open quest
{
  const sq = mkBaseOpenQuest("working")
  const oldRun = { thread: "old-7", branch: "ichor/q200-7-oldbr", server: "husk", model: "test", link: "", started: 10, ended: 20 }
  const curRun = { thread: "cur-7", branch: "ichor/q200-7-newbr", server: "husk", model: "test", link: "", started: 30 }
  sq.threads = [oldRun.thread, curRun.thread]
  sq.agents = [
    { ...oldRun, role: "builder", n: 7, state: "failed" },
    { ...curRun, role: "builder", n: 7, state: "running" },
  ]
  const curTask: KeptTask = { id: "q-open-7", n: 7, quest: sq.id, title: "T7", brief: "T7", state: "running", tries: 2, after: [], role: "builder", run: curRun }
  const snap = eligibility({ projects: [p], quests: [sq], tasks: [curTask], routines: [] }, { questId: sq.id })
  assert(!snap.blocked.has("old-7"), "superseded failed thread must not be blocked")
  assert.equal(snap.completions.get("old-7")?.tag, "[Q200][T7][BUILDER]")
  assert(snap.blocked.has("cur-7"), "active replacement must stay blocked")

  // Blocked if task has retry/parked/failedRepair/workerStart
  for (const mutate of [
    (t: KeptTask) => { t.retryRun = true },
    (t: KeptTask) => { t.parked = { thread: "other-p" } },
    (t: KeptTask) => { t.workerStart = { branch: "ichor/q200-7-next" } as KeptTask["workerStart"] },
    (t: KeptTask) => { t.failedRepair = {} as KeptTask["failedRepair"] },
  ]) {
    const tCopy = structuredClone(curTask)
    mutate(tCopy)
    const bad = eligibility({ projects: [p], quests: [sq], tasks: [tCopy], routines: [] }, { questId: sq.id })
    assert(bad.blocked.has("old-7") && !bad.completions.has("old-7"))
  }

  // Blocked if open question references old-7
  const qWithQ: Kept = { ...sq, questions: [{ id: "ask", n: 1, who: "task", task: 7, thread: "old-7", server: "husk", at: 1, parts: [], about: "other", kind: "asked", secret: false, state: "open" }] }
  const qSnap = eligibility({ projects: [p], quests: [qWithQ], tasks: [curTask], routines: [] }, { questId: sq.id })
  assert(qSnap.blocked.has("old-7") && !qSnap.completions.has("old-7"))

  // Blocked in asking state
  const askSnap = eligibility({ projects: [p], quests: [{ ...sq, state: "asking" }], tasks: [curTask], routines: [] }, { questId: sq.id })
  assert(askSnap.blocked.has("old-7") && !askSnap.completions.has("old-7"))
}

// 6. Phase 2: Command-only / no-commit done repairs, sync agent.ended lag, and queued terminal repairs (i >= 2)
{
  // 6a. Single command-only repair task on an open quest (Q186 T5 case)
  const cq = mkBaseOpenQuest("working")
  const cRun = { thread: "cmd-rep-5", branch: "ichor/q200-5-1y4c4", server: "husk", model: "test", link: "", started: 10, ended: 20 }
  cq.threads = [cRun.thread]
  cq.agents = [{ ...cRun, role: "repair", n: 5, state: "done" }]
  const cmdTask: KeptTask = {
    id: "q-open-5", n: 5, quest: cq.id, title: "Repair failing proof", brief: "Fix proof", state: "done", tries: 1,
    after: [], role: "repair", summary: "Command-only repair: updated proof command.", run: cRun,
  }
  const snap = eligibility({ projects: [p], quests: [cq], tasks: [cmdTask], routines: [] }, { questId: cq.id })
  assert(!snap.blocked.has(cRun.thread), "command-only done repair must not be blocked")
  assert.equal(snap.completions.get(cRun.thread)?.tag, "[Q200][T5][REPAIR]")
  assert.equal(snap.completions.get(cRun.thread)?.commit, undefined)

  // Repair without commit AND without proved/summary/result must stay blocked
  const emptyRepair: KeptTask = { ...cmdTask, summary: "   " }
  const badSnap = eligibility({ projects: [p], quests: [cq], tasks: [emptyRepair], routines: [] }, { questId: cq.id })
  assert(badSnap.blocked.has(cRun.thread) && !badSnap.completions.has(cRun.thread))
}
{
  // 6b. Reused repair thread where follow-up repair has no new commit (Q175 T1 / Bryta Q98 T2) + agent.ended stamped late
  const mkNoCommitReuse = (state: Kept["state"], ended?: number) => {
    const rq: Kept = {
      id: "q-ncr", n: 203, project: p.id, title: "NoCommitReuse", goal: "Fix", state, round: 1, at: 1,
      ...(ended !== undefined && { ended }),
      threads: ["ncr-2"],
      agents: [{ thread: "ncr-2", branch: "ichor/q203-2-36gpu", server: "husk", model: "test", started: 10, ended: 120, role: "builder", n: 2, state: "done" }],
    }
    const rt: KeptTask[] = [
      { id: "q-ncr-2", n: 2, quest: rq.id, title: "B", brief: "B", state: "done", tries: 1, after: [],
        role: "builder", commit: c1, proved: c1,
        run: { thread: "ncr-2", branch: "ichor/q203-2-36gpu", server: "husk", model: "test", link: "", started: 10, ended: 20 } },
      { id: "q-ncr-5", n: 5, quest: rq.id, title: "R1", brief: "R1", state: "done", tries: 1, after: [],
        role: "repair", together: true, summary: "Confirmed fix already pushed; adjusted command.",
        run: { thread: "ncr-2", branch: "ichor/q203-2-36gpu", server: "husk", model: "test", link: "", started: 30, ended: 60, seen: "a", seenCount: 1 } },
    ]
    return { rq, rt }
  }
  const openCase = mkNoCommitReuse("working")
  const openSnap = collectStoreThreads({ projects: [p], quests: [openCase.rq], tasks: openCase.rt, routines: [] }, { questId: openCase.rq.id })
  assert(!openSnap.blocked.has("ncr-2"), "open reused thread with command-only repair must qualify")
  assert.equal(openSnap.completions.get("ncr-2")?.reusedRepair, true)
  assert.equal(openSnap.completions.get("ncr-2")?.commit, c1)

  const termCase = mkNoCommitReuse("delivered", 100) // agent.ended=120 > q.ended=100 via sync.ts
  const reuse = completedRepairReuse(termCase.rq, termCase.rt, "ncr-2")
  assert(reuse, "terminal reused thread with command-only repair and late agent.ended must qualify")
  assert.deepEqual(reuse.commits, [c1])

  // Queued overlapping repairs (i >= 2) qualify on terminal quests, stay blocked on open quests
  const queuedRepair: KeptTask = {
    id: "q-ncr-6", n: 6, quest: termCase.rq.id, title: "R2", brief: "R2", state: "done", tries: 1, after: [],
    role: "repair", together: true, summary: "Second queued command-only repair.",
    run: { thread: "ncr-2", branch: "ichor/q203-2-36gpu", server: "husk", model: "test", link: "", started: 40, ended: 80, seen: "b", seenCount: 1 },
  }
  const termQueued = completedRepairReuse(termCase.rq, [...termCase.rt, queuedRepair], "ncr-2")
  assert(termQueued, "queued overlapping repair (i >= 2) after owner ended must qualify on terminal quest")
  const openQueued = completedRepairReuse(openCase.rq, [...openCase.rt, queuedRepair], "ncr-2", { open: true })
  assert.equal(openQueued, undefined, "overlapping repairs must stay blocked while quest is open")
  // Overlap with owner (started < first.ended) must still be blocked even on i >= 2
  const overlapOwner = structuredClone(queuedRepair)
  overlapOwner.run!.started = 19
  assert.equal(completedRepairReuse(termCase.rq, [...termCase.rt, overlapOwner], "ncr-2"), undefined,
    "overlap with owner must stay blocked even on terminal quest")
}

console.log("Option A1 eligibility and repair reuse tests passed")
