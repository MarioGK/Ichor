import { etaModel, estimateWithBehind, type Forecast } from "../../src/eta.ts"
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
const peer = { ...q, id: "peer", n: 1, at: now - 4 * M }
const room: Quest = { ...q, wait: { n: 1, at: now, key: "place", cause: "room" } }

function check(count: number, freeSlots: number, slots: number | undefined, expected: number, elapsed = [4]) {
  const forecast = { ...base, freeSlots, slots, openQuests: [peer],
    openTasksByQuest: new Map([[peer.id, elapsed.map((age, i) => ({ ...active(i + 1, age), quest: peer.id }))]]) }
  const tasks = Array.from({ length: count }, (_, i) => task(i + 1))
  const minutes = estimateWithBehind(room, tasks, forecast, now).middleMs / M
  console.log(`tasks=${count} free=${freeSlots} limit=${slots} expected=${expected} minutes=${minutes}`)
  if (minutes !== expected) throw new Error("unexpected delivery time")
}

// Ten minutes per builder, six left on the peer, five for Angel and release.
check(1, 1, 2, 15)
check(2, 1, 2, 21)
check(2, 1, undefined, 21)
check(2, 1, 1, 25)
check(2, 0, 2, 31)
check(3, 1, 2, 25, [1, 4])
check(2, 2, 1, 25)
