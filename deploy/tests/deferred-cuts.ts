/** Exercise planning against the real store, with completed Leader answers and no engine loop. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/quests.ts"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-deferred-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.TS_KEY = ""
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

// Expose the same private transition on both revisions. Only the remote thread read is fake.
Bun.plugin({
  name: "completed plans",
  setup(build) {
    build.onLoad({ filter: /\/src\/quests\.ts$/ }, ({ path }) => ({
      loader: "ts" as const, contents: readFileSync(path, "utf8") + "\nexport { planning }\n",
    }))
    build.onLoad({ filter: /\/src\/t3\.ts$/ }, ({ path }) => ({
      loader: "ts" as const, contents: readFileSync(path, "utf8").replace("export async function look(",
        'export async function look(r) { return { state: "done", text: r.link, link: r.link } }\nasync function unusedLook('),
    }))
  },
})
const engine = await import("../../src/quests.ts")
const { planning } = engine as typeof engine & { planning(p: Project, q: Kept): Promise<unknown> }
const { save, all, get, remove } = await import("../../src/store.ts")
const { buildTimeline } = await import("../../src/quest-timeline.ts")
const prompts = await import("../../src/prompts.ts")
const p = save("project", {
  id: "reports", name: "Reports", url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
const post = (title = "Report") => engine.post(p, {
  title, goal: "Write a report. " + "Context. ".repeat(800), words: ["Keep the original report."],
  campaign: { id: "reports", name: "Reports", order: 1 },
})
const read = (q: Quest) => get("quest", q.id) as Kept
const linked = (q: Quest) => all("quest").find(o => o.project === q.project && o.n === read(q).rest?.quest)!
const events = (q: Quest) => read(q).events?.filter(e => e.what === "step" && e.step === "cut").map(e => e.why) ?? []
const page = "Deferred on this quest’s page."
const destination = (child: Quest) => `Deferred to quest ${child.n}.`
const task = { n: 1, title: "Write report", brief: "Write report.txt", role: "builder", done_means: "Report exists", proof: [{ run: "test -f report.txt" }] }
let turn = 0
const request = () => ({ thread: String(++turn), started: Date.now() })
const reviews = (q: Quest) => all("message").filter(m => m.quest === q.id && m.id.startsWith("asking-"))
function notices(q: Quest) {
  const { items } = buildTimeline(read(q), [], [], [])
  return { planned: items.filter(i => i.kind === "planned").length, reviews: reviews(q).length }
}
async function plan(q: Quest, rest: string, wait = "", moved: number[] = [], hour = false, run = request(), summary?: string) {
  const answer = { summary, tasks: [task], rest, ask: true, ...(!hour && { restWait: wait, movedFindings: moved }) }
  const now: Kept = {
    ...read(q), state: "planning", absentAsked: true, advice: hour ? undefined : prompts.SMALLER + "Keep the report.",
    clock: { from: Date.now(), ...(hour && { again: 1 as const }) },
    leader: { ...run, server: "fixture", model: "fixture", link: JSON.stringify(answer) },
  }
  save("quest", now)
  await planning(p, now)
  return read(q)
}
const hourPlan = (q: Quest, rest: string) => plan(q, rest, "", [], true)
const timing = "Measure deliveries.\nTrue when done: publish timings.csv."
const chart = "Draw chart.\nTrue when done: publish chart.svg."
const long = "Record every step. " + "Include all observations. ".repeat(65) + "\nTrue when done: publish the raw data."
const wait = "Three deliveries recorded."
const later = "Three deliveries recorded. Include failures."
const failures: string[] = []
async function scenario(name: string, run: () => Promise<void>) {
  try {
    await run()
    console.log("passed", name)
  } catch (error) {
    failures.push(name)
    console.error(name, error)
  }
}

await scenario("a stuck replan cannot spawn a rest quest or silently drop work by default", async () => {
  const q = post()
  const blocked = await plan(q, timing, wait)
  assert.equal(blocked.state, "planning")
  assert.equal(blocked.rest, undefined)
  assert.equal(all("quest").filter(o => o.after?.includes(q.n)).length, 0)
})

// Exercise replay and recovery of existing split plans under the legacy policy.
engine.autoCut.on = true
await scenario("smaller cuts preserve findings, owner edits, dependencies and resume state", async () => {
  const q = post()
  const seed: Kept = {
    ...q, rest: { what: ["Omitted measurement"], omitted: ["Earlier omission"] },
    findings: [1, 2, 3].map(n => ({ n, text: "Finding " + n, weight: "must", open: true, rounds: [1, 2] })),
    left: { findings: [1, 2, 3], files: ["report.txt"] },
  }
  save("quest", seed)
  assert.equal((await plan(q, timing, wait, [2, 999])).state, "planning")
  assert.deepEqual(read(q).rest, seed.rest)
  assert.equal((await plan(q, timing, wait, [2])).state, "asking")
  const child = linked(q)
  assert.equal(child.state, "paused")
  assert.equal(child.before, "posted")
  assert.equal(child.campaign?.id, "reports")
  assert.ok(child.goal.includes(q.goal))
  assert.deepEqual(child.words, q.words)
  save("quest", { ...child, goal: child.goal + "\nOwner edit", after: [99], before: "working" })
  await plan(q, chart, later, [3])
  await plan(q, chart.replace(" ", "  "), later)
  await plan(q, timing, wait)
  const now = read(q)
  assert.equal(linked(q).id, child.id)
  assert.deepEqual(now.rest?.what, [timing, chart])
  assert.deepEqual(now.rest?.omitted, ["Earlier omission", "Omitted measurement"])
  assert.deepEqual(now.rest?.movedFindings, [2, 3])
  assert.deepEqual(now.findings, seed.findings!.map(f => ({ ...f, open: f.n === 1 })))
  assert.deepEqual(now.left, { findings: [1], files: ["report.txt"] })
  assert.deepEqual(linked(q).after, [99, q.n])
  assert.equal(linked(q).before, "working")
  assert.equal(linked(q).why, `Resume when: ${wait}\nResume when: ${later}`)
  for (const text of [timing, chart, "Owner edit"]) assert.equal(linked(q).goal.split(text).length, 2)
  assert.equal(events(q).length, 2)
  for (const [i, text] of [timing, chart].entries()) {
    assert.ok(events(q)[i]?.startsWith(destination(child)))
    assert.ok(events(q)[i]?.includes(text))
    assert.ok(events(q)[i]?.includes("Resume when: " + (i ? later : wait)))
  }
})

await scenario("replaying the complete moved finding answer consumes no retries", async () => {
  const q = post()
  save("quest", { ...q, findings: [
    { n: 1, text: "Missing measurements", weight: "must", open: true, rounds: [1] },
    { n: 2, text: "Already fixed", weight: "must", open: false, rounds: [1] },
  ] })
  const run = request()
  const answer = () => plan(q, timing, wait, [1], false, run)
  const first = await answer()
  assert.equal(first.state, "asking")
  assert.deepEqual(first.rest?.movedFindings, [1])
  assert.equal(first.findings?.[0]?.open, false)
  const child = linked(q)
  for (let i = 0; i < 3; i++) {
    const replay = await answer()
    assert.equal(replay.tries, 0)
    assert.equal(replay.state, "asking")
    assert.deepEqual(replay.events?.filter(e => e.what === "lost" || e.what === "stuck"), [])
    assert.equal(events(q).length, 1)
    assert.deepEqual(replay.rest, first.rest)
    assert.deepEqual(replay.findings, first.findings)
    assert.deepEqual(linked(q), child)
  }
  assert.deepEqual(notices(q), { planned: 1, reviews: 1 })
  // A different cut, an unrelated closed finding and duplicate numbers still fail validation.
  for (const [work, moved] of [[chart, [1]], [timing, [2]], [timing, [1, 1]]] as const) {
    const rejected = await plan(q, work, wait, [...moved])
    assert.equal(rejected.state, "planning")
    assert.equal(rejected.tries, 1)
    assert.deepEqual(rejected.rest, first.rest)
    assert.equal((await answer()).state, "asking")
  }
})

for (const change of ["answer", "start", "thread"]) {
  await scenario(`a changed ${change} gives one more plan and review request`, async () => {
    const q = post()
    const run = request()
    await plan(q, timing, wait, [], false, run)
    const next = change === "start" ? { ...run, started: run.started + 1 }
      : change === "thread" ? { ...run, thread: String(++turn) } : run
    for (let i = 0; i < 2; i++)
      await plan(q, timing, wait, [], false, next, change === "answer" ? "Revised report" : undefined)
    assert.deepEqual(notices(q), { planned: 2, reviews: 2 })
  })
}

await scenario("replay sends a missing review request once after the plan was saved", async () => {
  const q = post()
  const run = request()
  const answer = () => plan(q, timing, wait, [], false, run)
  await answer()
  assert.deepEqual(notices(q), { planned: 1, reviews: 1 })
  remove("message", reviews(q)[0]!.id)
  await answer()
  await answer()
  assert.deepEqual(notices(q), { planned: 1, reviews: 1 })
})

engine.autoCut.on = false
await scenario("hour replan blocks automatic rest by default, and extends the same child when opted in", async () => {
  const q = post()
  const blocked = await hourPlan(q, long)
  assert.equal(blocked.state, "planning")
  assert.equal(blocked.rest?.quest, undefined)
  assert.equal(all("quest").filter(o => o.after?.includes(q.n)).length, 0)
  try {
    engine.autoCut.on = true
    await hourPlan(q, long)
    const child = linked(q)
    save("quest", { ...child, goal: child.goal + "\nOwner edit" })
    await plan(q, long, wait)
    await plan(q, long, wait)
    const more = long.replace("raw data", "data and charts")
    await hourPlan(q, more)
    await hourPlan(q, more.replace("Record ", "Record  "))
    assert.deepEqual(read(q).rest?.what, [long, more])
    assert.equal(linked(q).id, child.id)
    assert.equal(linked(q).state, "paused")
    assert.equal(linked(q).why, "Resume when: " + wait)
    for (const text of [long, more, q.goal, "Owner edit"]) assert.equal(linked(q).goal.split(text).length, 2)
    assert.equal(all("quest").filter(o => o.after?.includes(q.n)).length, 1)
    assert.equal(events(q).length, 3)
    assert.ok(events(q).every(e => e?.startsWith(destination(child))))
    assert.ok(events(q)[0]?.includes(long))
    assert.ok(events(q)[1]?.includes("Resume when: " + wait))
    assert.ok(events(q)[2]?.includes(more))
  } finally {
    engine.autoCut.on = false
  }
})

engine.autoCut.on = true
for (const state of ["stopped", "missing", "delivered"] as const) await scenario(state + " destination", async () => {
  const q = post()
  await plan(q, timing, wait)
  const child = linked(q)
  if (state === "missing") remove("quest", child.id)
  else save("quest", { ...child, state })
  const before = get("quest", child.id)
  const count = all("quest").length
  const cut = () => state === "missing" ? hourPlan(q, chart) : plan(q, chart, later)
  await cut()
  const now = await cut()
  assert.equal(now.state, "asking")
  assert.deepEqual(get("quest", child.id), before)
  assert.equal(all("quest").length, count)
  assert.deepEqual(now.rest?.what, [timing, chart])
  assert.equal(now.rest?.quest, undefined)
  assert.equal(now.rest?.pageOnly, true)
  const open = now.findings?.filter(f => f.open && f.weight === "later") ?? []
  assert.equal(open.filter(f => f.text.includes(chart)).length, 1)
  assert.equal(open.filter(f => f.text.includes(timing)).length, state === "delivered" ? 0 : 1)
  if (state !== "delivered") assert.ok(open.some(f => f.text.includes("Resume when: " + wait)))
  if (state !== "missing") assert.ok(open.some(f => f.text.includes("Resume when: " + later)))
  const scope = prompts.judge(p, now, { tasks: [], files: "" })
  assert.equal(scope.includes(`moved to quest ${child.n}`), state === "delivered")
  assert.ok(scope.includes("left on this quest's page") && scope.includes(timing) && scope.includes(chart))
  assert.equal(events(q).length, 2)
  assert.ok(events(q)[1]?.startsWith(page) && events(q)[1]?.includes(chart))
})

await scenario("stopped child keeps each prerequisite with its work and all replays stay silent", async () => {
  const q = post()
  const cuts = [
    ["Add charts.\nTrue when done: show sales by month.", "Sales are final"],
    ["Add sources.\nTrue when done: cite every figure.", "Editor signs off"],
    ["Export PDF.\nTrue when done: download the report.", "Fonts arrive"],
  ] as const
  await plan(q, ...cuts[0])
  await plan(q, ...cuts[1])
  save("quest", { ...linked(q), state: "stopped", why: undefined })
  const fallback = await plan(q, ...cuts[2])
  const expected = cuts.map(([work, wait]) => `${work}\nResume when: ${wait}`)
  assert.deepEqual(fallback.findings?.filter(f => f.open && f.weight === "later").map(f => f.text), expected)
  const notices = events(q)
  assert.equal(notices.length, 3)
  assert.equal(notices[2], [page, ...expected].join("\n"))
  for (const [work, wait] of cuts) {
    const replay = await plan(q, work, wait)
    assert.deepEqual(replay.findings, fallback.findings)
    assert.deepEqual(replay.rest, fallback.rest)
    assert.deepEqual(events(q), notices)
  }
})

await scenario("page leftovers merge prerequisites and hour work without duplicating findings", async () => {
  const q = post("Small things left from quest 9")
  const count = all("quest").length
  await plan(q, chart, wait)
  await plan(q, chart, later)
  await plan(q, chart, later.replace(" ", "  "))
  await hourPlan(q, long)
  const now = await hourPlan(q, long)
  assert.equal(all("quest").length, count)
  assert.deepEqual(now.rest?.what, [chart, long])
  assert.deepEqual(now.findings?.map(f => f.text), [`${chart}\nResume when: ${wait}\nResume when: ${later}`, long])
  assert.ok(now.findings?.every(f => f.open && f.weight === "later"))
  assert.equal(events(q).length, 3)
  assert.ok(events(q).every(e => e?.startsWith(page)))
  assert.ok(events(q)[1]?.includes("Resume when: " + later))
})
engine.autoCut.on = false
await scenario("the automatic hour cut is off by default, and moves the open task once when opted in", async () => {
  const q = post()
  const now = save("quest", { ...q, state: "working", clock: { from: Date.now() - 50 * 60_000 } })
  const base = { quest: q.id, role: "builder" as const, after: [], tries: 0 }
  save("task", { ...base, id: q.id + "-1", n: 1, title: "Report", brief: "Publish report", state: "done" })
  save("task", { ...base, id: q.id + "-2", n: 2, title: "Data", brief: long, state: "waiting" })
  assert.equal(engine.keepHour(p, now), false)
  assert.equal(read(q).rest?.quest, undefined)
  assert.deepEqual(all("task").filter(t => t.quest === q.id).map(t => t.n).sort(), [1, 2])
  try {
    engine.autoCut.on = true
    assert.equal(engine.keepHour(p, read(q)), true)
    const child = linked(q)
    assert.deepEqual(read(q).rest?.what, ["Data: " + long])
    assert.ok(child.goal.includes(long))
    assert.deepEqual(all("task").filter(t => t.quest === q.id).map(t => t.n), [1])
    assert.equal(engine.keepHour(p, read(q)), false)
    assert.equal(events(q).length, 1)
    assert.ok(events(q)[0]?.startsWith(destination(child)))
  } finally {
    engine.autoCut.on = false
  }
})
assert.deepEqual(failures, [])
