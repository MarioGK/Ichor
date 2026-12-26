/**
 * Unit tests for src/line.ts, agentsFit() in src/servers.ts, and WAIT_PLACE in src/status.ts.
 * Picked up automatically by `bun run check` via deploy/tests.ts.
 */
import {
  compareLine,
  decideLine,
  hasPlace,
  HOUR_MS,
  reallyWorking,
  WAIT_PLACE,
  type LineQuest,
} from "../../src/line.ts"
import { agentsFit, agentsFitOn, busyCores, room } from "../../src/servers.ts"
import { eventReason, say, taskSay, WAIT_PLACE as STATUS_WAIT_PLACE } from "../../src/status.ts"
import * as store from "../../src/store.ts"
import type { Project, Quest, QuestState, Server, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const NOW = 1_750_000_000_000

function mk(n: number, over: Partial<LineQuest> = {}): LineQuest {
  return {
    id: `q-${n}`,
    n,
    project: "p1",
    state: "working",
    at: NOW - (100 - n) * 1_000,
    ready: NOW - (100 - n) * 1_000,
    files: [`src/only-${n}.ts`],
    tasks: 2,
    hard: 3,
    begun: false,
    ...over,
  }
}

// 1. The same files are no reason to wait, whoever writes them. Only building on another quest is.
{
  const files = ["checkout.ts", "tax.ts"], opts = { now: NOW, agentsFit: () => 9 }
  for (const over of [{ state: "working" }, { state: "judging" }, { state: "pushing" }, { state: "planning", replanned: true }] as Partial<LineQuest>[]) {
    const working = mk(1, { ...over, begun: true, liveAgent: true, files })
    need(reallyWorking(working), `${over.state} is really working`)
    const dec = decideLine([working, mk(2, { files }), mk(3, { files, tasks: 1, hard: 1 }), mk(4, { files, first: { at: NOW, with: [] } })], opts)
    eq(dec.map(d => d.action).join(), "admit,admit,admit", `three quests on the same files begin beside one that is ${over.state}`)
    eq(dec[0]?.id, "q-4", "the marked one first")
  }
  const resume = mk(1, { files, begun: true, resuming: true })
  eq(decideLine([resume, mk(2, { files, begun: true, liveAgent: true })], opts)[0]?.action, "admit", "nor does one that goes on wait")
  eq(decideLine([resume], { now: NOW, agentsFit: () => 0 })[0]?.action, "room", "it needs room like all others")

  // A quest that names another waits for it, also when that one is stuck, but not once it is on the main branch.
  const named = mk(2, { buildsOn: [1], files: ["src/y.ts"] })
  eq(decideLine([mk(1, { begun: true, liveAgent: true }), named], { now: NOW, agentsFit: () => 9 })[0]?.action, "named", "a quest waits for the one it builds on")
  const byStuck = decideLine([mk(1, { state: "stuck", begun: true }), named], { now: NOW, agentsFit: () => 9 })[0]
  need(byStuck?.action === "named" && byStuck.stuck.includes(1), `a stuck quest that is named holds: ${JSON.stringify(byStuck)}`)
  eq(decideLine([mk(1, { state: "stuck", begun: true, pushed: NOW - 1_000 }), named], { now: NOW, agentsFit: () => 9 })[0]?.action, "admit", "a stuck quest that is on main holds nobody")
  eq(decideLine([mk(1, { state: "delivered", begun: true }), named], { now: NOW, agentsFit: () => 9 })[0]?.action, "admit", "a live quest holds nobody")

  need(!reallyWorking(mk(1, { state: "planning", begun: true, replanned: false })), "initial planning is not reallyWorking")
  need(!reallyWorking(mk(1, { state: "working", begun: true, behind: [99] })), "held quest is not reallyWorking")
}

// 3. No limit of quests or agents: only memory that is really short holds a new one back, and it goes on when some is free.
{
  eq(hasPlace(1, 0), true, "one more agent fits")
  eq(hasPlace(0, 0), false, "no memory, no new agent")
  eq(hasPlace(3, 3), false, "those that have just begun take the last memory")
  const thirty = Array.from({ length: 30 }, (_, i) => mk(i + 1))
  eq(decideLine(thirty, { now: NOW, agentsFit: () => 40 }).filter(d => d.action === "admit").length, 30, "thirty quests begin at once")
  const many = Array.from({ length: 40 }, (_, i) => mk(100 + i, { begun: true, liveAgent: true }))
  eq(decideLine([...many, mk(1)], { now: NOW, agentsFit: () => 1 })[0]?.action, "admit", "forty that work hold nobody")
  const short = decideLine(thirty, { now: NOW, agentsFit: () => 2 })
  eq(short.filter(d => d.action === "admit").length, 2, "with memory for two, two begin")
  eq(short.filter(d => d.action === "room").length, 28, "and the others wait for memory")
  eq(decideLine([mk(7, { anyway: true })], { now: NOW, agentsFit: () => 0 })[0]?.action, "admit", "Start anyway skips the wait")
  eq(decideLine([mk(1, { archived: true }), mk(2)], { now: NOW, agentsFit: () => 1 }).length, 1, "archived candidates are ignored")
}

// 4. Order and the one-hour rule.
{
  const oldMultiWaitOver1h = mk(1, { tasks: 4, at: NOW - 7_200_000, ready: NOW - HOUR_MS - 1 })
  const oldMultiExact1h = mk(2, { tasks: 4, at: NOW - 7_000_000, ready: NOW - HOUR_MS })
  const smallNewer = mk(3, { tasks: 1, at: NOW - 1_000, ready: NOW - 1_000 })
  const smallOlder = mk(4, { tasks: 1, at: NOW - 5_000, ready: NOW - 5_000 })
  const tieA = mk(5, { tasks: 3, at: NOW - 500, ready: NOW - 500 })
  const tieB = mk(6, { tasks: 3, at: NOW - 500, ready: NOW - 500 })
  const sorted = [tieB, oldMultiExact1h, smallNewer, tieA, smallOlder, oldMultiWaitOver1h]
    .sort((a, b) => compareLine(a, b, NOW))
    .map(q => q.n)
  eq(sorted.join(","), "1,2,4,3,5,6", "equal priorities use age then number regardless of task count")
}

// 6. servers.ts agentsFitOn() & agentsFit(): reuses room() conditions, math, floor, sum, not-measured = 0.
{
  const s1: Server = {
    id: "srv-a", ssh: null, on: true,
    // least = min(4, 32*0.2) = 4; 10 - 4 = 6 GB for agents of 0.6 GB. Cores that all work change nothing.
    load: { at: Date.now(), online: true, cores: 8, load1: 80, freeGb: 10, totalGb: 32, diskGb: 50 },
  }
  const s2: Server = {
    id: "srv-b", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0.5, freeGb: 4.5, totalGb: 32, diskGb: 50 },
  }
  const sUnmeasured: Server = { id: "srv-u", ssh: null, on: true }
  const sLowDisk: Server = {
    id: "srv-d", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 4 },
  }
  const sAsleep: Server = {
    id: "srv-r", ssh: null, on: true,
    rented: { instance: "i1", state: "asleep", made: Date.now() },
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 50 },
  }
  // Busy cores, not the load average: a load of 55 on 46 cores that are two thirds idle leaves room.
  eq(Math.round(busyCores(46, 55, [1_000, 10_000, 1_300, 11_000])), 14, "30 % of 46 cores work")
  eq(Math.round(busyCores(46, 55, [1_000, 10_000, 1_300, 11_000], 40)), 27, "evened out with the measure before")
  eq(busyCores(4, 40, [0, 0, 1, 100]), 40 / 3, "a load of ten times the cores counts by itself")
  eq(busyCores(4, 3.5, []), 3.5, "without the numbers of the cores the load average counts")
  eq(agentsFitOn(s1), 10, "memory for ten, though every core works")
  need(room(s1) > 0, "a server whose cores all work still takes agents")
  eq(agentsFitOn(s2), 0, "half a GB above the least is not enough for an agent")
  eq(room(s2), 0, "short memory sends new agents elsewhere")
  eq(agentsFitOn(sUnmeasured), 0, "unmeasured server fits 0")
  eq(agentsFitOn(sLowDisk), 0, "low disk server fits 0")
  eq(agentsFitOn(sAsleep), 0, "sleeping rented server fits 0")

  for (const s of [s1, s2, sUnmeasured, sLowDisk, sAsleep]) store.show("server", s)
  const projAll: Project = {
    id: "p-all", name: "All", url: "u", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  }
  const projOnly1: Project = { ...projAll, id: "p-only", rule: "only", servers: ["srv-a"] }
  eq(agentsFit(projAll), 10, "agentsFit sums over the servers that a project may use")
  eq(agentsFit(projOnly1), 10, "agentsFit respects project server rule")

  // West and east can start together. A third workspace must wait even
  // if it gains access to both workers before either thread has begun.
  need(!store.db, "Run the queue test without a TerraScale key")
  await import("../../src/quests.ts")
  const { admitLine, lineSnapshot } = await import("../../src/engine/line.ts")
  for (const id of ["west", "east"]) store.show("server", { ...s1, id, load: { ...s1.load!, freeGb: 5 } })
  const pools = [["west"], ["east"], ["west"]]
  pools.forEach((servers, i) => {
    const id = `queue-${i}`
    store.show("project", { ...projOnly1, id, servers })
    store.show("quest", { id, project: id, n: i + 1, title: id, goal: id, at: NOW + i, round: 1, state: "working" })
    store.show("task", { id, quest: id, n: 1, title: id, brief: id, after: [], state: "waiting", tries: 0 })
  })
  for (let tick = 1; tick <= 2; tick++) {
    admitLine()
    const admitted = lineSnapshot().quests.filter(q => q.began !== undefined).map(q => q.id)
    console.log("One slot per worker, tick", tick, "admitted", admitted)
    eq(admitted.join(), "queue-0,queue-1", "independent workers fill without double-booking shared slots")
    if (tick === 1) store.show("project", { ...projOnly1, id: "queue-2", servers: ["west", "east"] })
  }
  store.show("quest", { ...store.get("quest", "queue-0")!, state: "stopped" })
  admitLine()
  need(lineSnapshot().byId.get("queue-2")?.began, "the next quest takes the released slot")
}

// 7. status.ts WAIT_PLACE constant, quest & task sentences, missing server unchanged, guests see no reason.
{
  eq(WAIT_PLACE, "Waits for free memory on the servers.", "WAIT_PLACE exact text")
  eq(STATUS_WAIT_PLACE, WAIT_PLACE, "exported as one constant")

  const qPlace: Quest = {
    id: "q-place", n: 7, project: "p1", title: "Wait for place", goal: "Goal",
    state: "working", round: 1, at: NOW, why: WAIT_PLACE,
    events: [{ at: NOW, what: "waits", cause: "room", why: WAIT_PLACE }],
  }
  const tPlace: Task = {
    id: "q-place-1", quest: qPlace.id, n: 1, title: "Task 1", brief: "Do it",
    after: [], state: "waiting", tries: 0,
  }
  const stPlace = say(qPlace, [tPlace], { now: NOW })
  eq(stPlace.now, WAIT_PLACE, "quest say().now is exact WAIT_PLACE")
  eq(stPlace.you, "You have nothing to do.", "quest say().you stays You have nothing to do.")
  eq(stPlace.group, "wait", "quest group is wait")
  eq(stPlace.act?.what, "first", "place wait offers This one first")
  eq(stPlace.act?.label, "This one first", "place wait action label is This one first")
  const stPlaceFirst = say({ ...qPlace, first: { at: NOW, with: [] } }, [tPlace], { now: NOW })
  eq(stPlaceFirst.now, "First in line. Gets the next free place.", "marked place wait now")
  eq(stPlaceFirst.act, undefined, "already-first place wait has no action button")
  eq(taskSay(tPlace, qPlace, [tPlace]).waits, WAIT_PLACE, "waiting task says exact WAIT_PLACE")
  eq(eventReason({ at: NOW, what: "waits", cause: "room", why: WAIT_PLACE }), WAIT_PLACE, "eventReason says exact WAIT_PLACE")

  // Guests see no reason.
  const guestPlace = say(qPlace, [tPlace], { guest: true, now: NOW })
  const guestNormal = say({ ...qPlace, why: undefined, events: [] }, [tPlace], { guest: true, now: NOW })
  eq(JSON.stringify(guestPlace), JSON.stringify(guestNormal), "guests see no place-wait reason")

  // Missing server reports no server answers; full server keeps its generic sentence.
  const qNoServer: Quest = {
    ...qPlace, id: "q-nosrv", why: "No server answers.",
    events: [{ at: NOW, what: "waits", cause: "room", why: "No server answers." }],
  }
  const tNoServer: Task = { ...tPlace, id: "q-nosrv-1", quest: qNoServer.id }
  eq(say(qNoServer, [tNoServer], { now: NOW }).now, "No server answers right now.", "missing server quest sentence")
  eq(taskSay(tNoServer, qNoServer, [tNoServer]).waits, "Waits for a free server.", "missing server task sentence unchanged")

  const qFullServer: Quest = {
    ...qPlace, id: "q-fullsrv", why: "All servers are full.",
    events: [{ at: NOW, what: "waits", cause: "room", why: "All servers are full." }],
  }
  const tFullServer: Task = { ...tPlace, id: "q-fullsrv-1", quest: qFullServer.id }
  eq(say(qFullServer, [tFullServer], { now: NOW }).now, "Waiting for a free server to run the next task.", "full server quest sentence unchanged")
  eq(taskSay(tFullServer, qFullServer, [tFullServer]).waits, "Waits for a free server.", "full server task sentence unchanged")
}

console.log("PASS deploy/tests/line.ts")
