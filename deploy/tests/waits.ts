/**
 * Unit checks for quest waits (src/waits.ts, src/status.ts, src/needs.ts, src/proving.ts, src/ask.ts, src/decide.ts):
 * - starts itself again in its own temporary home so store and git state are isolated
 * - wait sentences (single, grouped, behind, rent, cleanup): plain, bounded, no Git/T3 Code/thread words
 * - needsYou & openNeeds agreement for owner vs self-ending waits (including pickServer & gitWait)
 * - stored waitSeq and message ids after more than 400 events (surviving event truncation without "resumed")
 * - archived / gone room routing for waits and open questions (each once)
 * - workspace grouping for server / Git / rent waits and open-question exclusion
 * - persisted stepFails / finishFails counters and harmless help.state "looking"
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (!process.env.ICHOR_WAITS_CHILD) {
  const home = mkdtempSync(join(tmpdir(), "ichor-waits-test-"))
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        ICHOR_HOME: home,
        T3CODE_HOME: join(home, "t3"),
        ICHOR_TEST: "1",
        ICHOR_WAITS_CHILD: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exit(res.exitCode || 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const askMod = await import("../../src/ask.ts")
const decideMod = await import("../../src/decide.ts")
const elasticMod = await import("../../src/elastic.ts")
const modelsMod = await import("../../src/models.ts")
const needsMod = await import("../../src/needs.ts")
const provingMod = await import("../../src/proving.ts")
const questsMod = await import("../../src/quests.ts")
const serversMod = await import("../../src/servers.ts")
const statusMod = await import("../../src/status.ts")
const store = await import("../../src/store.ts")
const waitsMod = await import("../../src/waits.ts")
import type { GroupWaitKind } from "../../src/status.ts"
import type { Happened, Project, Quest, Room, Server, User } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const FORBIDDEN = /\b(branch|branches|commit|commits|committed|merge|merges|merged|merging|push|pushes|pushed|pushing|main|origin|conflict|conflicts|worktree|worktrees|thread|threads|rebase|rebased|rebasing|undefined|nan|t3 code)\b/i

function checkPlain(text: string, label: string, max = 200) {
  need(typeof text === "string" && text.trim().length > 0, `${label}: empty text`)
  need(text.length <= max, `${label}: too long (${text.length} > ${max}): ${text}`)
  const bad = FORBIDDEN.exec(text)
  need(!bad, `${label}: forbidden word "${bad?.[0]}" in "${text}"`)
}

const now = Date.now()
const owner: User = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: now - 10_000 })
const models: Project["models"] = {
  god: "a/m:medium",
  leader: "a/m:high",
  party: "a/m:medium",
  judge: "a/m:high",
  helper: "a/m:low",
}
const p: Project = store.save("project", {
  id: "p-waits",
  name: "Lantern",
  url: "https://example.invalid/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models,
})
const pOnlyNone: Project = store.save("project", {
  id: "p-none",
  name: "Barred",
  url: "https://example.invalid/barred.git",
  branch: "main",
  rule: "only",
  servers: [],
  push: "alone",
  models,
})

// --- 1. Sentences in src/status.ts: single waits, grouped waits, behind waits, rent waits, cleanup ---
{
  const rentCases: [string, string | undefined, { owner?: boolean; halted?: boolean; rentOn?: boolean }][] = [
    ["rent off", undefined, { rentOn: false }],
    ["halted", "Everything is stopped until you say go.", { halted: true }],
    ["missing key", "The key of Agent 37 is missing (AGENT37_KEY).", { owner: true }],
    ["past due", "The account at Agent 37 is past due.", { owner: true }],
    ["low balance", "The balance at Agent 37 (0.00 USD) does not cover one day of a machine.", { owner: true }],
    ["month limit", "The limit for this month (10 USD) is used up.", { owner: true }],
    ["day limit", "The limit for one day (1 USD) is used up.", { owner: false }],
    ["generic owner", "Something else", { owner: true }],
  ]
  for (const [label, why, opts] of rentCases) {
    const s = statusMod.rentWaitSentence(why, opts)
    checkPlain(s, `rentWaitSentence(${label})`, 160)
  }

  const groupKinds: GroupWaitKind[] = [
    "server:down",
    "server:full",
    "server:fail",
    "git",
    "owner:no-server",
    "owner:disk",
    "owner:git-access",
    "owner:rent-off",
    "rent",
  ]
  const three = [
    { n: 1, title: "First quest" },
    { n: 2, title: "Second quest" },
    { n: 3, title: "Third quest" },
  ]
  for (const kind of groupKinds) {
    const oneLine = statusMod.groupWaitLine([three[0]!], kind, { rentWhy: "The limit for this month (10 USD) is used up.", rentOwner: true })
    checkPlain(oneLine, `groupWaitLine(1, ${kind})`)
    need(oneLine.includes("Quest 1:"), `groupWaitLine(1, ${kind}) should name Quest 1: ${oneLine}`)

    const threeLine = statusMod.groupWaitLine(three, kind, { rentWhy: "The limit for this month (10 USD) is used up.", rentOwner: true })
    checkPlain(threeLine, `groupWaitLine(3, ${kind})`)
    need(threeLine.includes("Quests 1, 2 and 3"), `groupWaitLine(3, ${kind}) should name all three quests: ${threeLine}`)
  }

  // Many quests stay within 200 chars.
  const twenty = Array.from({ length: 20 }, (_, i) => ({ n: i + 1, title: `Quest number ${i + 1}` }))
  checkPlain(statusMod.groupWaitLine(twenty, "server:down"), "groupWaitLine(20, server:down)")

  // Cleanup give-up line.
  checkPlain(statusMod.cleanupGiveUpLine({ n: 9, title: "A very long quest title for cleanup check" }), "cleanupGiveUpLine", 160)

  // Behind quest waiting for owner (push?) names blocker and offers Start anyway.
  const qBehindOwner: Quest = {
    id: "q-bo", n: 2, project: p.id, title: "Child quest", goal: "g", state: "working", round: 1, at: now,
    behind: [1], behindOwner: [1],
    events: [{ at: now, what: "posted" }, { at: now, what: "waits", cause: "quest" }],
  }
  const stBO = statusMod.say(qBehindOwner, [], { title: n => (n === 1 ? "Parent quest" : undefined) })
  eq(stBO.needs, false, "behindOwner say().needs matches needsYou")
  eq(needsMod.needsYou(qBehindOwner), false, "behindOwner needsYou is false (blocker notifies)")
  need(stBO.now.includes("quest 1") && stBO.now.includes("waits for you"), `behindOwner now: ${stBO.now}`)
  const wlBO = statusMod.waitLine(qBehindOwner, [], { title: n => (n === 1 ? "Parent quest" : undefined) })
  checkPlain(wlBO, "waitLine(behindOwner)", 160)
  need(wlBO.includes("quest 1") && wlBO.includes("Start anyway"), `waitLine(behindOwner) must name blocker & offer Start anyway: ${wlBO}`)

  // No server answers wait sentence is distinct and clean.
  const qDown: Quest = {
    id: "q-down", n: 3, project: p.id, title: "Down", goal: "g", state: "working", round: 1, at: now,
    why: "No server answers.",
    events: [{ at: now, what: "posted" }, { at: now, what: "waits", cause: "room", why: "No server answers." }],
  }
  const stDown = statusMod.say(qDown, [])
  eq(stDown.now, "No server answers right now.", "no server answers card text")
  eq(stDown.needs, false, "no server answers needs=false")
  eq(needsMod.needsYou(qDown), false, "no server answers needsYou=false")
  checkPlain(statusMod.waitLine(qDown, []), "waitLine(server:down)", 160)
}

// --- 2. needsYou, openNeeds, pickServer, place, gitWait, and models.pick agreement ---
{
  const currentNeeds = () => needsMod.openNeeds({
    quests: store.all("quest"),
    tasks: store.all("task"),
    messages: store.all("message"),
    projects: store.all("project"),
    rooms: store.all("room"),
    users: store.all("user"),
    settings: store.get("settings", "main"),
  })

  // gitWait: no allowed server -> owner; offline own server -> room; auth -> owner; transient git -> git
  const gwNoSrv = questsMod.gitWait("This project allows no server that is on.")
  eq(gwNoSrv.cause, "owner", "gitWait no allowed server cause")
  eq(gwNoSrv.owner, true, "gitWait no allowed server owner")
  const gwOff = questsMod.gitWait("No own server that this workspace may use answers.")
  eq(gwOff.cause, "room", "gitWait offline own server cause")
  eq(gwOff.wait, "No server answers.", "gitWait offline own server text")
  const gwGit = questsMod.gitWait("Could not resolve host")
  eq(gwGit.cause, "git", "gitWait transient git cause")
  eq(gwGit.owner, undefined, "gitWait transient git not owner")

  // pickServer in proving.ts: no allowed server -> cause "owner", owner: true; full disk -> cause "owner", owner: true
  const prNoSrv = await provingMod.prove(pOnlyNone, { commit: "a".repeat(40), wants: [{ run: "true" }] })
  need("wait" in prNoSrv && prNoSrv.cause === "owner" && prNoSrv.owner === true,
    `pickServer no allowed server must be owner:true: ${JSON.stringify(prNoSrv)}`)

  const fullDiskSrv: Server = store.save("server", {
    id: "srv-disk", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 16, totalGb: 32, diskGb: 1 },
  })
  const prDisk = await provingMod.prove(p, { commit: "a".repeat(40), wants: [{ run: "true" }] })
  need("wait" in prDisk && prDisk.cause === "owner" && prDisk.owner === true,
    `pickServer full disk must be owner:true: ${JSON.stringify(prDisk)}`)
  const plDisk = serversMod.place(p)
  need("full" in plDisk && plDisk.cause === "owner", `place full disk must be cause owner: ${JSON.stringify(plDisk)}`)
  store.remove("server", fullDiskSrv.id)

  // models.pick: all limited -> owner:false, cause:"limit"; free alternative -> owner:true, cause:"owner"
  modelsMod.spent("a/m:medium", "rate limit resets in 30m")
  const pLim = modelsMod.pick(p, "party")
  need("wait" in pLim && pLim.cause === "limit" && pLim.owner === false, `all-limited pick must be owner:false, cause:limit: ${JSON.stringify(pLim)}`)
  const pWithAlt: Project = { ...p, fallback: "ask", allowed: { party: ["a/m2:medium"] } }
  const pChoice = modelsMod.pick(pWithAlt, "party")
  need("wait" in pChoice && pChoice.cause === "owner" && pChoice.owner === true && !!pChoice.wants,
    `free-alternative pick must be owner:true, cause:owner: ${JSON.stringify(pChoice)}`)
  modelsMod.clearLimits()

  // Renting off while quest needs an asleep rented server -> cause:"owner", needsYou:true, 1 owner need, asks:true immediately
  store.save("server", {
    id: "a37-unit", ssh: null, on: false,
    rented: { instance: "i-unit", state: "asleep", made: now - 60_000, idle_since: now - 30_000 },
  })
  store.save("settings", { id: "main", rent: { ...elasticMod.defaults, on: false } })
  const qRentOff = store.save("quest", {
    id: "q-rent-off", n: 10, project: p.id, title: "Rented work", goal: "g", state: "working", round: 1, at: now - 5_000,
    events: [{ at: now - 5_000, what: "posted" }],
  })
  store.save("task", {
    id: "q-rent-off-1", quest: qRentOff.id, n: 1, title: "Build", brief: "b", role: "builder", after: [], state: "running", tries: 1,
    run: { server: "a37-unit", thread: "thr-rent", link: "t3://x", model: "a/m:medium", started: now - 4_000 },
  })
  waitsMod.waitsTick(now)
  const qROAfter = store.get("quest", qRentOff.id)!
  eq(needsMod.needsYou(qROAfter), true, "renting off with asleep rented run must set needsYou=true")
  eq(statusMod.say(qROAfter, store.all("task")).needs, true, "say().needs matches needsYou for rent-off")
  const roMsgs = store.all("message").filter(m => m.quest === qRentOff.id && m.id.startsWith("wait-"))
  eq(roMsgs.length, 1, "rent-off must post 1 message immediately")
  eq(roMsgs[0]!.asks, true, "rent-off message must have asks:true")
  checkPlain(roMsgs[0]!.text, "rent-off message")
  const roNeeds = currentNeeds().filter(n => n.quest === qRentOff.id)
  eq(roNeeds.length, 1, "rent-off must open exactly 1 need (no duplicate from wait- message)")
  eq(roNeeds[0]!.kind, "owner", "rent-off need kind is owner")

  // Turning renting back on clears the wait cleanly and needsYou returns false.
  store.save("settings", { id: "main", rent: { ...elasticMod.defaults, on: true } })
  waitsMod.waitsTick(now + 100)
  const qROCleared = store.get("quest", qRentOff.id)!
  eq(qROCleared.wait, undefined, "turning renting back on clears q.wait")
  eq(needsMod.needsYou(qROCleared), false, "turning renting back on clears needsYou")

  // Clean up test docs for next sections.
  store.remove("task", "q-rent-off-1")
  store.remove("quest", qRentOff.id)
  store.remove("server", "a37-unit")
  store.remove("message", roMsgs[0]!.id)
}

// --- 3. Message IDs after > 400 events (waitSeq independent of q.events truncation and "resumed") ---
{
  const delay = 1_000
  const origDelay = waitsMod.waitTiming.delayMs
  waitsMod.waitTiming.delayMs = delay
  try {
    const t0 = now - 600_000
    const q400: Quest = store.save("quest", {
      id: "q-400", n: 40, project: p.id, title: "Long history quest", goal: "g", state: "working", round: 1, at: t0,
      why: "No server answers.",
      events: [{ at: t0, what: "posted" }, { at: t0 + 100, what: "waits", cause: "room", why: "No server answers." }],
    })
    // First wait -> waitSeq 1, message wait-q-400-1
    waitsMod.waitsTick(t0 + 200) // before delay -> no message
    eq(store.all("message").filter(m => m.quest === q400.id && m.id.startsWith("wait-")).length, 0, "no message before delay")
    waitsMod.waitsTick(t0 + 100 + delay)
    const afterFirst = store.get("quest", q400.id)!
    eq(afterFirst.waitSeq, 1, "first waitSeq is 1")
    eq(afterFirst.wait?.told, `wait-${q400.id}-1`, "first wait id uses waitSeq 1")
    need(store.get("message", `wait-${q400.id}-1`), "first wait message saved")

    // End wait #1 and append 450 events (trimmed to 400 so wait #1's event is completely gone, and ZERO "resumed" events).
    const flood: Happened[] = Array.from({ length: 450 }, (_, i) => ({ at: t0 + 5_000 + i, what: "step", step: "join" }))
    const t2 = t0 + 20_000
    const nextW = waitsMod.nextQuestWait(
      { wait: undefined, waitSeq: afterFirst.waitSeq },
      waitsMod.classifyWait(afterFirst, { wait: "No server answers.", cause: "room" }),
      t2,
    )
    store.save("quest", {
      ...afterFirst,
      why: "No server answers.",
      wait: nextW.wait,
      waitSeq: nextW.waitSeq,
      events: [...flood, { at: t2, what: "waits", cause: "room", why: "No server answers." }].slice(-400),
    })
    eq(store.get("quest", q400.id)!.events!.length, 400, "events array trimmed to 400")
    eq(store.get("quest", q400.id)!.events!.filter(e => e.what === "resumed").length, 0, "zero resumed events")

    waitsMod.waitsTick(t2 + delay)
    const afterSecond = store.get("quest", q400.id)!
    eq(afterSecond.waitSeq, 2, "second waitSeq is 2 after > 400 events")
    eq(afterSecond.wait?.told, `wait-${q400.id}-2`, "second wait id uses waitSeq 2")
    need(store.get("message", `wait-${q400.id}-2`), "second wait message saved with distinct id")
    eq(store.all("message").filter(m => m.quest === q400.id && m.id.startsWith("wait-")).length, 2, "both wait messages exist")

    store.remove("quest", q400.id)
  } finally {
    waitsMod.waitTiming.delayMs = origDelay
  }
}

// --- 4. Archived / gone room routing for waits and open questions (each once) ---
{
  const origDelay = waitsMod.waitTiming.delayMs
  waitsMod.waitTiming.delayMs = 500
  try {
    const rLive: Room = store.save("room", { id: "r-live", name: "Live", owner: owner.id, members: [owner.id], gods: [p.id], at: now })
    const rArch: Room = store.save("room", { id: "r-arch", name: "Archived", owner: owner.id, members: [owner.id], gods: [p.id], at: now, archived: now })
    eq(waitsMod.liveRoom(rLive.id), rLive.id, "liveRoom returns id for live room")
    eq(waitsMod.liveRoom(rArch.id), undefined, "liveRoom returns undefined for archived room")
    eq(waitsMod.liveRoom("r-gone"), undefined, "liveRoom returns undefined for gone room")

    // Open question originally posted in live room, then room is archived -> moves to workspace chat once.
    const qRoomQ: Quest = store.save("quest", {
      id: "q-room-q", n: 50, project: p.id, room: rLive.id, title: "Room question", goal: "g", state: "working", round: 1, at: now,
    })
    const rec = askMod.recordQuestion(qRoomQ, {
      who: "task", task: 1, run: { server: "alpha", thread: "thr-rq", link: "t3://rq", model: "a/m", started: now },
      parts: [{ text: "Which color?", choices: ["Blue", "Red"] }],
      about: "other", kind: "asked",
    })
    eq(store.get("message", `ask-${rec.question.id}`)?.room, rLive.id, "live room question posted to room")

    // Archive the room -> ensureQuestionMessage moves it once to workspace conversation, and openQuestions/decide find it!
    store.save("room", { ...rLive, archived: now + 10 })
    askMod.ensureOpenMessages(rec.quest, now + 20)
    const moved = store.get("message", `ask-${rec.question.id}`)!
    eq(moved.room, undefined, "archived room question moved to workspace conversation")
    eq(moved.project, p.id, "archived room question keeps project")
    eq(store.all("message").filter(m => m.question === rec.question.id).length, 1, "archived room question posted only once")
    need(askMod.openQuestions(p.id).some(x => x.question.id === rec.question.id), "openQuestions(project) includes archived-room question")
    need(askMod.openQuestions(p.id, null).some(x => x.question.id === rec.question.id), "openQuestions(project, null) includes archived-room question")
    eq(askMod.openQuestions(p.id, rLive.id).length, 0, "openQuestions(project, archivedRoom) excludes it")
    need(!!decideMod.findQuestion(p, undefined, `q${qRoomQ.n}-1`), "decide.findQuestion finds archived-room question in workspace chat")

    // Wait on a quest from a gone room -> goes straight to workspace conversation once.
    const qGoneWait: Quest = store.save("quest", {
      id: "q-gone-w", n: 51, project: p.id, room: "r-gone", title: "Gone room wait", goal: "g", state: "working", round: 1, at: now - 2_000,
      why: "Git waits: network unreachable",
      events: [{ at: now - 2_000, what: "posted" }, { at: now - 1_500, what: "waits", cause: "git", why: "Git waits: network unreachable" }],
    })
    waitsMod.waitsTick(now)
    const gwMsgs = store.all("message").filter(m => m.quest === qGoneWait.id && m.id.startsWith("wait-"))
    eq(gwMsgs.length, 1, "gone room wait posts 1 message")
    eq(gwMsgs[0]!.room, undefined, "gone room wait goes to workspace conversation")
    eq(gwMsgs[0]!.asks, undefined, "git wait is informational (no asks:true)")

    store.remove("quest", qRoomQ.id)
    store.remove("quest", qGoneWait.id)
  } finally {
    waitsMod.waitTiming.delayMs = origDelay
  }
}

// --- 5. Grouping 3 quests + 4th joining during same outage + open question excluded + help.state "looking" harmless ---
{
  const origDelay = waitsMod.waitTiming.delayMs
  waitsMod.waitTiming.delayMs = 500
  try {
    const t0 = now + 50_000
    const mkW = (n: number) => store.save("quest", {
      id: `q-grp-${n}`, n, project: p.id, title: `Grouped ${n}`, goal: "g", state: "working", round: 1, at: t0,
      why: "No server answers.",
      events: [{ at: t0, what: "posted" }, { at: t0, what: "waits", cause: "room", why: "No server answers." }],
    })
    const q1 = mkW(61), q2 = mkW(62), q3 = mkW(63)
    // Open question quest with same server wait must NOT be included as a silent wait.
    const qAsk = store.save("quest", {
      id: "q-grp-ask", n: 64, project: p.id, title: "Has open question", goal: "g", state: "planning", round: 1, at: t0,
      leader: { server: "alpha", thread: "thr-ask-64", link: "t3://64", model: "a/m", started: t0 },
      why: "No server answers.",
      events: [{ at: t0, what: "posted" }, { at: t0, what: "waits", cause: "room", why: "No server answers." }],
      questions: [{
        id: "q-grp-ask-q1", n: 1, who: "leader", thread: "thr-ask-64", server: "alpha", at: t0,
        parts: [{ text: "Continue?", choices: ["Yes"] }], about: "other", kind: "asked", state: "open",
      }],
    })
    const beforeIds = new Set(store.all("message").map(m => m.id))
    waitsMod.waitsTick(t0 + 600)
    const added = store.all("message").filter(m => !beforeIds.has(m.id) && m.id.startsWith("wait-"))
    eq(added.length, 1, `expected 1 grouped message for 3 quests, got ${added.length}`)
    need(added[0]!.text.includes("Quests 61, 62 and 63") && !added[0]!.text.includes("64"),
      `grouped message must name 61, 62, 63 and exclude open-question quest 64: ${added[0]!.text}`)
    eq(added[0]!.asks, undefined, "server outage grouped message has no asks:true")

    // 4th quest joins the exact same ongoing outage -> adopts told id, NO second message!
    const q4 = mkW(65)
    waitsMod.waitsTick(t0 + 1_200)
    const added2 = store.all("message").filter(m => !beforeIds.has(m.id) && m.id.startsWith("wait-"))
    eq(added2.length, 1, "4th quest joining same ongoing outage must not post a second message")
    eq(store.get("quest", q4.id)?.wait?.told, added[0]!.id, "4th quest adopts ongoing group message id")

    // Persisted fail counters survive reading fresh from store.
    const qfs = waitsMod.questFailStore(q1.id, "stepFails")
    qfs.write({ n: 3, until: t0 + 2_000 })
    eq(store.get("quest", q1.id)?.stepFails?.n, 3, "questFailStore persists stepFails on Quest")
    qfs.write(undefined)
    eq(store.get("quest", q1.id)?.stepFails, undefined, "questFailStore clears stepFails")

    // help.state "looking" on a stuck blocker stays harmless (not marked behindStuck or behindOwner).
    const qLooking = store.save("quest", {
      id: "q-looking", n: 70, project: p.id, title: "Looking", goal: "g", state: "stuck", round: 1, at: t0,
      help: { state: "looking", n: 1, reasons: [], total: 0 },
    })
    const qAfterLooking = store.save("quest", {
      id: "q-after-looking", n: 71, project: p.id, title: "After looking", goal: "g", state: "working", round: 1, at: t0,
      behind: [70],
    })
    waitsMod.waitsTick(t0 + 100)
    const afterL = store.get("quest", qAfterLooking.id)!
    eq(afterL.behindStuck, undefined, "stuck blocker with help.state looking must not mark behindStuck")
    eq(afterL.behindOwner, undefined, "stuck blocker with help.state looking must not mark behindOwner")

    for (const id of [q1.id, q2.id, q3.id, q4.id, qAsk.id, qLooking.id, qAfterLooking.id]) store.remove("quest", id)
  } finally {
    waitsMod.waitTiming.delayMs = origDelay
  }
}

console.log("All waits unit tests passed (sentences, needsYou/openNeeds, pickServer/gitWait, >400 events waitSeq, archived rooms, grouping, open-question exclusion, persisted fail stores, help.state looking).")
