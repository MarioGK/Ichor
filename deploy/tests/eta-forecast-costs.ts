/** Runs unchanged against the parent checkout too. Print every counterexample before failing. */
import { evaluateWay, etaModel, estimateHeld, estimateWithBehind, type Forecast } from "../../src/eta.ts"
import { eta } from "../../src/status/eta.ts"
import type { Quest, Run, Task } from "../../src/types.ts"

const M = 60_000, now = 100 * M
const table = (v: number) => new Float64Array([v, v, v, v])
const model = {
  ...etaModel([], []), count: 5, fullCount: 5, useTaskFeatures: false, useRoundHazard: false,
  taskDurs: table(10), planDurs: table(10), totalWorkDurs: table(8), checkDurs: table(4),
  judgeRoundDurs: table(3), fromJudgeDurs: table(5), liveDurs: table(2), fromRepairDurs: table(19),
}
const base: Forecast = { model, count: 5, chosen: "kept", openQuests: [], openTasksByQuest: new Map() }
const q: Quest = { id: "q", project: "p", n: 7, title: "", goal: "", at: now, state: "working", round: 1 }
const task = (n: number, after: number[] = []): Task => ({
  id: String(n), quest: q.id, n, title: "", brief: "", after, state: "waiting", tries: 0,
})
const run = (elapsed: number): Run => ({ started: now - elapsed * M, thread: "a", server: "s", link: "", model: "m" })
const active = (n: number, elapsed: number): Task => ({ ...task(n), state: "running", run: run(elapsed) })
const fails = (minutes: number) => ({ n: 1, until: now + minutes * M })
const three = [task(1), task(2), task(3)]
const errors: string[] = []
function check(label: string, expected: unknown, actual: unknown) {
  const show = JSON.stringify
  console.log(`${label} expected=${show(expected)} actual=${show(actual)}`)
  if (show(expected) !== show(actual)) errors.push(label)
}
function pair(label: string, tasks: Task[], before: number, after: number, quest = q, forecast = base) {
  for (const version of ["baseline", "corrected", undefined] as const) {
    const f = { ...forecast, estimationVersion: version }
    const at = Math.min(quest.at, ...tasks.map(t => t.run?.started ?? now))
    const result = eta({ ...quest, at }, tasks, { forecast: f }, { now })
    check(`${label} ${version ?? "default"} minutes`, version === "baseline" ? before : after, (result?.middle ?? 0) / M)
  }
}

// Each build includes exactly five further minutes (three Angel and two live).
pair("two independent turns", three.slice(0, 2), 15, 15)
pair("indivisible third turn", three, 20, 25)
pair("one worker", three, 20, 35, q, { ...base, slots: 1 })
pair("three workers", three, 20, 15, q, { ...base, slots: 3 })
pair("fan-out after 10, then two waves", [task(1), task(2, [1]), task(3, [1]),
  { ...task(4), held: [{ n: 1, file: "a" }] }], 25, 35)
pair("serial chain", [task(1), task(2, [1]), task(3, [2])], 35, 35)
pair("occupants finish at 4 and 6, next finishes at 14", [task(3), active(1, 6), active(2, 4)], 15, 19)
pair("one busy worker and no free slots", [task(2), active(1, 4)], 15, 21, q, { ...base, freeSlots: 0 })
pair("task release at 7 overlaps sibling", [{ ...task(1), stepFails: fails(7) }, task(2)], 15, 22)
pair("retry expires before predecessor", [task(1), { ...task(2, [1]), stepFails: fails(7) }], 25, 25)
pair("quest retry", [task(1)], 15, 22, { ...q, stepFails: fails(7) })
pair("failed poll overlaps active work", [active(1, 4)], 11, 11, { ...q, stepFails: fails(3) })
pair("expired retry and cleanup excluded", [task(1)], 15, 15, { ...q, stepFails: fails(-7), finishFails: fails(30) })
const recovery = { phase: "waiting", thread: "a", started: now - M, retryAt: now + 4 * M, attempts: 1, why: "" }
const recovering = { ...task(1), run: { ...run(1), ended: now }, providerRecovery: recovery }
pair("provider backoff", [recovering], 15, 19)
pair("live quota reset then nine remaining minutes", [{ ...recovering, ...active(1, 1) }], 14, 18)
const stale = { ...recovering, providerRecovery: { ...recovery, thread: "other" } }
pair("stale provider turn", [stale], 15, 15)

const peer = { ...q, id: "peer", n: 1, at: now - 4 * M }
const short: Quest = { ...q, id: "short", n: 2, state: "going" }
const peers = { ...base, slots: 1, openQuests: [peer, short],
  openTasksByQuest: new Map([[peer.id, [{ ...active(1, 4), quest: peer.id }]]]) }
const room: Quest = { ...q, wait: { n: 1, at: now, key: "place", cause: "room" } }
pair("queue waits for six remaining worker minutes", [task(1)], 15, 21, room, peers)
pair("slots free separately at six and nine", three.slice(0, 2), 15, 24, room, {
  ...peers, slots: 2, openTasksByQuest: new Map([[peer.id, [active(1, 4), active(2, 1)].map(t => ({ ...t, quest: peer.id }))]]),
})
pair("unrelated outage", [task(1)], 15, 15, { ...room, wait: { ...room.wait!, key: "server:down" } }, peers)
pair("free worker", [task(1)], 15, 15, room, { ...peers, slots: 2 })
pair("elapsed room wait is not planning", [], 14, 18, { ...room, at: now - 4 * M, state: "posted" })
pair("before behind is written", [], 18, 29, { ...q, state: "posted", after: [1] }, peers)
const blocked = { ...room, behind: [1, 2, 1], stepFails: fails(8) }
pair("max of queue 6, blockers 11 and 2, retries 8 and 14", [{ ...task(1), stepFails: fails(14) }], 26, 29, blocked, peers)
check("unknown blocker", true, estimateWithBehind({ ...q, behind: [99] }, three, peers, now).blockedUnknown)
check("owner override", 15, estimateWithBehind({ ...blocked, wait: undefined, anyway: true, stepFails: undefined }, [task(1)], peers, now).middleMs / M)

pair("check then Angel and deployment once", [{ ...active(1, 0), check: run(0) }], 9, 9)
pair("repair tail upper only", [{ ...task(1), role: "repair" }], 19, 19)
pair("Angel upper only", [], 6, 6, { ...q, state: "judging" })
pair("deployment", [], 2, 2, { ...q, state: "going" })
check("Angel has no midpoint", true, estimateHeld({ ...q, state: "judging" }, [], base, now).atMostOnly)
check("Go remains conditional", "Done about 15 min after your Go", eta({ ...q, state: "asking", stepFails: fails(8) }, [task(1)], { forecast: base }, { now })?.text)
check("insufficient history", false, eta(q, three, { forecast: { ...base, model: { ...model, fullCount: 4 } } }, { now })?.known)
const deliveries: Quest[] = Array.from({ length: 5 }, (_, i) => {
  const ended = now + (i - 3) * 12 * M
  const at = ended - 10 * M
  return { ...q, id: "training-" + i, n: i, state: "delivered", at, ended, events: [
    { what: "posted", at }, { what: "planned", at: at + 2 * M }, { what: "delivered", at: ended },
  ] }
})
check("future fifth delivery cannot enable forecast", undefined,
  evaluateWay("kept", { ...q, state: "posted" }, [], deliveries, [], now, 2, { allowPrePlan: true, minQuests: 5 }))
const issued = eta(q, three, { forecast: base }, { now })
const original = JSON.stringify(issued)
const future = { ...peer, at: now + M }
pair("future peer cannot hold capacity", [task(1)], 15, 15, room, { ...peers, openQuests: [future] })
check("hidden future outcome", issued, eta({ ...q, ended: now + 80 * M, events: [{ what: "delivered", at: now + 80 * M }] }, three, { forecast: base }, { now }))
check("future wait cannot erase issued retry", 22, eta({ ...q, stepFails: fails(7), events: [
  { what: "waits", cause: "owner", at: now + M },
] }, [task(1)], { forecast: base }, { now })!.middle / M)
const later = estimateHeld({ ...q, stepFails: fails(7) }, three, base, now + 3 * M)
check("held retry counts down", 30, later.highMs / M)
check("prior display untouched", original, JSON.stringify(issued))
if (errors.length) throw new Error(errors.join(", "))
