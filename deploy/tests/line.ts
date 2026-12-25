/**
 * Unit tests for src/line.ts, agentsFit() in src/servers.ts, and WAIT_PLACE in src/status.ts.
 * Picked up automatically by `bun run check` via deploy/tests.ts.
 */
import {
  apartBlockers,
  commonFiles,
  compareLine,
  conflictPair,
  decideLine,
  fileBlockers,
  hasPlace,
  HOUR_MS,
  reallyWorking,
  specialFiles,
  WAIT_PLACE,
  type LineQuest,
} from "../../src/line.ts"
import { agentsFit, agentsFitOn } from "../../src/servers.ts"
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

// 1. Common files by counting: min 4, strictly > 1/3 of sample, fill to 12 with most recently ended, folder rule.
{
  // Fewer than 4 plans: nothing can be common.
  const tiny = [1, 2, 3].map(n => mk(n, { files: ["src/types.ts"] }))
  eq(commonFiles(tiny, "p1").size, 0, "sample < 4 yields no common files")

  // 6 plans: 3 touch src/a.ts (3 > 6/3, but < 4) -> NOT common; 4 touch src/b.ts -> common!
  const six = [
    ...Array.from({ length: 4 }, (_, i) => mk(i + 1, { files: ["src/b.ts", ...(i < 3 ? ["src/a.ts"] : []), `src/u${i}.ts`] })),
    mk(5, { files: ["src/u5.ts"] }),
    mk(6, { files: ["src/u6.ts"] }),
  ]
  const cSix = commonFiles(six, "p1")
  need(!cSix.has("src/a.ts"), "3 plans is below min 4")
  need(cSix.has("src/b.ts"), "4 of 6 plans is > 1/3 and >= 4")

  // 12 plans: exactly 4 of 12 is NOT > 1/3; 5 of 12 IS > 1/3.
  const twelve = Array.from({ length: 12 }, (_, i) => mk(i + 1, {
    files: [
      ...(i < 4 ? ["src/four.ts"] : []),
      ...(i < 5 ? ["src/five.ts"] : []),
      "README.md",
      "deploy/trial.ts",
      `src/u${i}.ts`,
    ],
  }))
  const cTwelve = commonFiles(twelve, "p1")
  need(!cTwelve.has("src/four.ts"), "4 of 12 is exactly 1/3, not more than a third")
  need(cTwelve.has("src/five.ts"), "5 of 12 is more than a third")
  need(!cTwelve.has("README.md") && !cTwelve.has("deploy/trial.ts"), "ignored paths never become common")

  // Fill to 12 with most recently ended quests (ignores older ended ones and other workspaces).
  const open3 = [1, 2, 3].map(n => mk(n, { files: ["src/common.ts", `src/o${n}.ts`] }))
  const recentEnded9 = Array.from({ length: 9 }, (_, i) => mk(10 + i, {
    state: i % 2 === 0 ? "delivered" : "stopped",
    ended: NOW - (9 - i) * 1_000,
    files: [i < 2 ? "src/common.ts" : `src/r${i}.ts`],
  }))
  const oldEnded5 = Array.from({ length: 5 }, (_, i) => mk(30 + i, {
    state: "delivered",
    ended: NOW - 100_000 - i * 1_000,
    files: ["src/old-only.ts"],
  }))
  const otherProj = Array.from({ length: 6 }, (_, i) => mk(50 + i, {
    project: "p2",
    files: ["src/other-proj.ts"],
  }))
  // Sample for p1 = 3 open + 9 recent ended = 12. src/common.ts is in 3+2=5 (> 12/3) -> common.
  // src/old-only.ts is only in the 5 oldest ended quests outside the 12-sample -> NOT common.
  const cFilled = commonFiles([...open3, ...recentEnded9, ...oldEnded5, ...otherProj], "p1")
  need(cFilled.has("src/common.ts"), "fill to 12 picks up 5 of 12 across open + recent ended")
  need(!cFilled.has("src/old-only.ts"), "ended quests beyond the 12 most recent must not enter sample")
  need(!cFilled.has("src/other-proj.ts"), "other workspace files must not enter sample")

  // When >= 12 open quests exist, ended quests do not dilute the sample.
  const open15 = Array.from({ length: 15 }, (_, i) => mk(i + 1, {
    files: [i < 6 ? "src/hot.ts" : `src/open-${i}.ts`],
  }))
  const ended10 = Array.from({ length: 10 }, (_, i) => mk(40 + i, {
    state: "delivered",
    ended: NOW - i * 100,
    files: ["src/ended-only.ts"],
  }))
  const cOpen15 = commonFiles([...open15, ...ended10], "p1")
  need(cOpen15.has("src/hot.ts"), "6 of 15 open is > 1/3")
  need(!cOpen15.has("src/ended-only.ts"), "ended quests ignored when >= 12 open")

  // Folder rule: a folder counts for files inside it via touches(); specialFiles uses deeper path.
  const folderSample = [
    mk(1, { files: ["./src/web/"] }),
    mk(2, { files: ["src/web"] }),
    mk(3, { files: ["src/web/app.tsx"] }),
    mk(4, { files: ["src/web/app.tsx"] }),
    mk(5, { files: ["src/web/app.tsx"] }),
    ...Array.from({ length: 7 }, (_, i) => mk(6 + i, { files: [`src/z${i}.ts`] })),
  ]
  const cFolder = commonFiles(folderSample, "p1")
  need(cFolder.has("src/web/app.tsx"), "2 folders + 3 files = 5 of 12 touching src/web/app.tsx -> common")
  need(cFolder.has("src/web"), "5 of 12 touch src/web -> common")
  eq(specialFiles(["src/web/"], ["src/web/app.tsx", "src/web/rare.tsx", "README.md", "deploy/tests/x.ts"], cFolder).join(","), "src/web/rare.tsx", "specialFiles uses deeper path, drops common & ignored")
}

// 2. One special file waits; waiting quests hold nobody; named ones do; non-working states hold nobody.
{
  const common = new Set(["src/types.ts"])

  // One special file out of 20 waits when the other quest really works.
  const a = mk(1, { begun: true, liveAgent: true, files: ["src/types.ts", "src/special.ts", ...Array.from({ length: 18 }, (_, i) => `src/a${i}.ts`)] })
  const b = mk(2, { files: ["src/types.ts", "src/special.ts", ...Array.from({ length: 18 }, (_, i) => `src/b${i}.ts`)] })
  const fb = fileBlockers(b, [a], common)
  eq(fb.length, 1, "one special file waits")
  eq(fb[0]!.files.join(","), "src/special.ts", "common file excluded from blocker files")

  // Only common files shared -> does NOT wait.
  const c = mk(3, { files: ["src/types.ts", "src/c-only.ts"] })
  eq(fileBlockers(c, [a], common).length, 0, "sharing only common files does not wait")

  // One-task hard 1 skips file wait, but NOT named wait.
  const trivial = mk(4, { tasks: 1, hard: 1, files: ["src/special.ts"] })
  eq(fileBlockers(trivial, [a], common).length, 0, "one-task hard 1 skips file wait")
  const trivialNamed = mk(5, { tasks: 1, hard: 1, files: ["src/unique.ts"], buildsOn: [2] })
  const decTriv = decideLine([a, b, trivialNamed], { now: NOW, agentsFit: () => 0 })
  eq(decTriv.find(d => d.id === "q-5")?.action, "named", "one-task hard 1 still waits on named quest even if named quest waits")

  // Waiting quests hold nobody through files: B waits for A, C shares special file only with B -> C starts!
  const qA = mk(1, { begun: true, liveAgent: true, files: ["src/ab.ts"] })
  const qB = mk(2, { files: ["src/ab.ts", "src/bc.ts"] })
  const qC = mk(3, { files: ["src/bc.ts"] })
  const decChain = decideLine([qA, qB, qC], { now: NOW, agentsFit: () => 0 })
  eq(decChain.find(d => d.id === "q-2")?.action, "files", "B waits behind working A")
  eq(decChain.find(d => d.id === "q-3")?.action, "admit", "C starts because waiting B holds nobody")

  // Stuck, paused, push?, going, asking, delivered, stopped hold nobody through files.
  const noHoldStates: QuestState[] = ["stuck", "paused", "push?", "going", "asking", "delivered", "stopped"]
  for (const st of noHoldStates) {
    const holder = mk(1, { state: st, begun: true, files: ["src/x.ts"] })
    need(!reallyWorking(holder), `state ${st} must not be reallyWorking`)
    const waiter = mk(2, { files: ["src/x.ts"] })
    const dec = decideLine([holder, waiter], { now: NOW, agentsFit: () => 0 })
    eq(dec.find(d => d.id === "q-2")?.action, "admit", `state ${st} holds nobody through files`)
  }

  // Named stuck quest (not pushed) DOES hold, while pushed stuck quest does not.
  const stuckUnpushed = mk(1, { state: "stuck", begun: true, files: ["src/x.ts"] })
  const namedByStuck = mk(2, { buildsOn: [1], files: ["src/y.ts"] })
  const decNamedStuck = decideLine([stuckUnpushed, namedByStuck], { now: NOW, agentsFit: () => 0 })
  const dNS = decNamedStuck.find(d => d.id === "q-2")
  need(dNS?.action === "named" && dNS.stuck.includes(1), `named stuck quest must hold: ${JSON.stringify(dNS)}`)

  const stuckPushed = mk(1, { state: "stuck", begun: true, pushed: NOW - 1000, files: ["src/x.ts"] })
  const decNamedPushed = decideLine([stuckPushed, namedByStuck], { now: NOW, agentsFit: () => 0 })
  eq(decNamedPushed.find(d => d.id === "q-2")?.action, "admit", "pushed stuck quest holds nobody even when named")

  // Active states (working, judging, pushing, planning-again with replanned) DO hold when begun and not held.
  const holdCases: Partial<LineQuest>[] = [
    { state: "working", begun: true },
    { state: "judging", begun: true },
    { state: "pushing", begun: true },
    { state: "planning", begun: true, replanned: true },
  ]
  for (const hc of holdCases) {
    const holder = mk(1, { ...hc, files: ["src/x.ts"] })
    need(reallyWorking(holder), `active state ${hc.state} (replanned=${hc.replanned}) must be reallyWorking`)
    const waiter = mk(2, { files: ["src/x.ts"] })
    const dec = decideLine([holder, waiter], { now: NOW, agentsFit: () => 0 })
    eq(dec.find(d => d.id === "q-2")?.action, "files", `active state ${hc.state} holds on shared special file`)
  }
  // Initial planning (not replanned) does not hold.
  need(!reallyWorking(mk(1, { state: "planning", begun: true, replanned: false })), "initial planning is not reallyWorking")
  // Held quest holds nobody.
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

// 5. Apart pairs (consecutive conflicts in same file, common files count, ignored do not) and 3-in-a-chain without circle.
{
  // Common files DO count for conflictPair, IGNORED_PATH files do NOT.
  const q1 = mk(1, { begun: true, conflict: { at: 100, files: ["src/types.ts"] } })
  const q2 = mk(2, { begun: true })
  const pair = conflictPair(q2, ["src/types.ts", "README.md"], [q1, q2])
  need(pair && pair.other.n === 1 && pair.files.join(",") === "src/types.ts", `expected pair with q1 on src/types.ts, got ${JSON.stringify(pair)}`)

  // Ignored-only conflict does not pair.
  eq(conflictPair(q2, ["README.md", "deploy/trial.ts"], [q1, q2]), undefined, "ignored files do not form apart pair")

  // Same quest conflicting twice in a row does not pair with itself.
  eq(conflictPair(q1, ["src/types.ts"], [q1, q2]), undefined, "same quest twice does not pair with itself")

  // Previous conflict was delivered (not open) -> does not pair.
  const q1Done = mk(1, { state: "delivered", conflict: { at: 100, files: ["src/types.ts"] } })
  eq(conflictPair(q2, ["src/types.ts"], [q1Done, q2]), undefined, "ended previous quest does not pair")

  // Different quest conflicted in between in another file -> not two in a row.
  const q3Mid = mk(3, { begun: true, conflict: { at: 150, files: ["src/other.ts"] } })
  eq(conflictPair(q2, ["src/types.ts"], [q1, q3Mid, q2]), undefined, "intervening conflict in different file breaks consecutive pair")

  // Higher number waits for lower number, never the reverse; goes on when older is stuck/paused/delivered/stopped.
  const pA = mk(1, { begun: true, apart: [2], apartFiles: { 2: ["src/types.ts"] } })
  const pB = mk(2, { begun: true, apart: [1], apartFiles: { 1: ["src/types.ts"] } })
  eq(apartBlockers(pA, [pA, pB]).length, 0, "older quest never waits for younger")
  const bBlock = apartBlockers(pB, [pA, pB])
  eq(bBlock.length, 1, "younger quest waits for older really-working quest")
  eq(bBlock[0]!.q.n, 1, "younger blocked by quest 1")
  eq(bBlock[0]!.files.join(","), "src/types.ts", "apart preserves conflicting file")
  for (const st of ["delivered", "stuck", "paused", "stopped"] as const) {
    eq(apartBlockers(pB, [{ ...pA, state: st }, pB]).length, 0, `younger goes on when older is ${st}`)
  }

  // Three in a chain: (1,2) and (2,3). 1 works -> 2 is held -> held 2 holds nobody -> 3 is NOT held (no circle).
  // A finished quest does not wait for an older one that is still being built (quest 39 behind quest 28 on 25 December).
  const finished = { ...pB, open: 0 }
  eq(apartBlockers(finished, [{ ...pA, open: 4 }, finished]).length, 0, "a finished quest goes first")
  eq(apartBlockers(finished, [{ ...pA, open: 0 }, finished]).length, 1, "when both are finished the older one goes first")
  eq(apartBlockers({ ...pB, open: 2 }, [{ ...pA, open: 0 }, pB]).length, 1, "an unfinished one waits as before")
  eq(apartBlockers({ ...pA, open: 3 }, [{ ...pA, open: 3 }, finished]).length, 0, "and the older one does not wait for it, so there is no circle")

  const c1 = mk(1, { begun: true, apart: [2], apartFiles: { 2: ["src/a.ts"] } })
  const c2Held = mk(2, { begun: true, apart: [1, 3], apartFiles: { 1: ["src/a.ts"], 3: ["src/b.ts"] }, behind: [1] })
  const c3 = mk(3, { begun: true, apart: [2], apartFiles: { 2: ["src/b.ts"] } })
  eq(apartBlockers(c1, [c1, c2Held, c3]).length, 0, "chain: 1 waits for nobody")
  eq(apartBlockers(c2Held, [c1, c2Held, c3]).length, 1, "chain: 2 waits for 1")
  eq(apartBlockers(c3, [c1, c2Held, c3]).length, 0, "chain: 3 does not wait for held 2 (no circle)")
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
  eq(stPlace.act, undefined, "no action button for place wait")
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
