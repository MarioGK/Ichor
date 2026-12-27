/**
 * Regression tests proving:
 * 1. Safe default (`autoCut.on === false`) prevents automatic "Rest of quest" chains and preserves open work.
 * 2. Even when `autoCut.on === true`, automated work, split parts, and rest follow-ups never spawn chains or lose open tasks.
 * 3. Leader `split` cannot recursively split parts/rest follow-ups or split automated work (leftovers, repairs, faults).
 * 4. Explicitly requested campaign work can still be split once into non-splittable parts.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/quests.ts"
import type { KeptTask } from "../../src/engine/kept.ts"
import type { Project, Run, Task } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-no-auto-rest-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.TS_KEY = ""
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

Bun.plugin({
  name: "no-auto-rest-hook",
  setup(build) {
    build.onLoad({ filter: /\/src\/quests\.ts$/ }, ({ path }) => ({
      loader: "ts" as const,
      contents: readFileSync(path, "utf8") + "\nexport { planning }\n",
    }))
    build.onLoad({ filter: /\/src\/t3\.ts$/ }, ({ path }) => ({
      loader: "ts" as const,
      contents: readFileSync(path, "utf8").replace(
        "export async function look(",
        'export async function look(r) { return { state: "done", text: r.link, link: r.link } }\nasync function unusedLook(',
      ),
    }))
  },
})

const engine = await import("../../src/quests.ts")
const { planning } = engine as typeof engine & { planning(p: Project, q: Kept): Promise<unknown> }
const { canCut, isAutomatedQuest, isRestTitle } = await import("../../src/campaign.ts")
const { applySplit, isRestChild } = await import("../../src/engine/cut.ts")
const { canAutoCut } = await import("../../src/engine/hour.ts")
const prompts = await import("../../src/prompts.ts")
const { all, get, save } = await import("../../src/store.ts")

const p = save("project", {
  id: "proj",
  name: "Proj",
  url: "",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})

const read = (id: string) => get("quest", id) as Kept
const tasksOf = (id: string) => all("task").filter(t => t.quest === id).sort((a, b) => a.n - b.n)
const questCount = () => all("quest").filter(q => q.project === p.id).length
const mkTask = (quest: string, n: number, state: Task["state"], title: string, brief = "Do the work"): Task =>
  save("task", { id: `${quest}-${n}`, quest, n, title, brief, role: "builder", after: [], state, tries: 0 })

let turn = 0
const mkRun = (link: string): Run => ({ thread: `t-${++turn}`, started: Date.now(), server: "fixture", model: "fixture", link })
const validTask = { n: 1, title: "Finish work", brief: "Finish remaining work", role: "builder", done_means: "ok", proof: [{ run: "test -f ok.txt" }] }
const validSplit = {
  campaign: "Recursive Split",
  split: [
    { n: 1, title: "Sub A", goal: "Part A. True when done: A done.", after: [] },
    { n: 2, title: "Sub B", goal: "Part B. True when done: B done.", after: [] },
  ],
  tavern: [],
  helped: [],
}

// 1. Safe default is off.
assert.equal(engine.autoCut.on, false, "autoCut must default to false")

// 2. Default keepHour at HOUR.cut (50m) preserves open tasks and spawns no "Rest of quest".
{
  const before = questCount()
  const q = engine.post(p, { title: "Normal feature", goal: "Build A and B" })
  const working = save("quest", { ...q, state: "working", clock: { from: Date.now() - 50 * 60_000 } }) as Kept
  mkTask(q.id, 1, "done", "Build A")
  mkTask(q.id, 2, "waiting", "Build B", "Still needed")
  assert.equal(engine.keepHour(p, working), false, "default keepHour must not auto-cut at 50m")
  assert.equal(questCount(), before + 1, "default keepHour must create no follow-up quest")
  assert.deepEqual(tasksOf(q.id).map(t => [t.n, t.state]), [[1, "done"], [2, "waiting"]], "open task must be preserved")
  assert.equal(read(q.id).rest, undefined, "no rest marker may be written")
}

// Q84 crossed the deadline while Git was joining a pushed commit. This state also survives restarts.
for (const field of ["commit", "proofTarget"] as const) {
  const q = engine.post(p, { title: "Join after recovery", goal: "Finish the recovered task" })
  const working = save("quest", { ...q, state: "working", clock: { from: Date.now() - 733 * 60_000, last: true } }) as Kept
  const task = mkTask(q.id, 1, "running", "Join work")
  const target = "a".repeat(64)
  const joining = save("task", { ...task, run: { ...mkRun("saved"), ended: Date.now() }, [field]: target, proved: target } as KeptTask)
  assert.equal(engine.keepHour(p, working), false, `deadline interrupted ${field} join`)
  assert.equal(read(q.id).state, "working")
  assert.deepEqual(tasksOf(q.id), [joining])
  save("task", { ...joining, state: "done" })
  assert.equal(engine.keepHour(p, working), false)
}
console.log("Overdue commit and proof-only joins survived until done.")

// 3. Default keepHour at HOUR.all (65m) replans once without asking to drop work into "rest", then stops stuck preserving tasks.
{
  const before = questCount()
  const q = engine.post(p, { title: "Slow feature", goal: "Build complete feature" })
  const late = save("quest", { ...q, state: "working", clock: { from: Date.now() - 65 * 60_000 } }) as Kept
  mkTask(q.id, 1, "waiting", "Open task")
  assert.equal(engine.keepHour(p, late), true)
  const replanned = read(q.id)
  assert.equal(replanned.state, "planning")
  assert.equal(replanned.clock?.again, 1)
  assert.match(replanned.replanned ?? "", /Do not drop any part of the wish/i)
  assert.doesNotMatch(replanned.replanned ?? "", /smallest part/i)
  assert.equal(questCount(), before + 1, "replanning after hour must create no follow-up quest")

  const replanPromptOff = prompts.replan(p, replanned, { brief: "Leader", tavern: "", files: "", questBranch: "ichor/q1", done: [], failed: [], left: [], startAt: 2 })
  assert.doesNotMatch(replanPromptOff, /"rest":""/)
  assert.match(replanPromptOff, /Do not drop any part of the wish/i)

  const replanPromptOn = prompts.replan(p, replanned, { brief: "Leader", tavern: "", files: "", questBranch: "ichor/q1", done: [], failed: [], left: [], startAt: 2, autoCut: true })
  assert.match(replanPromptOn, /"rest":""/)

  // Leader trying to drop work into "rest" on clock.again is rejected without deleting tasks or spawning quests.
  const withLeader = save("quest", {
    ...replanned,
    state: "planning",
    absentAsked: true,
    leader: mkRun(JSON.stringify({ summary: "Partial", tasks: [validTask], rest: "Skipped half.\nTrue when done: do it.", ask: false })),
  } as Kept) as Kept
  await planning(p, withLeader)
  const rejected = read(q.id)
  assert.equal(rejected.state, "planning", "dropping work into rest must be rejected when autoCut is off")
  assert.equal(rejected.rest, undefined, "no rest marker may be recorded")
  assert.equal(questCount(), before + 1, "no follow-up quest may be created")
  assert.deepEqual(tasksOf(q.id).map(t => t.n), [1], "existing tasks must remain intact")
  assert.match(rejected.why ?? "", /follow-ups are off/i)

  // Second hour timeout marks stuck and preserves unfinished task with no new quest.
  const late2 = save("quest", { ...rejected, state: "working", leader: undefined, clock: { from: Date.now() - 65 * 60_000, again: 1 } }) as Kept
  assert.equal(engine.keepHour(p, late2), true)
  const stuck = read(q.id)
  assert.equal(stuck.state, "stuck")
  assert.match(stuck.why ?? "", /second time/i)
  assert.equal(questCount(), before + 1, "second timeout must create no follow-up quest")
  assert.deepEqual(tasksOf(q.id).map(t => [t.n, t.state]), [[1, "stuck"]], "unfinished task must remain as stuck")
}

// 4. Even with autoCut.on = true, automated quests, split parts, and rest follow-ups never auto-cut or lose open tasks.
try {
  engine.autoCut.on = true
  const parent = engine.post(p, { title: "Parent with rest", goal: "Parent goal" })
  const renamedChild = engine.post(p, { title: "Renamed follow-up", goal: "Follow-up goal" })
  save("quest", { ...parent, state: "delivered", rest: { quest: renamedChild.n, what: ["Remaining work"] } })

  const blockedCases: [string, Partial<Kept>][] = [
    ["leftover", { title: "Small things left from quest 9" }],
    ["whole-check repair", { title: "Repair what the whole check found after going live" }],
    ["whole-check fails", { title: "The whole check of the repository fails on main" }],
    ["urgent fault", { title: "Fix broken agent", fault: "stuck-123" }],
    ["rest title", { title: "Rest of quest 42: Old wish" }],
    ["split part", { title: "Part One", part: { from: "orig-1", goal: "Whole", words: 0 } }],
    ["page-only rest", { title: "Already paged", rest: { pageOnly: true, what: ["Deferred"] } }],
  ]
  for (const [label, patch] of blockedCases) {
    const q = save("quest", { ...engine.post(p, { title: patch.title ?? label, goal: "Goal" }), ...patch, state: "working", clock: { from: Date.now() - 50 * 60_000 } }) as Kept
    mkTask(q.id, 1, "done", "Done step")
    mkTask(q.id, 2, "waiting", "Open step")
    const before = questCount()
    assert.equal(canAutoCut(q), false, `${label}: canAutoCut must be false even when autoCut.on is true`)
    assert.equal(engine.keepHour(p, q), false, `${label}: keepHour must not auto-cut`)
    assert.equal(questCount(), before, `${label}: must create no follow-up quest`)
    assert.deepEqual(tasksOf(q.id).map(t => [t.n, t.state]), [[1, "done"], [2, "waiting"]], `${label}: must preserve open task`)
  }

  // Renamed rest child (linked via parent.rest.quest) must also never auto-cut.
  const childWorking = save("quest", { ...read(renamedChild.id), state: "working", clock: { from: Date.now() - 50 * 60_000 } }) as Kept
  mkTask(childWorking.id, 1, "done", "Done step")
  mkTask(childWorking.id, 2, "waiting", "Open step")
  const beforeChild = questCount()
  assert.equal(isRestChild(childWorking), true, "renamed quest referenced by parent.rest.quest must count as rest child")
  assert.equal(canAutoCut(childWorking), false, "renamed rest child must not auto-cut")
  assert.equal(engine.keepHour(p, childWorking), false, "keepHour must not auto-cut renamed rest child")
  assert.equal(questCount(), beforeChild, "must not chain a second rest quest")
  assert.deepEqual(tasksOf(childWorking.id).map(t => [t.n, t.state]), [[1, "done"], [2, "waiting"]])

  // clock.again replan with a.rest on a rest child must be rejected even when autoCut.on is true.
  const childReplan = save("quest", {
    ...childWorking,
    state: "planning",
    absentAsked: true,
    clock: { from: Date.now(), again: 1 },
    leader: mkRun(JSON.stringify({ summary: "Partial", tasks: [validTask], rest: "Chained rest.\nTrue when done: do it.", ask: false })),
  } as Kept) as Kept
  await planning(p, childReplan)
  assert.equal(read(childReplan.id).state, "planning", "rest child must not spawn another rest via clock.again")
  assert.equal(questCount(), beforeChild)
} finally {
  engine.autoCut.on = false
}

// 5. canCut, prompts.leader, planning, and applySplit block automated work and recursive splitting.
{
  const parent = engine.post(p, { title: "Already cut parent", goal: "Goal" })
  const childByRef = engine.post(p, { title: "Renamed child", goal: "Goal" })
  save("quest", { ...parent, state: "delivered", rest: { quest: childByRef.n, what: ["Left"] } })

  assert.equal(isRestTitle("Rest of quest 7: Foo"), true)
  assert.equal(isRestTitle("Rest of quest 7"), true)
  assert.equal(isRestTitle("Normal title"), false)
  assert.equal(isAutomatedQuest({ title: "Repair what the whole check found after going live" }), true)
  assert.equal(isAutomatedQuest({ title: "Small things left from quest 3" }), true)
  assert.equal(isAutomatedQuest({ title: "Fix fault", fault: "f-1" }), true)
  assert.equal(isAutomatedQuest({ title: "Rest of quest 5: Something" }), true)
  assert.equal(isAutomatedQuest({ title: "Explicit user campaign item" }), false)

  const forbidden: [string, Partial<Kept>][] = [
    ["leftover", { title: "Small things left from quests 1 and 2" }],
    ["whole-check repair", { title: "Repair what the whole check found after going live" }],
    ["whole-check failure", { title: "The whole check of the repository fails" }],
    ["urgent fault", { title: "Repair stuck quest", fault: "stuck-99" }],
    ["rest title", { title: "Rest of quest 9: Feature" }],
    ["part", { title: "Part Two", part: { from: "orig-x", goal: "Whole", words: 0 } }],
    ["has rest.quest", { title: "Parent with rest", rest: { quest: 999, what: ["Moved"] } }],
    ["has rest.pageOnly", { title: "Parent with page rest", rest: { pageOnly: true, what: ["Deferred"] } }],
  ]
  for (const [label, patch] of forbidden) {
    const q = save("quest", { ...engine.post(p, { title: patch.title ?? label, goal: "Goal" }), ...patch, state: "planning" }) as Kept
    assert.equal(canCut(q, 0), false, `${label}: canCut must be false`)
    const leaderPrompt = prompts.leader(p, q, { brief: "Leader", tavern: "", files: "" })
    assert.doesNotMatch(leaderPrompt, /"split":\[/, `${label}: prompts.leader must not offer split`)

    const before = questCount()
    assert.equal(applySplit(p, q, mkRun(""), validSplit, {
      campaign: "Blocked",
      parts: [{ n: 1, title: "A", goal: "A", after: [] }, { n: 2, title: "B", goal: "B", after: [] }],
    }), false, `${label}: applySplit must return false`)
    assert.equal(questCount(), before, `${label}: applySplit must create no quests`)

    const withSplit = save("quest", { ...q, absentAsked: true, leader: mkRun(JSON.stringify(validSplit)) } as Kept) as Kept
    await planning(p, withSplit)
    assert.equal(questCount(), before, `${label}: planning must reject split without creating quests`)
    assert.match(read(q.id).events?.findLast(e => e.what === "lost")?.why ?? "", /cannot be cut/i)
  }

  // Renamed rest child referenced by parent.rest.quest is also blocked in planning and applySplit.
  const refQ = read(childByRef.id)
  const beforeRef = questCount()
  assert.equal(applySplit(p, refQ, mkRun(""), validSplit, {
    campaign: "Blocked Ref",
    parts: [{ n: 1, title: "A", goal: "A", after: [] }, { n: 2, title: "B", goal: "B", after: [] }],
  }), false, "renamed rest child applySplit must return false")
  await planning(p, save("quest", { ...refQ, state: "planning", absentAsked: true, leader: mkRun(JSON.stringify(validSplit)) } as Kept) as Kept)
  assert.equal(questCount(), beforeRef, "renamed rest child must create no quests")
}

// 6. Explicitly requested campaign work can still be split once, and resulting parts cannot split again.
{
  const campId = "explicit-camp"
  const q = engine.post(p, {
    title: "Explicit campaign wish",
    goal: "Deliver alpha and beta",
    campaign: { id: campId, name: "Explicit Campaign", order: 1 },
  })
  const before = questCount()
  await planning(p, save("quest", {
    ...read(q.id),
    state: "planning",
    absentAsked: true,
    leader: mkRun(JSON.stringify({
      campaign: "Ignored Rename",
      split: [
        { n: 1, title: "Alpha", goal: "Write alpha. True when done: alpha exists.", after: [] },
        { n: 2, title: "Beta", goal: "Write beta. True when done: beta exists.", after: [1] },
      ],
      tavern: [],
      helped: [],
    })),
  } as Kept) as Kept)
  assert.equal(questCount(), before + 1, "explicit campaign quest may still split into 2 parts")
  const alpha = read(q.id)
  const beta = all("quest").find(o => o.project === p.id && o.id !== alpha.id && o.campaign?.id === campId) as Kept
  assert.ok(alpha.part && beta?.part, "both parts must record part metadata")
  assert.equal(alpha.campaign?.name, "Explicit Campaign")
  assert.equal(beta.campaign?.name, "Explicit Campaign")
  assert.equal(canCut(alpha, 0), false, "resulting part alpha must not split again")
  assert.equal(canCut(beta, 0), false, "resulting part beta must not split again")
}

console.log("All no-auto-rest and cut-guard regression checks passed.")
