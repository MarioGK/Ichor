/**
 * Comprehensive tests for src/web/game/glance.ts:
 * - every QuestState, wait, pause, model choice, short check, stuck cause, archived and guest mode
 * - all deploy/made-up.ts quests, leaders, and every server state
 * - optional real quests when a folder is passed on the command line (`bun deploy/tests/glance.ts DIR`), grouped by project
 * - sentence quality: non-empty, <= 90 chars a line, no forbidden words, no file names, left <= 5, no "+ N more"
 * - plan.gets and finding.plain priority, code-word finding collapse with proof, programmer-word gets fallback
 * - ETA: mid on working/short/pushing, at-most-only (mid omitted) on repair/judging, elapsed survival
 * - waiting why: since when + what ends it (including blocker ETA)
 * - numbers fit the stored data and performance (cold < 5 ms, warm < 1 ms, partial < 5 ms for 60 quests + 600 tasks) with exact referential identity
 */
import { existsSync } from "node:fs"
import { past } from "../../src/history.ts"
import { levelOf } from "../../src/level.ts"
import { needsYou } from "../../src/status.ts"
import type { Finding, Happened, Leader, Project, Quest, QuestState, Server, Task } from "../../src/types.ts"
import {
  estimateEta,
  etaModel,
  formatQuestGlance,
  godGlance,
  leaderGlance,
  questGlance,
  serverGlance,
} from "../../src/web/game/glance.ts"
import type { GodGlance, LeaderGlance, QuestGlance, ServerGlance } from "../../src/web/game/types.ts"
import { loadRawQuests } from "../eta.ts"
import { byKey, leaders, NOW, project, quests, tasks } from "../made-up.ts"
import { within } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const FORBIDDEN = /\b(branch|branches|commit|commits|committed|merge|merges|merged|merging|push|pushes|pushed|pushing|main|origin|conflict|conflicts|conflicting|worktree|worktrees|thread|threads|rebase|rebased|rebasing|helper\s+checks?|git|judge|judging|judged|add\s+to\s+the\s+project|undefined|nan)\b/i
const FILE_NAME = /\b(?:(?:src|deploy|docs|god|design|vendor|scripts)\/[\w./-]+|(?:origin\/)?ichor\/[\w.-]+|[\w.-]+\.(?:tsx|ts|jsx|js|css|html|md|json|yaml|yml|sh|py|rs|go|sql|toml|txt))\b|(?:^|(?<=\s))\/(?:api|voice)\/[\w/-]+/i

function checkPlain(text: string, label: string, max = 90) {
  need(typeof text === "string" && text.trim().length > 0, `${label}: empty sentence`)
  need(text.length <= max, `${label}: too long (${text.length} > ${max}): "${text}"`)
  const bad = FORBIDDEN.exec(text)
  need(!bad, `${label}: forbidden word "${bad?.[0]}" in "${text}"`)
  const file = FILE_NAME.exec(text)
  need(!file, `${label}: file/path "${file?.[0]}" in "${text}"`)
}

function checkQuestGlance(g: QuestGlance, label: string) {
  checkPlain(g.gets, `${label}.gets`)
  checkPlain(g.state, `${label}.state`, 40)
  need(g.progress >= 0 && g.progress <= 1, `${label}.progress out of range: ${g.progress}`)
  need(g.left.length <= 5, `${label}.left has ${g.left.length} > 5 lines`)
  for (const d of g.now) {
    checkPlain(d.who, `${label}.now[${d.key}].who`, 60)
    checkPlain(d.does, `${label}.now[${d.key}].does`)
    need(Number.isFinite(d.since) && d.since > 0, `${label}.now[${d.key}].since invalid`)
  }
  for (const l of g.left) {
    checkPlain(l.text, `${label}.left[${l.key}]`)
    need(!/^\+\s*\d+/.test(l.text), `${label}.left[${l.key}] must not use "+ N" shorthand: "${l.text}"`)
  }
  for (const d of g.done) {
    checkPlain(d.text, `${label}.done[${d.key}]`)
  }
  if (g.you) {
    checkPlain(g.you.text, `${label}.you.text`)
    need(g.you.moves.length > 0, `${label}.you.moves empty`)
    for (const m of g.you.moves) {
      checkPlain(m.say, `${label}.you.move[${m.id}].say`, 40)
      checkPlain(m.tip, `${label}.you.move[${m.id}].tip`)
    }
  }
  if (g.why !== undefined) checkPlain(g.why, `${label}.why`)
  if (g.eta) {
    need(Number.isInteger(g.eta.low) && g.eta.low >= 0, `${label}.eta.low invalid: ${g.eta.low}`)
    need(Number.isInteger(g.eta.high) && g.eta.high >= Math.max(1, g.eta.low), `${label}.eta.high invalid: ${g.eta.high}`)
    if (g.eta.mid !== undefined) {
      need(
        Number.isInteger(g.eta.mid) && g.eta.mid >= g.eta.low && g.eta.mid <= g.eta.high,
        `${label}.eta.mid out of [low,high]: ${JSON.stringify(g.eta)}`,
      )
    }
    need(Number.isFinite(g.eta.at) && g.eta.at > 0, `${label}.eta.at invalid`)
    if (g.eta.why) checkPlain(g.eta.why, `${label}.eta.why`)
  }
  for (const s of g.stats) {
    need(s.name.trim().length > 0 && s.value.trim().length > 0, `${label}.stat[${s.key}] empty`)
    need(s.tip.trim().length > 0 && s.tip.length <= 120, `${label}.stat[${s.key}].tip length invalid: "${s.tip}"`)
    const file = FILE_NAME.exec(s.tip)
    need(!file, `${label}.stat[${s.key}].tip leaked file "${file?.[0]}" in "${s.tip}"`)
  }
}

function checkGodGlance(g: GodGlance, label: string) {
  checkPlain(g.line, `${label}.line`)
  for (const s of g.stats) {
    need(s.name.trim().length > 0 && s.value.trim().length > 0, `${label}.stat[${s.key}] empty`)
    need(s.tip.trim().length > 0 && s.tip.length <= 120, `${label}.stat[${s.key}].tip invalid: "${s.tip}"`)
  }
}

function checkLeaderGlance(g: LeaderGlance, label: string) {
  checkPlain(g.state, `${label}.state`, 40)
  checkPlain(g.now, `${label}.now`)
  for (const d of g.did) checkPlain(d.text, `${label}.did[${d.key}]`)
  for (const s of g.stats) {
    need(s.name.trim().length > 0 && s.value.trim().length > 0, `${label}.stat[${s.key}] empty`)
    need(s.tip.trim().length > 0 && s.tip.length <= 120, `${label}.stat[${s.key}].tip invalid`)
  }
}

function checkServerGlance(g: ServerGlance, label: string) {
  checkPlain(g.state, `${label}.state`, 40)
  checkPlain(g.now, `${label}.now`)
  for (const r of g.running) {
    checkPlain(r.who, `${label}.running[${r.key}].who`, 60)
    checkPlain(r.does, `${label}.running[${r.key}].does`)
  }
  for (const d of g.did) checkPlain(d.text, `${label}.did[${d.key}]`)
  for (const s of g.stats) {
    need(s.name.trim().length > 0 && s.value.trim().length > 0, `${label}.stat[${s.key}] empty`)
    need(s.tip.trim().length > 0 && s.tip.length <= 120, `${label}.stat[${s.key}].tip invalid`)
  }
}

const ALL_STATES: readonly QuestState[] = [
  "posted", "planning", "asking", "working", "judging", "pushing",
  "push?", "going", "delivered", "stopped", "stuck", "paused",
]

const sampleServers: Server[] = [
  { id: "north", ssh: null, on: true, load: { at: NOW - 5_000, online: true, cores: 8, load1: 2.4, freeGb: 20, totalGb: 32, diskGb: 120 } },
  { id: "south", ssh: "me@south", on: true, load: { at: NOW - 5_000, online: true, cores: 8, load1: 1.8, freeGb: 24, totalGb: 32, diskGb: 90 } },
  { id: "west", ssh: "me@west", on: true, load: { at: NOW - 5_000, online: true, cores: 4, load1: 0.2, freeGb: 12, totalGb: 16, diskGb: 50 } },
  { id: "paused-box", ssh: "me@p", on: false, load: { at: NOW - 5_000, online: true, cores: 4, load1: 0, freeGb: 12, totalGb: 16, diskGb: 50 } },
  { id: "away-box", ssh: "me@a", on: true, load: { at: NOW - 5_000, online: false, cores: 0, load1: 0, freeGb: 0, totalGb: 0, error: "timeout" } },
  { id: "new-box", ssh: "me@n", on: true },
  { id: "stale-box", ssh: "me@st", on: true, load: { at: NOW - 180_000, online: true, cores: 4, load1: 0.5, freeGb: 10, totalGb: 16, diskGb: 40 } },
  { id: "disk-full", ssh: "me@df", on: true, load: { at: NOW - 5_000, online: true, cores: 4, load1: 0.5, freeGb: 10, totalGb: 16, diskGb: 3 } },
  { id: "mem-full", ssh: "me@mf", on: true, load: { at: NOW - 5_000, online: true, cores: 4, load1: 0.5, freeGb: 1.5, totalGb: 16, diskGb: 40 } },
  { id: "rent-make", ssh: null, on: true, rented: { instance: "i-1", state: "making", made: NOW - 60_000 } },
  { id: "rent-sleep", ssh: null, on: true, rented: { instance: "i-2", state: "asleep", made: NOW - 3_600_000, idle_since: NOW - 600_000 } },
  { id: "rent-leave", ssh: null, on: true, rented: { instance: "i-3", state: "leaving", made: NOW - 7_200_000 } },
]

// 1. All 12 QuestStates & made-up.ts: owner, guest, archived, numbers fit data.
{
  const seenStates = new Set(quests.map(q => q.state))
  for (const st of ALL_STATES) need(seenStates.has(st), `made-up.ts missing state ${st}`)

  const god = godGlance(project, { quests, tasks, leaders, servers: sampleServers, now: NOW })
  checkGodGlance(god, "made-up.god")
  eq(god.you.length + god.running.length + god.waiting.length + god.lately.length, quests.length, "GodGlance bucket conservation")

  const allFromGod = new Map<string, QuestGlance>(
    [...god.you, ...god.running, ...god.waiting, ...god.lately].map(g => [g.id, g]),
  )

  for (const q of quests) {
    const qTasks = tasks.filter(t => t.quest === q.id)
    const g = allFromGod.get(q.id)!
    need(g, `Missing ${q.id} in GodGlance`)
    checkQuestGlance(g, `made-up.${q.id}`)

    eq(!!g.you, needsYou(q), `${q.id} you matches needsYou`)

    const stat = (k: string) => g.stats.find(s => s.key === k)?.value
    const doneCount = qTasks.filter(t => t.state === "done").length
    eq(stat("round"), `${Math.min(6, Math.max(1, q.round || 1))}/6`, `${q.id} round stat`)
    eq(stat("parts"), `${doneCount}/${qTasks.length}`, `${q.id} parts stat`)
    const expectedAgents = g.now.filter(d => d.kind !== "ichor").length
    eq(stat("agents"), String(expectedAgents), `${q.id} agents stat`)
    const p = past(q, qTasks, NOW)
    eq(stat("lost"), String(p.again.length), `${q.id} retries stat matches past().again.length`)
    if (q.commit) eq(stat("commit"), q.commit.slice(0, 7), `${q.id} commit stat`)
    else eq(stat("commit"), undefined, `${q.id} no commit stat when absent`)

    const gLater = questGlance(q, { tasks: qTasks, quests, project, leaders, servers: sampleServers, now: NOW + 30 * 60_000 })
    eq(gLater.progress, g.progress, `${q.id} progress must not change with time alone`)

    const gg = questGlance(q, { tasks: qTasks, quests, project, leaders, servers: sampleServers, now: NOW, guest: true })
    checkQuestGlance(gg, `made-up.${q.id}[guest]`)
    eq(gg.you, undefined, `${q.id} guest has no you`)
    eq(gg.why, undefined, `${q.id} guest has no why`)
    eq(gg.eta, undefined, `${q.id} guest has no eta`)
    eq(gg.stats.find(s => s.key === "commit"), undefined, `${q.id} guest has no commit`)
    eq(gg.stats.find(s => s.key === "servers"), undefined, `${q.id} guest has no servers`)
    for (const d of gg.now) {
      eq(d.model, undefined, `${q.id} guest Doing has no model`)
      eq(d.server, undefined, `${q.id} guest Doing has no server`)
    }

    const archProj: Project = { ...project, archived: NOW - 10_000 }
    const ga = questGlance(q, { tasks: qTasks, quests, project: archProj, leaders, servers: sampleServers, now: NOW })
    checkQuestGlance(ga, `made-up.${q.id}[archived]`)
    eq(ga.you, undefined, `${q.id} archived has no you`)
    eq(ga.now.length, 0, `${q.id} archived has no now`)
    eq(ga.eta, undefined, `${q.id} archived has no eta`)
  }

  // Spot checks on ETA (mid vs at-most-only), Angel naming, live label, no doubled Builder, and waiting `why`.
  const gWork = allFromGod.get(byKey.working_tasks!.id)!
  eq(gWork.state, "Being built", "working_tasks state")
  eq(gWork.now.length, 2, "working_tasks 2 running builders")
  need(!gWork.now[0]!.does.toLowerCase().startsWith("a builder"), `builder does must not double name: ${gWork.now[0]!.does}`)
  need(gWork.left.some(l => l.text === "The Angel verifies the change"), `left uses Angel: ${JSON.stringify(gWork.left)}`)
  // made-up project has push: "ask", so it says "You put it live"; push: "alone" says "Goes live".
  need(gWork.left.some(l => l.text === "You put it live"), `ask project says You put it live: ${JSON.stringify(gWork.left)}`)
  need(gWork.eta !== undefined && gWork.eta.mid !== undefined, "working_tasks has mid ETA")
  eq(gWork.done.length, 3, "working_tasks 3 done parts")
  eq(gWork.done[0]!.key, "done-3", "working_tasks done latest first [0]")
  eq(gWork.done[1]!.key, "done-2", "working_tasks done latest first [1]")
  eq(gWork.done[2]!.key, "done-1", "working_tasks done latest first [2]")

  const aloneProj: Project = { ...project, push: "alone" }
  const gWorkAlone = questGlance(byKey.working_tasks!, { tasks: tasks.filter(t => t.quest === byKey.working_tasks!.id), project: aloneProj, now: NOW })
  need(gWorkAlone.left.some(l => l.text === "Goes live"), `alone project says Goes live: ${JSON.stringify(gWorkAlone.left)}`)

  // Repair & Angel omit `mid` and explicitly give "at most" only.
  const gRepair = allFromGod.get(byKey.working_repair_judge!.id)!
  need(gRepair.eta !== undefined && gRepair.eta.mid === undefined, "repair omits mid (at-most only)")
  need(gRepair.eta!.why?.toLowerCase().includes("at most"), `repair eta.why says at most: ${gRepair.eta!.why}`)

  const gJudge = allFromGod.get(byKey.judging!.id)!
  need(gJudge.state.startsWith("Angel"), `judging state says Angel: ${gJudge.state}`)
  need(gJudge.now.some(d => d.who === "Angel" && d.does.startsWith("The Angel verifies the change")), `judging now says Angel: ${JSON.stringify(gJudge.now)}`)
  need(gJudge.eta !== undefined && gJudge.eta.mid === undefined, "judging omits mid (at-most only)")
  need(gJudge.eta!.why?.toLowerCase().includes("at most"), `judging eta.why says at most: ${gJudge.eta!.why}`)

  const gShort = allFromGod.get(byKey.judging_short!.id)!
  need(gShort.eta !== undefined && gShort.eta.mid !== undefined, "short check has mid ETA")

  const gPush = allFromGod.get(byKey.pushing!.id)!
  need(gPush.eta !== undefined && gPush.eta.mid !== undefined, "pushing has mid ETA")

  // Waiting `why` includes wait age and what ends it (including blocker ETA for Q14!).
  const gBehind = allFromGod.get(byKey.working_behind!.id)!
  need(gBehind.why !== undefined && gBehind.why.includes("quest 14") && gBehind.why.includes("live in about"), `behind why missing blocker ETA: ${gBehind.why}`)
  need(gBehind.why!.includes("13m"), `behind why missing wait age: ${gBehind.why}`)

  const gWaitRoom = allFromGod.get(byKey.working_wait_room!.id)!
  eq(gWaitRoom.eta, undefined, "waiting quest has no ETA")
  need(gWaitRoom.why?.includes("14m") && gWaitRoom.why?.includes("frees up"), `wait room why: ${gWaitRoom.why}`)

  const gWantsNone = allFromGod.get(byKey.working_wants_none_free!.id)!
  need(gWantsNone.why?.includes("resets in 30 min"), `wants none-free why shows reset time: ${gWantsNone.why}`)

  const gPaused = allFromGod.get(byKey.paused_working!.id)!
  need(gPaused.why?.includes("30m") && gPaused.why?.includes("Resume"), `paused why shows age + action: ${gPaused.why}`)

  // Elapsed-time survival: a task running 40 min must NOT estimate 2-3 min remaining.
  const muModel = etaModel(quests, tasks, project.id)
  const longTask: Task = {
    id: "long-t1", quest: "q-long-run", n: 1, title: "Long build", brief: "Build it.",
    role: "builder", after: [], state: "running", tries: 1,
    run: { server: "north", thread: "th-lr", link: "", model: "atelier/spark:medium", started: NOW - 40 * 60_000 },
  }
  const longQ: Quest = { id: "q-long-run", n: 99, project: project.id, title: "Long run", goal: "Build.", state: "working", round: 1, at: NOW - 45 * 60_000 }
  const longEta = estimateEta(longQ, [longTask], muModel, NOW, 2)
  need(longEta && longEta.mid !== undefined && longEta.mid >= 15, `40m running task should still estimate >= 15m left, got ${JSON.stringify(longEta)}`)
}

// 2. Repair 2 rules: plan.gets, finding.plain, code-word finding collapse with proof, programmer-word gets fallback.
{
  const qPlanGets: Quest = {
    id: "q-pg", n: 101, project: project.id, title: "Technical title about cache and API",
    goal: "Improve speed.", state: "working", round: 1, at: NOW - 10 * 60_000,
    plan: {
      summary: "Refactors the API socket cache layer for lower latency.",
      gets: "Pages open twice as fast on slow connections.",
      tests: [], risks: [], assumed: [],
    } as Quest["plan"],
  }
  const gPg = questGlance(qPlanGets, { tasks: [], project, now: NOW })
  eq(gPg.gets, "Pages open twice as fast on slow connections.", "plan.gets wins over plan.summary and title")

  const qProgWords: Quest = {
    id: "q-pw", n: 102, project: project.id, title: "Dark theme for notes",
    goal: "Dark theme.", state: "working", round: 1, at: NOW - 10 * 60_000,
    plan: {
      summary: "Ichor's engine gets a CSS token cache and socket handler for dark mode.",
      tests: [], risks: [], assumed: [],
    },
  }
  const gPw = questGlance(qProgWords, { tasks: [], project, now: NOW })
  eq(gPw.gets, "Dark theme for notes.", "programmer words in plan.summary fall back to quest title")

  const qMultiClause: Quest = {
    id: "q-mc", n: 103, project: project.id, title: "Saved reading filters",
    goal: "Filters.", state: "working", round: 1, at: NOW - 10 * 60_000,
    built: "Visitors can save custom filters, and they stay synced across visits, while older filters remain usable.",
  }
  const gMc = questGlance(qMultiClause, { tasks: [], project, now: NOW })
  eq(gMc.gets, "Saved reading filters.", "multi-clause built falls back to quest title")

  const fCode1: Finding = { n: 1, text: "src/god.ts applyStep() fails when namesNote is empty (line 1452).", weight: "must", rounds: [1], open: true }
  const fCode2: Finding = { n: 2, text: "API socket cache drops token on reconnect.", weight: "must", rounds: [1], open: true }
  const fPlain = { n: 3, text: "src/web/style.css: input font-size is 14px", plain: "Text boxes zoom in on iPhone", weight: "must" as const, rounds: [1], open: true }
  const qFind: Quest = {
    id: "q-find", n: 104, project: project.id, title: "Clean notes editor",
    goal: "Fix notes.", state: "working", round: 2, at: NOW - 20 * 60_000,
    findings: [fCode1, fCode2, fPlain],
  }
  const tFind: Task = {
    id: "q-find-1", quest: "q-find", n: 1, title: "Repair what the judge found", brief: "Fix findings.",
    role: "repair", after: [], state: "running", tries: 1,
    run: { server: "north", thread: "th-f", link: "", model: "atelier/spark:medium", started: NOW - 5 * 60_000 },
  }
  const gFind = questGlance(qFind, { tasks: [tFind], project, now: NOW })
  checkQuestGlance(gFind, "finding-rules")
  const plainLine = gFind.left.find(l => l.text === "Text boxes zoom in on iPhone")
  need(plainLine && plainLine.proof === fPlain.text, `finding.plain used with raw proof: ${JSON.stringify(gFind.left)}`)
  const codeLine = gFind.left.find(l => l.text === "Repair what the Angel found (2 things)")
  need(codeLine && codeLine.proof?.includes("applyStep()") && codeLine.proof?.includes("socket cache"), `code findings collapsed with proof: ${JSON.stringify(gFind.left)}`)

  // Campaign waiting quest says "Next in <name>".
  const qCamp = {
    id: "q-camp", n: 105, project: project.id, title: "Voice shortcuts",
    goal: "Add shortcuts.", state: "posted" as const, round: 1, at: NOW - 5 * 60_000,
    campaign: { id: "c-voice", name: "Voice", order: 2 },
  } as Quest
  const gCamp = questGlance(qCamp, { tasks: [], project, now: NOW })
  checkQuestGlance(gCamp, "campaign-waiting")
  eq(gCamp.why, "Next in Voice.", "waiting campaign quest says Next in <name>")
}

// 3. LeaderGlance & ServerGlance across all leaders and server states.
{
  for (const l of leaders) {
    const lg = leaderGlance(l, { quests, tasks, now: NOW })
    checkLeaderGlance(lg, `leader.${l.name}`)
    eq(lg.stats.find(s => s.key === "level")?.value, String(levelOf(l.xp).level), `${l.name} level matches levelOf`)
    eq(lg.stats.find(s => s.key === "xp")?.value, String(l.xp), `${l.name} xp matches`)
    eq(lg.stats.find(s => s.key === "delivered")?.value, String(l.delivered), `${l.name} delivered matches`)
  }
  const expectedServerStates: Record<string, string> = {
    north: "Busy", south: "Busy", west: "Busy",
    "paused-box": "Paused", "away-box": "Away", "new-box": "Measuring",
    "stale-box": "Stale", "disk-full": "Full", "mem-full": "Full",
    "rent-make": "Starting", "rent-sleep": "Asleep", "rent-leave": "Leaving",
  }
  for (const s of sampleServers) {
    const sg = serverGlance(s, { quests, tasks, projects: [project], leaders, now: NOW })
    checkServerGlance(sg, `server.${s.id}`)
    eq(sg.state, expectedServerStates[s.id], `server ${s.id} state`)
  }
  const freeBox: Server = { id: "free-box", ssh: null, on: true, load: { at: NOW - 1_000, online: true, cores: 8, load1: 0.1, freeGb: 24, totalGb: 32, diskGb: 100 } }
  const freeSg = serverGlance(freeBox, { quests: [], tasks: [], now: NOW })
  checkServerGlance(freeSg, "server.free-box")
  eq(freeSg.state, "Free", "free server state")
}

// 4. ETA returns undefined when fewer than 4 full-event delivered quests exist.
{
  const smallHistory = quests.filter(q => q.state === "delivered").slice(0, 3)
  const smallModel = etaModel(smallHistory, tasks, project.id)
  const qW = byKey.working_tasks!
  eq(estimateEta(qW, tasks.filter(t => t.quest === qW.id), smallModel, NOW), undefined, "ETA abstains with <4 delivered quests")
}

// 4b. Joining texts: putting in a part never reads as joining; step "join" without n does; one round has one unbroken stretch of joining.
{
  const M = 60_000
  const base = byKey.working_joining!

  // Putting in a finished part uses "Putting in finished part: ..." and fits <= 90 chars even for a long title.
  const tPutIn: Task = {
    id: "q-put-in-1",
    quest: "q-put-in",
    n: 1,
    title: "Update the weekly reading summary layout and compact card margins so narrow phone screens stay calm and clear",
    brief: "Update layout.",
    role: "builder",
    after: [],
    state: "running",
    checked: "c0ffee1",
    tries: 1,
    run: { server: "north", thread: "th-pi-1", link: "", model: "atelier/spark:medium", started: NOW - 8 * M, ended: NOW - M },
  }
  const qPutIn: Quest = {
    ...base,
    id: "q-put-in",
    n: 211,
    state: "working",
    hero: "lead-sable",
    judge: undefined,
    events: [
      { at: NOW - 10 * M, what: "posted" },
      { at: NOW - 9 * M, what: "planned" },
      { at: NOW - M, what: "step", step: "join", n: 1 },
    ],
  }
  const gPutIn = questGlance(qPutIn, { tasks: [tPutIn], project, leaders, now: NOW })
  checkQuestGlance(gPutIn, "putting-in-part")
  eq(gPutIn.state, "Being built", "putting in part keeps Being built badge")
  eq(gPutIn.now.length, 1, "putting in part shows one Ichor line")
  need(gPutIn.now[0]!.does.startsWith("Putting in finished part: "), `expected Putting in finished part, got: ${gPutIn.now[0]!.does}`)
  need(!/\bjoin/i.test(`${gPutIn.state} ${gPutIn.now[0]!.does}`), `putting in part must not say join: ${gPutIn.now[0]!.does}`)

  // Working quest without a running task: step "join" with n: 1 says nothing about join; without n says join.
  const tDone1: Task = {
    id: "q-step-join-1",
    quest: "q-step-join",
    n: 1,
    title: "Tighten card spacing",
    brief: "Tighten spacing.",
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    result: "Card spacing is tighter.",
    run: { server: "north", thread: "th-sj-1", link: "", model: "atelier/spark:medium", started: NOW - 8 * M, ended: NOW - 2 * M },
  }
  const tWait2: Task = {
    id: "q-step-join-2",
    quest: "q-step-join",
    n: 2,
    title: "Check phone widths",
    brief: "Check widths.",
    role: "builder",
    after: [1],
    state: "waiting",
    tries: 0,
  }
  const tDone2: Task = { ...tWait2, state: "done", tries: 1, result: "Phone widths look right." }

  const qStepPart: Quest = {
    ...base,
    id: "q-step-join",
    n: 212,
    state: "working",
    hero: "lead-sable",
    judge: undefined,
    events: [
      { at: NOW - 10 * M, what: "posted" },
      { at: NOW - 9 * M, what: "planned" },
      { at: NOW - M, what: "step", step: "join", n: 1 },
    ],
  }
  const allGlanceTexts = (g: QuestGlance) => [
    g.gets,
    g.state,
    ...g.now.map(d => `${d.who} ${d.does}`),
    ...g.left.map(l => l.text),
    ...g.done.map(d => d.text),
    g.why ?? "",
  ].join(" ")

  const gStepPart = questGlance(qStepPart, { tasks: [tDone1, tWait2], project, leaders, now: NOW })
  checkQuestGlance(gStepPart, "working-step-join-n")
  eq(gStepPart.state, "Being built", "working step join with n keeps Being built badge")
  need(!/\bjoin/i.test(allGlanceTexts(gStepPart)), `working step join with n must not say join anywhere: ${allGlanceTexts(gStepPart)}`)

  const gStepPartAllDone = questGlance(qStepPart, { tasks: [tDone1, tDone2], project, leaders, now: NOW })
  checkQuestGlance(gStepPartAllDone, "working-step-join-n-all-done")
  eq(gStepPartAllDone.now[0]?.does, "Preparing the finished work for the Angel", "working step join with n and all done prepares Angel")
  need(!/\bjoin/i.test(allGlanceTexts(gStepPartAllDone)), `working step join with n all done must not say join: ${allGlanceTexts(gStepPartAllDone)}`)

  const qStepReal: Quest = {
    ...qStepPart,
    id: "q-step-join-real",
    events: [
      { at: NOW - 10 * M, what: "posted" },
      { at: NOW - 9 * M, what: "planned" },
      { at: NOW - M, what: "step", step: "join" },
    ],
  }
  const gStepReal = questGlance(qStepReal, {
    tasks: [{ ...tDone1, quest: qStepReal.id }, { ...tWait2, quest: qStepReal.id }],
    project,
    leaders,
    now: NOW,
  })
  checkQuestGlance(gStepReal, "working-step-join-real")
  eq(gStepReal.state, "Being built", "badge Joining comes only from a running join task")
  need(
    gStepReal.now.some(d => d.key === `join-${qStepReal.id}` && /\bjoin/i.test(d.does)),
    `working step join without n must say join: ${JSON.stringify(gStepReal.now)}`,
  )

  // Judging without q.judge: step "join" with n prepares the Angel; without n says join.
  const qJudgePart: Quest = { ...qStepPart, id: "q-judge-step-part", state: "judging", judge: undefined }
  const gJudgePart = questGlance(qJudgePart, {
    tasks: [{ ...tDone1, quest: qJudgePart.id }, { ...tDone2, quest: qJudgePart.id }],
    project,
    leaders,
    now: NOW,
  })
  checkQuestGlance(gJudgePart, "judging-step-join-n")
  eq(gJudgePart.now[0]?.does, "Preparing the Angel", "judging step join with n prepares Angel")
  need(!/\bjoin/i.test(allGlanceTexts(gJudgePart)), `judging step join with n must not say join: ${allGlanceTexts(gJudgePart)}`)

  const qJudgeReal: Quest = { ...qStepReal, id: "q-judge-step-real", state: "judging", judge: undefined }
  const gJudgeReal = questGlance(qJudgeReal, {
    tasks: [{ ...tDone1, quest: qJudgeReal.id }, { ...tDone2, quest: qJudgeReal.id }],
    project,
    leaders,
    now: NOW,
  })
  checkQuestGlance(gJudgeReal, "judging-step-join-real")
  eq(gJudgeReal.state, "Angel", "judging step join without n keeps Angel badge")
  need(gJudgeReal.now.some(d => /\bjoin/i.test(d.does)), `judging step join without n must say join: ${JSON.stringify(gJudgeReal.now)}`)

  // Whole round: parts put in, one join task, a second clash right after it, then the Angel -> exactly one unbroken stretch of joining.
  const t0 = NOW - 30 * M
  const at = (min: number) => t0 + min * M
  const qid = "q-glance-round-join"
  const mkT = (n: number, title: string, over: Partial<Task> = {}): Task => ({
    id: `${qid}-${n}`,
    quest: qid,
    n,
    title,
    brief: title,
    role: "builder",
    after: [],
    state: "waiting",
    tries: 1,
    ...over,
  })
  const t1Run = { server: "north", thread: "th-gr-1", link: "", model: "atelier/spark:medium", started: at(2) }
  const t2Run = { server: "south", thread: "th-gr-2", link: "", model: "atelier/spark:medium", started: at(7) }
  const t3Run = { server: "north", thread: "th-gr-3", link: "", model: "atelier/spark:medium", started: at(13) }
  const t3Chk = { server: "west", thread: "th-gr-3c", link: "", model: "atelier/reed:low", started: at(15) }
  const t4Run = { server: "south", thread: "th-gr-4", link: "", model: "atelier/spark:medium", started: at(20) }

  const roundEvents: Happened[] = [
    { at: at(0), what: "posted" },
    { at: at(1), what: "planned" },
  ]
  const roundStages: {
    label: string
    add: Happened[]
    state: QuestState
    judge?: Quest["judge"]
    tasks: Task[]
    expectJoin: boolean
    expectBadgeJoining: boolean
  }[] = [
    {
      label: "part 1 building",
      add: [{ at: at(2), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "running", run: t1Run }), mkT(2, "Build part 2")],
      expectJoin: false,
      expectBadgeJoining: false,
    },
    {
      label: "part 1 put in (running checked)",
      add: [{ at: at(4), what: "step", step: "join", n: 1 }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "running", checked: "c0ffee1", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2")],
      expectJoin: false,
      expectBadgeJoining: false,
    },
    {
      label: "part 1 put in (no running task)",
      add: [],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2")],
      expectJoin: false,
      expectBadgeJoining: false,
    },
    {
      label: "part 1 done",
      add: [{ at: at(5), what: "done", n: 1, server: "north" }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2")],
      expectJoin: false,
      expectBadgeJoining: false,
    },
    {
      label: "part 2 building",
      add: [{ at: at(7), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2", { state: "running", run: t2Run })],
      expectJoin: false,
      expectBadgeJoining: false,
    },
    {
      label: "part 2 put in (no running task)",
      add: [{ at: at(9), what: "step", step: "join", n: 2 }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } })],
      expectJoin: false,
      expectBadgeJoining: false,
    },
    {
      label: "part 2 done",
      add: [{ at: at(10), what: "done", n: 2, server: "south" }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } })],
      expectJoin: false,
      expectBadgeJoining: false,
    },
    {
      label: "judging join with other work",
      add: [{ at: at(11), what: "step", step: "join" }],
      state: "judging",
      tasks: [mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } })],
      expectJoin: true,
      expectBadgeJoining: false,
    },
    {
      label: "first clash waiting for join task",
      add: [{ at: at(12), what: "back", n: 1, cause: "merge", from: "quest", why: "The branch no longer merges with main." }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "waiting" }),
      ],
      expectJoin: true,
      expectBadgeJoining: false,
    },
    {
      label: "first join task running",
      add: [{ at: at(13), what: "begun", n: 3, server: "north", model: "atelier/spark:medium" }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "running", run: t3Run }),
      ],
      expectJoin: true,
      expectBadgeJoining: true,
    },
    {
      label: "first join task checked",
      add: [{ at: at(15), what: "check", n: 3, server: "west", model: "atelier/reed:low" }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "running", run: { ...t3Run, ended: at(15) }, check: t3Chk }),
      ],
      expectJoin: true,
      expectBadgeJoining: true,
    },
    {
      label: "first join task put in",
      add: [{ at: at(16), what: "step", step: "join", n: 3 }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "running", checked: "c0ffee1", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
      ],
      expectJoin: true,
      expectBadgeJoining: true,
    },
    {
      label: "between first join task and second clash (judging step join)",
      add: [{ at: at(17), what: "done", n: 3, server: "north" }, { at: at(18), what: "step", step: "join" }],
      state: "judging",
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
      ],
      expectJoin: true,
      expectBadgeJoining: false,
    },
    {
      label: "second clash right after first join",
      add: [{ at: at(19), what: "back", n: 1, cause: "merge", from: "quest", why: "The branch no longer merges with main." }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "waiting" }),
      ],
      expectJoin: true,
      expectBadgeJoining: false,
    },
    {
      label: "second join task running",
      add: [{ at: at(20), what: "begun", n: 4, server: "south", model: "atelier/spark:medium" }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "running", run: t4Run }),
      ],
      expectJoin: true,
      expectBadgeJoining: true,
    },
    {
      label: "after second join task before shared test",
      add: [{ at: at(22), what: "done", n: 4, server: "south" }, { at: at(23), what: "step", step: "join" }],
      state: "judging",
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t4Run, ended: at(22) } }),
      ],
      expectJoin: true,
      expectBadgeJoining: false,
    },
    {
      label: "shared test before Angel",
      add: [{ at: at(24), what: "step", step: "test" }],
      state: "judging",
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t4Run, ended: at(22) } }),
      ],
      expectJoin: false,
      expectBadgeJoining: false,
    },
    {
      label: "Angel runs",
      add: [{ at: at(26), what: "judge", n: 1, server: "south", model: "atelier/quill:high" }],
      state: "judging",
      judge: { server: "south", thread: "th-gr-j", link: "", model: "atelier/quill:high", started: at(26) },
      tasks: [
        mkT(1, "Build part 1", { state: "done", result: "Part 1 is ready.", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", result: "Part 2 is ready.", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t4Run, ended: at(22) } }),
      ],
      expectJoin: false,
      expectBadgeJoining: false,
    },
  ]

  const joinFlags: boolean[] = []
  for (const st of roundStages) {
    roundEvents.push(...st.add)
    const qRound: Quest = {
      id: qid,
      n: 213,
      project: project.id,
      title: "Tighten card spacing on narrow phones",
      goal: "Tighten card spacing.",
      state: st.state,
      hero: "lead-sable",
      round: 1,
      at: at(0),
      ...(st.judge && { judge: st.judge }),
      events: [...roundEvents],
    }
    const g = questGlance(qRound, { tasks: st.tasks, project, leaders, now: roundEvents.at(-1)!.at })
    checkQuestGlance(g, `round[${st.label}]`)
    eq(g.state === "Joining", st.expectBadgeJoining, `round[${st.label}] badge Joining (${g.state})`)
    const liveText = [g.state, ...g.now.map(d => d.does)].join(" ")
    const isJoining = /\bjoin/i.test(liveText)
    eq(isJoining, st.expectJoin, `round[${st.label}] joining flag (${liveText})`)
    joinFlags.push(isJoining)
  }
  let stretches = 0
  for (let i = 0; i < joinFlags.length; i++) if (joinFlags[i] && !joinFlags[i - 1]) stretches++
  eq(stretches, 1, `whole round must have exactly 1 unbroken stretch of joining, got ${stretches}`)
}

// 5. Optional real quests when a folder is passed as an argument (`bun deploy/tests/glance.ts DIR`).
let realChecked = 0
const realDir = process.argv[2]
if (realDir) {
  need(existsSync(realDir), `real quest folder not found: ${realDir}`)
  const { quests: realQuests, tasks: realTasks } = loadRawQuests(realDir)
  need(realQuests.length > 0, `expected at least 1 real quest in ${realDir}`)

  const byProject = new Map<string, Quest[]>()
  for (const q of realQuests) {
    const list = byProject.get(q.project) ?? []
    list.push(q)
    byProject.set(q.project, list)
  }

  let projIdx = 0
  for (const [projectId, projQuests] of byProject) {
    projIdx++
    const projQuestIds = new Set(projQuests.map(q => q.id))
    const projTasks = realTasks.filter(t => projQuestIds.has(t.quest))
    const realProj: Project = {
      id: projectId,
      name: projIdx === 1 ? "Ichor" : `Workspace ${projIdx}`,
      url: "",
      branch: "main",
      rule: "any",
      servers: [],
      push: "alone",
      live: "https://ichor.example/health",
      models: {
        god: "claudeAgent/claude-opus-5-6:high",
        leader: "claudeAgent/claude-opus-5-6:high",
        party: "antigravity/gemini-4-neon",
        judge: "claudeAgent/claude-opus-5-6:high",
        helper: "claudeAgent/claude-haiku-5-5:low",
      },
    }
    const realNow = Math.max(...projQuests.flatMap(q => [q.at, q.ended ?? 0, ...(q.events ?? []).map(e => e.at)]))
    const realGod = godGlance(realProj, { quests: projQuests, tasks: projTasks, now: realNow })
    checkGodGlance(realGod, `real.${projectId}.god`)
    eq(
      realGod.you.length + realGod.running.length + realGod.waiting.length + realGod.lately.length,
      projQuests.length,
      `real GodGlance (${projectId}) holds all ${projQuests.length} quests`,
    )

    const realById = new Map(
      [...realGod.you, ...realGod.running, ...realGod.waiting, ...realGod.lately].map(g => [g.id, g]),
    )
    for (const q of projQuests) {
      const qTasks = projTasks.filter(t => t.quest === q.id)
      const g = realById.get(q.id)!
      need(g, `real ${projectId} Q${q.n} missing from GodGlance`)
      checkQuestGlance(g, `real.${projectId}.Q${q.n}`)

      const stat = (k: string) => g.stats.find(s => s.key === k)?.value
      const doneCount = qTasks.filter(t => t.state === "done").length
      eq(stat("parts"), `${doneCount}/${qTasks.length}`, `real ${projectId} Q${q.n} parts stat`)
      eq(stat("round"), `${Math.min(6, Math.max(1, q.round || 1))}/6`, `real ${projectId} Q${q.n} round stat`)
      const p = past(q, qTasks, realNow)
      eq(stat("lost"), String(p.again.length), `real ${projectId} Q${q.n} retries stat matches past().again.length`)
      if (q.commit) eq(stat("commit"), q.commit.slice(0, 7), `real ${projectId} Q${q.n} commit stat`)

      need(formatQuestGlance(g).length > 20, `real ${projectId} Q${q.n} formatted glance non-empty`)
      realChecked++
    }
  }
}

// A collapsed card should not format a completed task's full result.
// Open the history twice, then replace the task as a live update would.
{
  const q = { ...byKey.working_tasks! }
  let reads = 0
  const parts = tasks.filter(t => t.quest === q.id).map(t => t.state === "done"
    ? { ...t, get result() { reads++; return "The light is on." } }
    : t)
  const row = questGlance(q, { tasks: parts, project, now: NOW })
  eq(reads, 0, "a collapsed row skips its completed task results")
  const done = row.done
  const first = reads
  need(first > 0 && done[0]?.text === "The light is on.", "history shows the result when opened")
  need(row.done === done && reads === first, "reopening the same history reuses its lines")
  need(row.left === row.left && row.stats === row.stats, "the details reuse their arrays")
  const changed = parts.map(t => t.state === "done" ? { ...t, result: "The light is off." } : t)
  const next = questGlance(q, { tasks: changed, project, now: NOW })
  eq(next.done[0]?.text, "The light is off.", "updated history uses the new task")
  eq(row.done[0]?.text, "The light is on.", "the previous projection keeps its own result")
}

// 6. Performance & referential identity: 60 quests with 600 tasks in < 5 ms.
{
  const makeBench = (tag: string) => {
    const bp: Project = { ...project, id: `bench-${tag}`, name: "Bench" }
    const bq: Quest[] = []
    const bt: Task[] = []
    for (let i = 0; i < 60; i++) {
      const base = quests[i % quests.length]!
      const id = `bench-${tag}-q-${i + 1}`
      bq.push({ ...base, id, n: i + 1, project: bp.id })
      for (let j = 0; j < 10; j++) {
        const done = base.state === "delivered" || j < 6
        const running = !done && base.state === "working" && j < 8
        bt.push({
          id: `${id}-t-${j + 1}`,
          quest: id,
          n: j + 1,
          title: `Build section ${i + 1}-${j + 1} cleanly`,
          plain: `Finish section ${i + 1}-${j + 1} with light and dark views.`,
          brief: `Complete section ${j + 1}.`,
          role: j === 9 ? "repair" : "builder",
          after: j > 0 ? [j] : [],
          state: done ? "done" : running ? "running" : "waiting",
          tries: 1,
          ...(done && { result: `Section ${i + 1}-${j + 1} works on phone and desktop.` }),
          ...(done || running
            ? {
                run: {
                  server: j % 2 === 0 ? "north" : "south",
                  thread: `th-${tag}-${i}-${j}`,
                  link: "",
                  model: "atelier/spark:medium",
                  started: NOW - (30 - j * 2) * 60_000,
                  ...(done && { ended: NOW - (28 - j * 2) * 60_000 }),
                },
              }
            : {}),
        })
      }
    }
    return { bp, bq, bt }
  }

  for (let w = 0; w < 10; w++) {
    const { bp, bq, bt } = makeBench(`w${w}`)
    godGlance(bp, { quests: bq, tasks: bt, leaders, servers: sampleServers, now: NOW })
  }

  // Measure cold calls (15 fresh projects/quests/tasks per try -> zero cache hits, same min-of-15 measure as before).
  let g1!: GodGlance
  let benchProject!: Project
  let benchQuests!: Quest[]
  let benchTasks!: Task[]
  const coldMs = await within("cold godGlance (60 quests, 600 tasks)", 5, attempt => {
    const coldRuns = Array.from({ length: 15 }, (_, k) => makeBench(`cold-${attempt}-${k}`))
    let minMs = Infinity
    for (let k = 0; k < coldRuns.length; k++) {
      const { bp, bq, bt } = coldRuns[k]!
      const t0 = performance.now()
      const res = godGlance(bp, { quests: bq, tasks: bt, leaders, servers: sampleServers, now: NOW })
      const ms = performance.now() - t0
      if (ms < minMs) minMs = ms
      if (k === coldRuns.length - 1) {
        g1 = res
        benchProject = bp
        benchQuests = bq
        benchTasks = bt
      }
    }
    return minMs
  })

  // Measure warm calls (10 warm calls -> median; exact same object back every time, never retried if wrong).
  const warmMs = await within("warm godGlance (60 quests, 600 tasks)", 1, () => {
    const warmTimes: number[] = []
    for (let k = 0; k < 10; k++) {
      const t0 = performance.now()
      const g2 = godGlance(benchProject, { quests: benchQuests, tasks: benchTasks, leaders, servers: sampleServers, now: NOW })
      warmTimes.push(performance.now() - t0)
      need(g1 === g2, "godGlance must return exact same object when nothing changed")
    }
    warmTimes.sort((a, b) => a - b)
    return warmTimes[Math.floor(warmTimes.length / 2)]!
  })

  // Partial change: newly edited copy each try so cache cannot mask the work; 59 unchanged quests keep === identity.
  const g1ById = new Map([...g1.you, ...g1.running, ...g1.waiting, ...g1.lately].map(q => [q.id, q]))
  const partialMs = await within("partial godGlance (1-of-60 edit)", 5, attempt => {
    let minMs = Infinity
    for (let k = 0; k < 5; k++) {
      const editedQuests = benchQuests.map((q, idx) => idx === 10 ? { ...q, title: `${q.title} updated ${attempt}-${k}` } : q)
      const t2 = performance.now()
      const g3 = godGlance(benchProject, { quests: editedQuests, tasks: benchTasks, leaders, servers: sampleServers, now: NOW })
      const ms = performance.now() - t2
      need(g3 !== g1, "godGlance returns new object when a quest changed")
      const g3ById = new Map([...g3.you, ...g3.running, ...g3.waiting, ...g3.lately].map(q => [q.id, q]))
      let reused = 0
      for (const [id, prev] of g1ById) {
        if (id === benchQuests[10]!.id) need(g3ById.get(id) !== prev, "changed quest must get new QuestGlance")
        else { need(g3ById.get(id) === prev, `unchanged quest ${id} must reuse exact QuestGlance`); reused++ }
      }
      eq(reused, 59, "59 unchanged quests kept referential identity")
      if (ms < minMs) minMs = ms
    }
    return minMs
  })

  const q0 = benchQuests[0]!
  const q0Tasks = benchTasks.filter(t => t.quest === q0.id)
  need(
    questGlance(q0, { tasks: q0Tasks, project: benchProject, now: NOW })
      === questGlance(q0, { tasks: q0Tasks, project: benchProject, now: NOW }),
    "questGlance returns same object when unchanged",
  )
  need(
    leaderGlance(leaders[0]!, { quests: benchQuests, tasks: benchTasks, now: NOW })
      === leaderGlance(leaders[0]!, { quests: benchQuests, tasks: benchTasks, now: NOW }),
    "leaderGlance returns same object when unchanged",
  )
  need(
    serverGlance(sampleServers[0]!, { quests: benchQuests, tasks: benchTasks, projects: [benchProject], leaders, now: NOW })
      === serverGlance(sampleServers[0]!, { quests: benchQuests, tasks: benchTasks, projects: [benchProject], leaders, now: NOW }),
    "serverGlance returns same object when unchanged",
  )

  console.log(
    `glance.ts checks passed: ${quests.length} made-up quests, ${realChecked} real quests (<=90 chars), ${leaders.length} leaders, ${sampleServers.length + 1} servers.`,
  )
  console.log(
    `Speed (60 quests, 600 tasks): cold=${coldMs.toFixed(2)}ms, warm=${warmMs.toFixed(3)}ms, 1-of-60 edit=${partialMs.toFixed(2)}ms (59/59 reused).`,
  )
}
