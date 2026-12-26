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

// 1. Special files stay exclusive while the quest works. Common files remain parallel.
{
  const files = Array.from({ length: 20 }, (_, i) => `src/a${i}.ts`)
  for (const over of [{ state: "working" }, { state: "judging" }, { state: "pushing" }, { state: "planning", replanned: true }] as Partial<LineQuest>[]) {
    const working = mk(1, { ...over, begun: true, liveAgent: true, files })
    need(reallyWorking(working), `${over.state} is really working`)
    const dec = decideLine([working, mk(2, { files }), mk(3, { files, tasks: 1, hard: 1 })], { now: NOW, agentsFit: () => 9 })
    eq(dec.map(d => d.action).join(), "files,files", `special files are held while the other is ${over.state}`)
  }

  const opts = { now: NOW, agentsFit: () => 9 }
  const active = mk(1, { begun: true, liveAgent: true, files: ["src/types.ts", "./src/cart/", "README.md"] })
  const history = [6, 7, 8, 9].map(n => mk(n, { state: "delivered", files: ["src/types.ts", `src/feature-${n}.ts`] }))
  const common = mk(4, { files: ["src/types.ts", "README.md"] })
  eq(decideLine([active, ...history, common], opts)[0]?.action, "admit", "common and ignored paths stay parallel")
  eq(decideLine([{ ...active, files: ["src/types.ts"] }, ...history, common], opts)[0]?.action, "files", "even a common path stays exclusive when it is the whole job")
  const cart = mk(5, { files: ["src/cart/checkout.ts"], anyway: true })
  eq(decideLine([active, cart], opts)[0]?.action, "files", "Start anyway cannot bypass an active writer")
  eq(decideLine([active, { ...cart, project: "elsewhere" }], opts)[0]?.action, "admit", "paths belong to their project")

  const checkout = { files: ["checkout.ts"], tasks: 1 }
  const writer = mk(1, { ...checkout, begun: true, liveAgent: true })
  const marked = mk(2, { ...checkout, first: { at: NOW, with: [] } })
  const waiting = [marked, mk(3, checkout), mk(4, checkout)]
  eq(decideLine([writer, ...waiting], opts).map(d => d.action).join(), "files,files,files", "three requests cannot make checkout common")
  const paused = mk(1, { ...writer, state: "paused" })
  eq(decideLine([paused, marked], opts)[0]?.action, "files", "Pause keeps the active writer's reservation")
  eq(decideLine([{ ...paused, liveAgent: false }, ...waiting], opts).map(d => d.action).join(), "admit,files,files", "only the mark starts after the writer finishes")
  const resume = { ...writer, liveAgent: false, resuming: true }
  const next = { ...marked, begun: true, liveAgent: true }
  eq(decideLine([resume, next], opts)[0]?.action, "files", "Resume waits for the new writer")
  eq(decideLine([resume, mk(3, checkout)], opts).map(d => d.action).join(), "admit,files", "Resume reclaims the file before another start")

  const running = mk(3, { ...checkout, begun: true, liveAgent: true })
  const held = decideLine([resume, marked, running], opts)
  need(held.length === 2 && held.every(d => d.action === "files" && d.blockers.includes(3)), "Q1 and Q2 wait for the live Q3 writer")
  const released = decideLine([resume, marked, { ...running, state: "delivered", liveAgent: false }], opts)
  eq(released.find(d => d.id === marked.id)?.action, "admit", "marked Q2 starts when Q3 finishes")
  const blocked = released.find(d => d.id === resume.id)
  need(blocked?.action === "files" && blocked.blockers.join() === "2", "resumed Q1 waits for Q2")
  eq(decideLine([resume], { now: NOW, agentsFit: () => 0 })[0]?.action, "room", "even an uncontested resume needs room")
  eq(decideLine([{ ...resume, liveAgent: true }, marked], opts)[0]?.action, "files", "a still-live writer keeps its files during resume")

  // Identical multi-file plans stay exclusive even after delivered history touches both files, while differing plans sharing common infrastructure stay parallel.
  const pair = ["checkout.ts", "tax.ts"]
  const pairHistory = [21, 22, 23, 24].map(n => mk(n, { state: "delivered", ended: NOW - 10_000 + n, files: pair }))
  const runningPair = mk(26, { begun: true, liveAgent: true, files: pair })
  const markedPair = mk(25, { files: pair, first: { at: NOW, with: [] } })
  const markedPairReordered = mk(27, { files: ["./tax.ts", "checkout.ts"], first: { at: NOW, with: [] } })
  const pairDec = decideLine([...pairHistory, runningPair, markedPair], opts)
  need(pairDec[0]?.action === "files" && pairDec[0].blockers.join() === "26", `identical multi-file plan must wait behind running writer: ${JSON.stringify(pairDec)}`)
  eq(decideLine([...pairHistory, runningPair, markedPairReordered], opts)[0]?.action, "files", "reordered identical multi-file plan stays exclusive")

  const infraHistory = [31, 32, 33, 34].map(n => mk(n, { state: "delivered", ended: NOW - 10_000 + n, files: ["src/types.ts", "src/shared.ts", `src/feature-${n}.ts`] }))
  const infraRunning = mk(35, { begun: true, liveAgent: true, files: ["src/types.ts", "src/shared.ts", "src/cart.ts"] })
  const infraOther = mk(36, { files: ["src/types.ts", "src/shared.ts", "src/profile.ts"] })
  eq(decideLine([...infraHistory, infraRunning, infraOther], opts)[0]?.action, "admit", "differing plans sharing common infrastructure stay parallel")
  const infraIdenticalRun = mk(37, { begun: true, liveAgent: true, files: ["src/types.ts", "src/shared.ts"] })
  const infraIdenticalWait = mk(38, { files: ["src/types.ts", "src/shared.ts"], first: { at: NOW, with: [] } })
  eq(decideLine([...infraHistory, infraIdenticalRun, infraIdenticalWait], opts)[0]?.action, "files", "identical multi-file plan of common files stays exclusive")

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
  eq(sorted.join(","), "1,4,3,2,5,6", "order: (>1h or 1-task) by at/n, then others by at/n")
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
