import assert from "node:assert/strict"
import { liveProof } from "../../src/live-proof.ts"
import type { Quest, Run, Task } from "../../src/types.ts"
import { captionParts } from "../../src/web/effects/captions.ts"
import { questMoments, taskMoments } from "../../src/web/effects/happened.ts"
import { createReplay } from "../../src/web/effects/replay.ts"
import { latestResult, replayResult } from "../../src/web/effects/replay-result.ts"
import type { MomentDetail } from "../../src/web/effects/types.ts"

const work: Quest = { id: "q", n: 0, project: "p", title: "Lamp", goal: "Light", state: "working", round: 1, at: 0, events: [] }
const running: Task = { id: "t", quest: "q", n: 0, title: "Wire", brief: "", tries: 0, after: [], state: "running" }
const run: Run = { server: "PRIVATE", thread: "PRIVATE", model: "PRIVATE", started: 0, link: "" }
const posted: Quest = { ...work, state: "posted" }
const plan: Quest = { ...work, state: "planning" }
const review: Quest = { ...work, state: "judging" }
const waiting: Quest = { ...work, wait: { at: 0, key: "PRIVATE", n: 1, cause: "room" } }
const asked: Quest = { ...work, questions: [{ id: "a", n: 1, at: 0, kind: "asked", state: "open", who: "leader",
  server: "PRIVATE", thread: "PRIVATE", about: "other", parts: [{ text: "PRIVATE", choices: [] }] }] }
const commit = "a".repeat(40)
const delivered: Quest = { ...work, state: "delivered", ended: 1, commit, liveProof: liveProof(commit, 1, "site") }
const arrival = (q: Quest) => questMoments(undefined, q, [], "Unknown", [], undefined, true)
function check(list: MomentDetail[], reaction: MomentDetail["reaction"], label: string) {
  const results = list.filter(m => m.reaction)
  assert.equal(results.length, 1, JSON.stringify(list))
  const result = results[0]!
  assert.equal(result.reaction, reaction)
  assert.equal(captionParts(result).heading, label)
  assert.match(captionParts(result).text, /#0 "Lamp"/)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|Unknown/)
  return result
}

for (const [q, label] of [[posted, "Queued"], [plan, "Planning"], [{ ...plan, small: true }, "Working"], [waiting, "Waiting"]] as const) {
  const events = arrival(q)
  assert.deepEqual(events.map(m => m.name), ["posted"])
  const m = check(events, "arrival", label)
  assert.equal(m.impact?.fromPct, undefined)
  assert.equal(m.leaderName, undefined)
  assert.deepEqual(questMoments(q, structuredClone(q), [], undefined, [], undefined, true), [])
}
for (const q of [posted, plan, work, review, delivered]) {
  assert.deepEqual(questMoments(undefined, q, []), [])
  assert.deepEqual(questMoments(undefined, q, [], undefined, [], "site", false), [])
}
for (const [old, q, reaction, label] of [
  [posted, plan, "planning", "Planning"],
  [plan, { ...plan, hero: "ash" }, "assignment", "Planning"],
  [{ ...work, hero: "ash" }, { ...work, hero: "oak" }, "assignment", "Working"],
  [plan, work, "status", "Working"],
  [work, review, "review", "Angel review"],
  [review, { ...review, short: { judged: "PRIVATE" } }, "progress", "Angel review"],
  [review, work, "return", "Working"],
  [work, waiting, "waiting", "Waiting"],
  [waiting, work, "status", "Working"],
  [work, { ...work, state: "stuck" }, "blocked", "Stuck"],
  [work, asked, "decision", "Question requested"],
  [asked, work, "status", "Working"],
  [plan, { ...plan, state: "asking" }, "decision", "Plan approval requested"],
  [review, { ...review, state: "push?" }, "decision", "Release approval requested"],
  [review, delivered, "delivery", "Delivered"],
] satisfies [Quest, Quest, MomentDetail["reaction"], string][]) {
  const list = questMoments(old, q, [], undefined, [running])
  const m = check(list, reaction, label)
  assert.equal(list.reduce(latestResult), m)
  const replay = replayResult(m, q, true)
  assert.equal(replay?.reaction, reaction)
  assert.deepEqual(replay?.impact, m.impact)
}
const repairs = questMoments(review, { ...work, findings: [{ n: 1, weight: "must", text: "PRIVATE", rounds: [1], open: true }] }, [])
assert.equal(check(repairs, "return", "Working").repairCount, 1)
assert.equal(repairs.reduce(latestResult).name, "back")
assert.deepEqual(questMoments(work, { ...work, title: "Renamed", why: "PRIVATE" }, []), [])
assert.deepEqual(questMoments(waiting, structuredClone(waiting), []), [])
assert.deepEqual(taskMoments(undefined, { ...running, state: "done" }, work, []), [])
assert.deepEqual(taskMoments({ ...running, run }, { ...running, run: { ...run, started: 1 } }, work, []), [])
const task = (t: Task) => taskMoments(running, t, work, [t])
for (const [t, reaction, label] of [
  [{ ...running, run }, "assignment", "Assigned"],
  [{ ...running, model: "PRIVATE" }, "assignment", "Assigned"],
  [{ ...running, state: "waiting" }, "waiting", "Waiting"],
  [{ ...running, state: "stuck" }, "blocked", "Stuck"],
  [{ ...running, state: "done" }, "progress", "Done"],
  [{ ...running, check: run }, "progress", "Checking"],
] satisfies [Task, MomentDetail["reaction"], string][]) check(task(t), reaction, label)
check(taskMoments({ ...running, state: "waiting" }, running, work, [running]), "progress", "Working")
const advance = task({ ...running, check: run })[0]!
assert.deepEqual(advance.impact, { fromPct: 35, toPct: 62, done: 0, total: 1 })
assert.deepEqual(task({ ...running, check: { ...run, ended: 0 } }), [])
assert.deepEqual(taskMoments(running, { ...running, state: "done" }, undefined, [])[0]?.impact, {})
const entrance = arrival(plan)[0]!
assert.equal(latestResult(entrance, advance), advance)
assert.equal(latestResult(advance, entrance), advance)
const played: MomentDetail[] = []
const queue = createReplay(m => { played.push(m); return true }, () => true)
queue.push(entrance, true)
queue.push(advance, false)
queue.resume()
assert.deepEqual(played, [advance])
assert.equal(queue.pending(), 0)
assert.equal(replayResult(entrance, work, true)?.reaction, "status")
assert.equal(replayResult(entrance, undefined, true), undefined)
for (const [q, live, confirmed] of [
  [delivered, "site", true], [delivered, undefined, false],
  [{ ...delivered, liveProof: undefined }, "site", false], [delivered, "another", false],
  [{ ...delivered, ended: undefined }, "site", false],
  [{ ...delivered, report: { short: "Done", text: "", suggests: [] } }, "site", false],
  [{ ...delivered, broke: { at: 1, saw: [] } }, "site", false],
] satisfies [Quest, string | undefined, boolean][]) {
  const result = questMoments(work, q, [], undefined, [], live)[0]!
  assert.equal(result.impact?.confirmedLive, confirmed)
  if (q.report) assert.match(captionParts(result).text, /report/)
}
console.log("Proven arrivals, quest and task reactions, optional facts, replay and delivery gates passed.")
