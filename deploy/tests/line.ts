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
import { agentsFit, agentsFitOn, busyCores } from "../../src/servers.ts"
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

// 1. Shared files hold nobody: quests are built side by side, and only a quest that another builds on is waited for.
{
  const files = Array.from({ length: 20 }, (_, i) => `src/a${i}.ts`)
  for (const over of [{ state: "working" }, { state: "judging" }, { state: "pushing" }, { state: "planning", replanned: true }] as Partial<LineQuest>[]) {
    const working = mk(1, { ...over, begun: true, liveAgent: true, files })
    need(reallyWorking(working), `${over.state} is really working`)
    const dec = decideLine([working, mk(2, { files }), mk(3, { files, tasks: 1, hard: 1 })], { now: NOW, agentsFit: () => 0 })
    eq(dec.map(d => d.action).join(), "admit,admit", `the same twenty files hold nobody while the other is ${over.state}`)
  }

  // A quest that names another waits for it, also when that one is stuck, but not once it is on the main branch.
  const named = mk(2, { buildsOn: [1], files: ["src/y.ts"] })
  eq(decideLine([mk(1, { begun: true, liveAgent: true }), named], { now: NOW, agentsFit: () => 0 })[0]?.action, "named", "a quest waits for the one it builds on")
  const byStuck = decideLine([mk(1, { state: "stuck", begun: true }), named], { now: NOW, agentsFit: () => 0 })[0]
  need(byStuck?.action === "named" && byStuck.stuck.includes(1), `a stuck quest that is named holds: ${JSON.stringify(byStuck)}`)
  eq(decideLine([mk(1, { state: "stuck", begun: true, pushed: NOW - 1_000 }), named], { now: NOW, agentsFit: () => 0 })[0]?.action, "admit", "a stuck quest that is on main holds nobody")
  eq(decideLine([mk(1, { state: "delivered", begun: true }), named], { now: NOW, agentsFit: () => 0 })[0]?.action, "admit", "a live quest holds nobody")

  need(!reallyWorking(mk(1, { state: "planning", begun: true, replanned: false })), "initial planning is not reallyWorking")
  need(!reallyWorking(mk(1, { state: "working", begun: true, behind: [99] })), "held quest is not reallyWorking")
}

// 3. Place limits: at least six, more when servers have room, global across workspaces, anyway skips all waits.
{
  eq(hasPlace(5, 0, 5), true, "fewer than 6 always has place")
  eq(hasPlace(6, 0, 0), false, "6 running and 0 fit has no place")
  eq(hasPlace(6, 1, 0), false, "floor(1/2) - 0 = 0 -> no place")
  eq(hasPlace(6, 2, 0), true, "floor(2/2) - 0 = 1 > 0 -> has place")
  eq(hasPlace(6, 2, 1), false, "floor(2/2) - 1 = 0 -> starting prevents stampede")
  eq(hasPlace(6, 6, 2), true, "floor(6/2) - 2 = 1 > 0 -> has place")

  // 7 quests without shared files, agentsFit = 0 -> 6 admitted, 7th gets "room".
  const seven = Array.from({ length: 7 }, (_, i) => mk(i + 1))
  const dec7 = decideLine(seven, { now: NOW, agentsFit: () => 0 })
  eq(dec7.filter(d => d.action === "admit").length, 6, "6 of 7 admitted when agentsFit is 0")
  eq(dec7.find(d => d.id === "q-7")?.action, "room", "7th waits for a free place")

  // anyway skips place wait (and named/file waits).
  const sevenAnyway = [...seven.slice(0, 6), mk(7, { anyway: true })]
  const dec7Anyway = decideLine(sevenAnyway, { now: NOW, agentsFit: () => 0 })
  eq(dec7Anyway.filter(d => d.action === "admit").length, 7, "anyway skips place wait")

  // More than 6 when servers have room: 6 already running with live agents, agentsFit = 6 -> floor(6/2) = 3 more admitted.
  const running6 = Array.from({ length: 6 }, (_, i) => mk(i + 1, {
    project: i < 3 ? "p1" : "p2",
    begun: true,
    liveAgent: true,
  }))
  const waiting5 = Array.from({ length: 5 }, (_, i) => mk(10 + i, { project: "p1" }))
  const decMore = decideLine([...running6, ...waiting5], { now: NOW, agentsFit: () => 6 })
  eq(decMore.filter(d => d.action === "admit").length, 3, "floor(6/2)=3 more admitted across workspaces")
  eq(decMore.filter(d => d.action === "room").length, 2, "remaining 2 wait for a free place")

  // Archived workspace quests do not count toward global running count.
  const archived6 = Array.from({ length: 6 }, (_, i) => mk(i + 1, { project: "arch", archived: true, begun: true, liveAgent: true }))
  const live1 = mk(10, { project: "p1" })
  const decArch = decideLine([...archived6, live1], { now: NOW, agentsFit: () => 0 })
  eq(decArch.length, 1, "archived candidates ignored")
  eq(decArch[0]!.action, "admit", "archived running quests do not consume slots")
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
  eq(sorted.join(","), "1,4,3,2,5,6", "order: (>1h or 1-task) by at/n, then others by at/n")
}

// 6. servers.ts agentsFitOn() & agentsFit(): reuses room() conditions, math, floor, sum, not-measured = 0.
{
  const s1: Server = {
    id: "srv-a", ssh: null, on: true,
    // cpuHead = 8*1.25 - 1 = 9 -> 9/2 = 4.5 -> 4
    // least = min(4, 32*0.2) = 4; memHead = 10 - 4 = 6 -> 6/1.5 = 4
    // cores - atWork = 8 - 0 = 8 -> min(4.5, 4, 8) = 4
    load: { at: Date.now(), online: true, cores: 8, load1: 1, freeGb: 10, totalGb: 32, diskGb: 50 },
  }
  const s2: Server = {
    id: "srv-b", ssh: null, on: true,
    // cpuHead = 4*1.25 - 0.5 = 4.5 -> 2.25; memHead = 16 - 4 = 12 -> 8; cores = 4 -> floor(2.25) = 2
    load: { at: Date.now(), online: true, cores: 4, load1: 0.5, freeGb: 16, totalGb: 32, diskGb: 50 },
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
  eq(agentsFitOn(s1), 4, "agentsFitOn s1 = 4")
  eq(agentsFitOn(s2), 2, "agentsFitOn s2 = 2")
  eq(agentsFitOn(sUnmeasured), 0, "unmeasured server fits 0")
  eq(agentsFitOn(sLowDisk), 0, "low disk server fits 0")
  eq(agentsFitOn(sAsleep), 0, "sleeping rented server fits 0")

  for (const s of [s1, s2, sUnmeasured, sLowDisk, sAsleep]) store.show("server", s)
  const projAll: Project = {
    id: "p-all", name: "All", url: "u", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  }
  const projOnly1: Project = { ...projAll, id: "p-only", rule: "only", servers: ["srv-a"] }
  eq(agentsFit(projAll), 6, "agentsFit sums across allowed usable servers (4 + 2)")
  eq(agentsFit(projOnly1), 4, "agentsFit respects project server rule")
}

// 7. status.ts WAIT_PLACE constant, quest & task sentences, missing server unchanged, guests see no reason.
{
  eq(WAIT_PLACE, "Waits for a free place.", "WAIT_PLACE exact text")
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

  // Missing/full server keeps its existing sentences.
  const qNoServer: Quest = {
    ...qPlace, id: "q-nosrv", why: "No server answers.",
    events: [{ at: NOW, what: "waits", cause: "room", why: "No server answers." }],
  }
  const tNoServer: Task = { ...tPlace, id: "q-nosrv-1", quest: qNoServer.id }
  eq(say(qNoServer, [tNoServer], { now: NOW }).now, "Waiting for a free server to run the next task.", "missing server quest sentence unchanged")
  eq(taskSay(tNoServer, qNoServer, [tNoServer]).waits, "Waits for a free server.", "missing server task sentence unchanged")
}

console.log("PASS deploy/tests/line.ts")
