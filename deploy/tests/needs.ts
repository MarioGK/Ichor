/**
 * Checks for src/needs.ts and the one rule for what needs the owner:
 * - purity (no store/DOM) and status.ts re-export of needsYou
 * - every entry of RULE (QuestState, WaitCause, Happened["what"], Kind, chat notices) vs openNeeds and say()
 * - source scan failing whenever any tellChat(/about( prefix in src/ is missing from RULE.notice
 * - stable vs new keys across retries, main moves, model limits, Try again, changed plans, money and messages
 * - settling for questions (person vs habit vs God, owner vs member), unread notes, waits-about, and quests
 * - exact words, lengths, URLs, answers and ordering for all 8 NeedKinds + archived exclusion
 * - gitWait (quests.ts), place (servers.ts), GOD prompt limit & god.apply answers + waits(about)
 * - all quests of deploy/made-up.ts
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as elastic from "../../src/elastic.ts"
import { limitOf } from "../../src/rent-money.ts"
const { defaults: rentDefaults, rentStatus } = elastic
import { apply, godStep, wish } from "../../src/god.ts"
import { needsYou, openNeeds, RULE, type Need, type NeedKind } from "../../src/needs.ts"
import { GOD } from "../../src/prompts.ts"
import { gitWait } from "../../src/quests.ts"
import { place } from "../../src/servers.ts"
import { needsYou as statusNeedsYou, say } from "../../src/status.ts"
import { all, openStore, save } from "../../src/store.ts"
import type { Happened, Kind, Message, Project, Quest, QuestState, Settings, User, WaitCause } from "../../src/types.ts"
import { byKey, NOW, project as madeUpProject, quests as madeUpQuests, tasks as madeUpTasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const root = join(import.meta.dir, "../..")

const pLive: Project = {
  id: "ichor",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  live: "https://ichor.example.invalid/health",
  models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
}
const pNoLive: Project = { ...pLive, id: "notes", name: "Notes", live: undefined }
const pArchived: Project = { ...pLive, id: "old", name: "Old", archived: NOW - 10_000 }
const pOther: Project = { ...pLive, id: "beta", name: "Beta" }

const ownerUser: User = { id: "owner-1", name: "Mario", email: "owner@example.com", role: "owner", at: NOW - 100_000 }
const guestUser: User = { id: "guest-1", name: "Ann", email: "ann@example.com", role: "guest", at: NOW - 100_000 }
const users: User[] = [ownerUser, guestUser]
const projects: Project[] = [pLive, pNoLive, pArchived, pOther]


function mkQuest(over: Partial<Quest> = {}): Quest {
  return {
    id: "q1",
    n: 14,
    project: pLive.id,
    title: "Dark mode",
    goal: "Add dark mode",
    state: "working",
    round: 1,
    at: NOW - 60_000,
    ...over,
  }
}

function checkNeedShape(n: Need, label: string, wsPrefix?: string) {
  need(n.key.length > 0, `${label}: empty key`)
  need(n.title.length > 0 && n.title.length <= 90, `${label}: title length ${n.title.length} out of bounds: ${n.title}`)
  need(n.body.length > 0 && n.body.length <= 300, `${label}: body length ${n.body.length} out of bounds: ${n.body}`)
  need(!/^Quest \d+\b/.test(n.title), `${label}: title must never start with "Quest N": ${n.title}`)
  if (wsPrefix) need(n.title.startsWith(`${wsPrefix}: `), `${label}: title must start with "${wsPrefix}: ": ${n.title}`)
  need(n.url.startsWith("/#"), `${label}: url must start with /#: ${n.url}`)
  need(n.kind === "question" || n.answers.length <= 2, `${label}: at most 2 answers, got ${n.answers.length}`)
  for (const a of n.answers) {
    need(a.label.length > 0 && a.label.length <= 30, `${label}: bad answer label: ${a.label}`)
  }
}

// 1. Purity and re-export from status.ts
{
  eq(statusNeedsYou, needsYou, "status.ts must re-export needsYou from needs.ts")
  const src = readFileSync(join(root, "src/needs.ts"), "utf8")
  need(!/from ["']\.\/store\.ts["']/.test(src), "src/needs.ts must not import store.ts")
  need(!/from ["']\.\/auth\.ts["']/.test(src), "src/needs.ts must not import auth.ts")
  need(!/from ["']node:/.test(src), "src/needs.ts must not import node built-ins")
  need(!/\b(document|window|localStorage)\s*[.[]/.test(src), "src/needs.ts must not use DOM APIs")
}

// 2. Every entry of RULE checked against openNeeds() and say()
{
  // 2a. QuestState (all 12)
  const states = Object.keys(RULE.questState) as QuestState[]
  eq(states.length, 12, "RULE.questState must list all 12 QuestState values")
  for (const st of states) {
    const entry = RULE.questState[st]
    need(entry.why.trim().length > 0, `RULE.questState.${st} missing why`)
    const q = mkQuest({ id: `q-st-${st}`, state: st })
    const got = openNeeds({ quests: [q], messages: [], projects, users })
    eq(got.length > 0, entry.yes, `openNeeds questState ${st}`)
    eq(needsYou(q), entry.yes, `needsYou questState ${st}`)
    const s = say(q, [], { ask: true, live: true })
    eq(s.needs, entry.yes, `say().needs questState ${st}`)
    eq(s.group === "you", entry.yes, `say().group questState ${st}`)
  }

  // 2b. WaitCause (all 5)
  const causes = Object.keys(RULE.waitCause) as WaitCause[]
  eq(causes.length, 5, "RULE.waitCause must list all 5 WaitCause values")
  for (const cause of causes) {
    const entry = RULE.waitCause[cause]
    need(entry.why.trim().length > 0, `RULE.waitCause.${cause} missing why`)
    const q = mkQuest({
      id: `q-wc-${cause}`,
      state: "working",
      why: `RAW_WHY_${cause}_SECRET_DETAILS`,
      events: [{ at: NOW - 5_000, what: "waits", cause, why: `RAW_WHY_${cause}_SECRET_DETAILS` }],
    })
    const got = openNeeds({ quests: [q], messages: [], projects, users })
    eq(got.length > 0, entry.yes, `openNeeds waitCause ${cause}`)
    eq(needsYou(q), entry.yes, `needsYou waitCause ${cause}`)
    const s = say(q, [], { ask: true, live: true })
    eq(s.needs, entry.yes, `say().needs waitCause ${cause}`)
    eq(s.group === "you", entry.yes, `say().group waitCause ${cause}`)
    need(!s.now.includes(`RAW_WHY_${cause}`), `say().now leaked raw why for ${cause}`)
    need(!s.you.includes(`RAW_WHY_${cause}`), `say().you leaked raw why for ${cause}`)
    if (entry.yes) {
      eq(got[0]!.kind, "owner", `waitCause ${cause} kind`)
      need(!got[0]!.body.includes(`RAW_WHY_${cause}`), `openNeeds body leaked raw why for ${cause}`)
    }
  }

  // Paused, delivered and stopped quests NEVER need, even with wants or open owner wait.
  const freeWants = { tier: "party" as const, model: "a/b", models: [{ model: "c/d" }] }
  for (const st of ["paused", "delivered", "stopped"] as const) {
    const qWants = mkQuest({ id: `q-${st}-w`, state: st, wants: freeWants })
    const qOwner = mkQuest({ id: `q-${st}-o`, state: st, events: [{ at: NOW - 1000, what: "waits", cause: "owner" }] })
    eq(needsYou(qWants), false, `${st} with wants must not need`)
    eq(needsYou(qOwner), false, `${st} with owner wait must not need`)
    eq(say(qWants).needs, false, `say ${st} with wants must not need`)
    eq(say(qOwner).needs, false, `say ${st} with owner wait must not need`)
    eq(openNeeds({ quests: [qWants, qOwner], messages: [], projects, users }).length, 0, `openNeeds ${st} must be empty`)
  }

  // 2c. Compare event names so a missing rule cannot hide behind another event.
  const evKinds: Happened["what"][] = [
    "posted", "taken", "planned", "go", "added", "leader", "begun", "check", "done",
    "again", "lost", "judge", "back", "passed", "pushing", "delivered", "stuck", "paused",
    "resumed", "stopped", "waits", "on", "step", "asks", "answered", "large", "decision",
  ]
  eq(Object.keys(RULE.event).sort().join(), evKinds.sort().join(), "RULE.event must cover every quest event")
  for (const what of evKinds) {
    const entry = RULE.event[what]
    need(entry.why.trim().length > 0, `RULE.event.${what} missing why`)
    const q = mkQuest({
      id: `q-ev-${what}`,
      state: what === "stuck" ? "stuck" : "working",
      events: [{ at: NOW - 1000, what, ...(what === "waits" ? { cause: "room" as const } : {}) }],
    })
    const got = openNeeds({ quests: [q], messages: [], projects, users })
    eq(got.length > 0, entry.yes, `openNeeds event ${what}`)
    eq(say(q).needs, entry.yes, `say().needs event ${what}`)
  }

  // Recording a priority choice neither requests another answer nor approves a plan.
  const decision: Happened = {
    at: NOW - 1000, what: "decision",
    decision: { action: "priority", actor: { id: ownerUser.id, name: ownerUser.name, role: "global" } },
  }
  const working = mkQuest({ events: [decision] })
  const asking = mkQuest({ id: "waiting-plan", state: "asking", events: [decision] })
  const pending = openNeeds({ quests: [working, asking], messages: [], projects, users })
  eq(pending.length, 1, "A recorded decision alone must not need the owner")
  eq(pending[0]!.quest, asking.id, "A priority decision leaves plan approval pending")
  eq(pending[0]!.kind, "plan", "The pending need is still the plan")

  // 2d. Kind (all 15)
  const docKinds = Object.keys(RULE.doc) as Kind[]
  eq(docKinds.length, 15, "RULE.doc must list all 15 Kind values")
  for (const k of docKinds) {
    need(RULE.doc[k].why.trim().length > 0, `RULE.doc.${k} missing why`)
  }
  eq(RULE.doc.quest.yes, true, "RULE.doc.quest.yes")
  eq(RULE.doc.message.yes, true, "RULE.doc.message.yes")
  eq(RULE.doc.settings.yes, true, "RULE.doc.settings.yes")
  for (const k of ["server", "project", "task", "leader", "tavern", "user", "room", "media", "routine", "habit", "schedule", "todo"] as const) {
    eq(RULE.doc[k].yes, false, `RULE.doc.${k}.yes must be false`)
  }

  // 2e. RULE.notice (every prefix checked)
  const openNote: Message = { id: "n-open", project: pLive.id, from: "you", by: ownerUser.id, text: "Hello", at: NOW - 20_000, note: "open" }
  for (const [prefix, entry] of Object.entries(RULE.notice)) {
    need(entry.why.trim().length > 0, `RULE.notice.${prefix} missing why`)
    eq(entry.yes, prefix === "backs-ask" || prefix === "waits" || prefix === "reply", `RULE.notice.${prefix} can need the owner`)
    const msg: Message = {
      id: `${prefix}-sample-1`,
      project: pLive.id,
      from: "god",
      text: "Notice text?",
      asks: true,
      ...(prefix === "waits" ? { about: openNote.id } : {}),
      at: NOW - 5_000,
    }
    const got = openNeeds({ quests: [], messages: [openNote, msg], projects, users })
    eq(got.length > 0, entry.yes, `openNeeds notice prefix "${prefix}"`)
    const update = { ...msg, asks: false }
    eq(openNeeds({ quests: [], messages: [openNote, update], projects, users }).length, 0, `A non-question ${prefix} update must stay out of the Inbox`)
    if (prefix === "waits") {
      // Without asks:true, waits- does NOT need the owner (e.g. server busy/away).
      const busyWait: Message = { id: "waits-busy-1", project: pLive.id, from: "god", text: "All servers are full.", at: NOW - 4_000 }
      eq(openNeeds({ quests: [], messages: [openNote, busyWait], projects, users }).length, 0, "waits without asks:true must not need")
    }
  }
}

// 3. Source scan: fail when ANY tellChat( or about( prefix in src/ is not in RULE.notice
{
  const srcDir = join(root, "src")
  const tsFiles = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".ts"))
  const found = new Set<string>()
  for (const file of tsFiles) {
    const code = readFileSync(join(srcDir, file), "utf8")
    // Scan tellChat( first-argument id prefixes (skipping the declaration and about()'s dynamic `${key}-` forwarder)
    for (const m of code.matchAll(/\btellChat\s*\(\s*(`[^`]+`|"[^"]+"|'[^']+')/g)) {
      const arg = m[1]!.slice(1, -1)
      if (arg.startsWith("${")) continue
      const prefix = arg.match(/^([a-z]+(?:-[a-z]+)*)-/)?.[1] ?? arg
      // Multi-part prefixes like habit-bad-${...}: match up to the first ${ or trailing -
      const beforeInterp = arg.split("${")[0]!.replace(/-$/, "")
      found.add(beforeInterp || prefix)
    }
    // In the engine, scan about(q, "key", ...) calls
    if (file === "quests.ts" || file.startsWith("engine/")) {
      for (const m of code.matchAll(/\babout\s*\([^,]+,\s*"([^"]+)"/g)) {
        found.add(m[1]!)
      }
    }
  }
  need(found.size >= 13, `Source scan found too few notice prefixes (${found.size}): ${[...found].join(", ")}`)
  const missing = [...found].filter(p => !(p in RULE.notice))
  need(missing.length === 0, `Notice prefix(es) missing from RULE.notice: ${missing.join(", ")}`)
}

// 4. Words, URLs, answers, ordering and archived exclusion for all 8 NeedKinds
{
  const qPlan = mkQuest({
    id: "q-plan", n: 10, state: "asking", title: "Dark mode",
    plan: { summary: "Add dark palette tokens and a theme toggle.", tests: [], risks: [], assumed: [] },
    at: NOW - 80_000, events: [{ at: NOW - 80_000, what: "posted" }, { at: NOW - 70_000, what: "planned" }],
  })
  const qReadyLive = mkQuest({
    id: "q-ready-live", n: 11, state: "push?", title: "Dark mode",
    built: "Added dark mode across all panels.",
    at: NOW - 75_000, events: [{ at: NOW - 75_000, what: "posted" }, { at: NOW - 60_000, what: "passed" }],
  })
  const qReadyNoLive = mkQuest({
    id: "q-ready-nolive", n: 12, project: pNoLive.id, state: "push?", title: "Dark mode",
    built: "Added dark mode to Notes.",
    at: NOW - 74_000, events: [{ at: NOW - 74_000, what: "posted" }, { at: NOW - 55_000, what: "passed" }],
  })
  const qStuck = mkQuest({
    id: "q-stuck", n: 13, state: "stuck", title: "Dark mode",
    why: "RAW_SECRET_STACK_TRACE_SHOULD_NOT_SHOW",
    at: NOW - 70_000, events: [{ at: NOW - 70_000, what: "posted" }, { at: NOW - 50_000, what: "stuck", cause: "rounds", why: "RAW_SECRET_STACK_TRACE_SHOULD_NOT_SHOW" }],
  })
  const qModel = mkQuest({
    id: "q-model", n: 14, state: "working", title: "Dark mode",
    wants: {
      tier: "party", model: "atelier/spark:medium",
      models: [
        { model: "atelier/spark:medium", until: NOW + 1800_000 },
        { model: "foundry/anvil:high" },
        { model: "atelier/reed:low" },
        { model: "third/extra:low" },
      ],
    },
    at: NOW - 65_000, events: [{ at: NOW - 65_000, what: "posted" }, { at: NOW - 45_000, what: "waits", cause: "owner" }],
  })
  const qModelAllLimited = mkQuest({
    id: "q-model-limited", n: 15, state: "working", title: "Wait on limit",
    wants: {
      tier: "party", model: "atelier/spark:medium",
      models: [
        { model: "atelier/spark:medium", until: NOW + 1800_000 },
        { model: "foundry/anvil:high", until: NOW + 3600_000 },
      ],
    },
    at: NOW - 64_000, events: [{ at: NOW - 64_000, what: "posted" }, { at: NOW - 44_000, what: "waits", cause: "owner" }],
  })
  const qOwner = mkQuest({
    id: "q-owner", n: 16, state: "working", title: "Dark mode",
    why: "No model is chosen for the party. Choose one in the settings of the workspace.",
    at: NOW - 60_000, events: [{ at: NOW - 60_000, what: "posted" }, { at: NOW - 40_000, what: "waits", cause: "owner" }],
  })
  const qRoomWait = mkQuest({
    id: "q-room-wait", n: 17, state: "working", title: "Needs server",
    at: NOW - 55_000, events: [{ at: NOW - 55_000, what: "posted" }, { at: NOW - 35_000, what: "waits", cause: "room" }],
  })
  const qArchivedWs = mkQuest({ id: "q-arch-ws", n: 18, project: pArchived.id, state: "asking", title: "Archived ws" })

  const mFailedNote: Message = { id: "m-fail", project: pLive.id, from: "you", by: ownerUser.id, text: "Make the logo crisp", note: "open", state: "failed", at: NOW - 34_000 }
  const mOpenForWait: Message = { id: "m-wait-note", project: pLive.id, from: "you", by: ownerUser.id, text: "Deploy beta", note: "open", at: NOW - 32_000 }
  const mWaitOwner: Message = {
    id: "waits-m-wait-note-abc", project: pLive.id, from: "god", asks: true, about: mOpenForWait.id,
    text: "I cannot read your message yet: No model is chosen for the god. It is safe on my board.",
    at: NOW - 31_000,
  }
  const mOwnerAsk: Message = {
    id: "m-q-1", project: pLive.id, from: "god", asks: true,
    text: "I found two pictures in the repo: owl.svg and lantern.png.\nWhich picture should be the logo?",
    answers: ["Use owl.svg", "Use lantern.png", "Use star.svg"],
    at: NOW - 30_000,
  }
  const mOtherPrompt: Message = { id: "m-r-p", project: pOther.id, from: "you", by: ownerUser.id, text: "Check header", at: NOW - 28_000 }
  const mOtherAsk: Message = {
    id: "m-r-ask", project: pOther.id, from: "god", asks: true,
    text: "Pick a header style\nMinimal or framed.",
    answers: ["Minimal", "Framed", "Yes\uFE0F"],
    at: NOW - 25_000,
  }
  const mNoFallback: Message = { id: "m-nofb", project: pLive.id, from: "god", text: "Shall I also clean old logs?", at: NOW - 24_000 }
  const mExplicitFalse: Message = { id: "m-false", project: pLive.id, from: "god", asks: false, text: "Shall I also tidy tests?", at: NOW - 23_000 }
  const mSuggest: Message = {
    id: "suggest-r1-1", project: pLive.id, from: "god", asks: false, text: "Suggestion: change model?",
    suggest: { key: "k", why: "faster", state: "open", kind: "model", tier: "party", model: "a/b" },
    at: NOW - 22_000,
  }
  const mArchWs: Message = { id: "m-arch-ws", project: pArchived.id, from: "god", asks: true, text: "Archived?", at: NOW - 10_000 }

  const settingsMoney: Settings = {
    id: "main",
    rent: { ...rentDefaults, on: true },
    rent_state: { at: NOW - 35_000, day_usd: 0.5, month_usd: 10, why: "The limit for this month (10 USD) is used up.", owner: true },
  }

  const allNeeds = openNeeds({
    quests: [qPlan, qReadyLive, qReadyNoLive, qStuck, qModel, qModelAllLimited, qOwner, qRoomWait, qArchivedWs],
    messages: [mOwnerAsk, mOtherPrompt, mOtherAsk, mNoFallback, mExplicitFalse, mSuggest, mFailedNote, mOpenForWait, mWaitOwner, mArchWs],
    projects,
    users,
    settings: settingsMoney,
  })

  // Oldest first!
  for (let i = 1; i < allNeeds.length; i++) {
    need(allNeeds[i - 1]!.at <= allNeeds[i]!.at, `openNeeds not oldest first at index ${i}`)
  }

  // Exact set of 11 expected needs
  const byKind = (k: NeedKind) => allNeeds.filter(n => n.kind === k)
  eq(allNeeds.length, 11, `Expected 11 open needs, got ${allNeeds.length}: ${allNeeds.map(n => `${n.kind}:${n.key}`).join(", ")}`)

  // plan
  const nPlan = byKind("plan")[0]!
  checkNeedShape(nPlan, "plan", "Ichor")
  eq(nPlan.title, "Ichor: may the team start 'Dark mode'?", "plan title")
  eq(nPlan.body, "Add dark palette tokens and a theme toggle.", "plan body")
  eq(nPlan.url, "/#w/ichor/quest/q-plan", "plan url")
  eq(nPlan.answers.length, 0, "plan has no inline answers")

  // ready (live vs no live)
  const nReadyLive = allNeeds.find(n => n.quest === "q-ready-live")!
  checkNeedShape(nReadyLive, "ready-live", "Ichor")
  eq(nReadyLive.title, "Ichor: put 'Dark mode' live?", "ready live title")
  eq(nReadyLive.body, "Added dark mode across all panels.", "ready live body")
  eq(nReadyLive.url, "/#w/ichor/quest/q-ready-live", "ready live url")
  eq(nReadyLive.answers.length, 0, "ready has no inline answers")

  const nReadyNoLive = allNeeds.find(n => n.quest === "q-ready-nolive")!
  checkNeedShape(nReadyNoLive, "ready-nolive", "Notes")
  eq(nReadyNoLive.title, "Notes: update the repository for 'Dark mode'?", "ready no-live title")

  // stuck
  const nStuck = byKind("stuck")[0]!
  checkNeedShape(nStuck, "stuck", "Ichor")
  eq(nStuck.title, "Ichor: 'Dark mode' is stuck. Try again?", "stuck title")
  need(!nStuck.body.includes("RAW_SECRET"), "stuck body must never include raw q.why")
  eq(nStuck.url, `/#w/${pLive.id}/quest/q-stuck`, "quest url")
  eq(JSON.stringify(nStuck.answers), JSON.stringify([{ label: "Try again", do: "again" }]), "stuck answer")

  // model (first 2 free models only; all-limited quest excluded!)
  eq(byKind("model").length, 1, "all-limited wants must be excluded")
  const nModel = byKind("model")[0]!
  checkNeedShape(nModel, "model", "Ichor")
  eq(nModel.title, "Ichor: which model goes on with 'Dark mode'?", "model title")
  eq(nModel.url, "/#w/ichor/quest/q-model", "model url")
  eq(JSON.stringify(nModel.answers), JSON.stringify([
    { label: "anvil (high)", do: "model", text: "foundry/anvil:high" },
    { label: "reed (low)", do: "model", text: "atelier/reed:low" },
  ]), "model answers")

  // owner
  const nOwner = byKind("owner")[0]!
  checkNeedShape(nOwner, "owner", "Ichor")
  eq(nOwner.title, "Ichor: choose a model for 'Dark mode'", "owner title")
  eq(nOwner.answers.length, 0, "owner has no inline answers")

  // money
  const nMoney = byKind("money")[0]!
  checkNeedShape(nMoney, "money", "Ichor")
  eq(nMoney.url, "/#servers", "money url")
  eq(nMoney.answers.length, 0, "money has no inline answers")
  const moneyParts = nMoney.key.split(":")
  eq(moneyParts.length, 3, `money key must have money:<reason>:<period>: ${nMoney.key}`)
  need(!/\d/.test(moneyParts[1]!), `money reason segment must not contain numbers: ${nMoney.key}`)
  need(moneyParts[2]!.length > 0, `money key must include period or occurrence: ${nMoney.key}`)

  // questions (two Gods, no ? fallback, no suggest)
  const qs = byKind("question")
  eq(qs.length, 2, "expected 2 questions")
  const nQ1 = qs.find(n => n.message === "m-q-1")!
  checkNeedShape(nQ1, "question-ws", "Ichor")
  eq(nQ1.key, "ask:m-q-1", "question key")
  eq(nQ1.title, "Ichor: Which picture should be the logo?", "question title uses last question sentence")
  eq(nQ1.body, "I found two pictures in the repo: owl.svg and lantern.png.", "question body uses rest of message")
  eq(nQ1.url, "/#inbox/m-q-1", "question ws url")
  eq(JSON.stringify(nQ1.answers), JSON.stringify([
    { label: "Use owl.svg", do: "say", text: "Use owl.svg" },
    { label: "Use lantern.png", do: "say", text: "Use lantern.png" },
    { label: "Use star.svg", do: "say", text: "Use star.svg" },
  ]), "question keeps every ordinary option")

  const nQOther = qs.find(n => n.message === "m-r-ask")!
  checkNeedShape(nQOther, "question-other", "Beta")
  eq(nQOther.title, "Beta: Pick a header style", "question without ? falls back to first line")
  eq(nQOther.body, "Minimal or framed.", "question without ? body is rest")
  eq(nQOther.answers.length, 0, "A bare Yes with an invisible variation selector must leave only the Inbox link")
  eq(nQOther.url, "/#inbox/m-r-ask", "question url")

  // unread (failed note + owner waits-about)
  const unreads = byKind("unread")
  eq(unreads.length, 2, "expected 2 unread needs")
  const nFail = unreads.find(n => n.key === "note:m-fail")!
  checkNeedShape(nFail, "unread-fail", "Ichor")
  eq(nFail.url, "/#w/ichor/chat/m-fail", "unread fail url")
  eq(nFail.answers.length, 0, "unread has no inline answers")
  const nWait = unreads.find(n => n.key === `note:${mOpenForWait.id}`)!
  checkNeedShape(nWait, "unread-wait", "Ichor")
  eq(nWait.url, `/#w/ichor/chat/${mWaitOwner.id}`, "unread wait url")
  eq(nWait.answers.length, 0, "unread wait has no inline answers")

  // Money negative cases: rent off, halted, owner flag absent/false, no room-waiting quest
  for (const [label, s, qsList] of [
    ["rent off", { ...settingsMoney, rent: { ...rentDefaults, on: false } }, [qRoomWait]],
    ["halted", { ...settingsMoney, rent_state: { ...settingsMoney.rent_state!, halted: true } }, [qRoomWait]],
    ["day limit (owner false)", { ...settingsMoney, rent_state: { at: NOW, day_usd: 1, month_usd: 1, why: "The limit for one day (1 USD) is used up." } }, [qRoomWait]],
    ["no waiting quest", settingsMoney, []],
    ["only paused waiting quest", settingsMoney, [{ ...qRoomWait, state: "paused" as const }]],
  ] as const) {
    const got = openNeeds({ quests: qsList, messages: [], projects, users, settings: s })
    eq(got.filter(n => n.kind === "money").length, 0, `money negative case: ${label}`)
  }
}

// 5. Keys: stable across non-person events, new after go / added / resumed; money ignores numbers
{
  const wants = { tier: "party" as const, model: "a/b", models: [{ model: "c/d" }] }
  const qLimit1 = mkQuest({
    id: "qk1", state: "working", wants, at: 1000,
    events: [{ at: 1000, what: "posted" }, { at: 2000, what: "waits", cause: "owner" }],
  })
  const qLimit2 = mkQuest({
    ...qLimit1,
    events: [
      ...qLimit1.events!,
      { at: 3000, what: "on" },
      { at: 2_000_000, what: "waits", cause: "owner" }, // same limit 30 min later
    ],
  })
  const k1 = openNeeds({ quests: [qLimit1], messages: [], projects, users })[0]!.key
  const k2 = openNeeds({ quests: [qLimit2], messages: [], projects, users })[0]!.key
  eq(k1, k2, "same model limit coming back after 30 min must keep the same key")
  need(k1.includes("party/a/b"), `model key must include tier and model: ${k1}`)

  const qLimitOtherModel = mkQuest({ ...qLimit1, wants: { tier: "judge", model: "x/y", models: [{ model: "c/d" }] } })
  const kOtherModel = openNeeds({ quests: [qLimitOtherModel], messages: [], projects, users })[0]!.key
  need(kOtherModel !== k1, "different tier/model must produce a different key")

  // ready -> judging -> ready because main moved keeps the key
  const qReady1 = mkQuest({
    id: "qk2", state: "push?", at: 1000,
    events: [{ at: 1000, what: "posted" }, { at: 2000, what: "go" }, { at: 3000, what: "passed" }],
  })
  const qReady2 = mkQuest({
    ...qReady1,
    events: [
      ...qReady1.events!,
      { at: 4000, what: "pushing" },
      { at: 5000, what: "again", who: "judge", cause: "merge", from: "clean" },
      { at: 6000, what: "judge" },
      { at: 7000, what: "passed" },
    ],
  })
  const kr1 = openNeeds({ quests: [qReady1], messages: [], projects, users })[0]!.key
  const kr2 = openNeeds({ quests: [qReady2], messages: [], projects, users })[0]!.key
  eq(kr1, kr2, "ready -> judging -> ready after main moved must keep the key")
  eq(kr1, "qk2:ready::2000", "ready key uses last person event (go)")

  // Try again (resumed) makes a new key
  const qStuck1 = mkQuest({ id: "qk3", state: "stuck", at: 1000, events: [{ at: 1000, what: "posted" }, { at: 2000, what: "stuck" }] })
  const qStuck2 = mkQuest({
    ...qStuck1,
    events: [...qStuck1.events!, { at: 3000, what: "resumed" }, { at: 4000, what: "stuck" }],
  })
  const ks1 = openNeeds({ quests: [qStuck1], messages: [], projects, users })[0]!.key
  const ks2 = openNeeds({ quests: [qStuck2], messages: [], projects, users })[0]!.key
  need(ks1 !== ks2 && ks1 === "qk3:stuck::1000" && ks2 === "qk3:stuck::3000", `Try again must make a new key: ${ks1} vs ${ks2}`)

  // Changed plan (added) makes a new key
  const qAsk1 = mkQuest({ id: "qk4", state: "asking", at: 1000, events: [{ at: 1000, what: "posted" }, { at: 2000, what: "planned" }] })
  const qAsk2 = mkQuest({ ...qAsk1, events: [...qAsk1.events!, { at: 3500, what: "added" }, { at: 4500, what: "planned" }] })
  const ka1 = openNeeds({ quests: [qAsk1], messages: [], projects, users })[0]!.key
  const ka2 = openNeeds({ quests: [qAsk2], messages: [], projects, users })[0]!.key
  need(ka1 !== ka2 && ka2 === "qk4:plan::3500", `Changed plan must make a new key: ${ka1} vs ${ka2}`)

  // Owner blocks with different reasons in the same quest must produce different keys; same reason kind keeps same key
  const qOwnerDisk = mkQuest({
    id: "qk-own", state: "working", at: 1000,
    why: "The disk is full on every server. Free some space.",
    events: [{ at: 1000, what: "posted" }, { at: 2000, what: "waits", cause: "owner" }],
  })
  const qOwnerGit1 = mkQuest({
    ...qOwnerDisk,
    why: "Git waits: Permission denied (publickey).",
    events: [...qOwnerDisk.events!, { at: 3000, what: "on" }, { at: 4000, what: "waits", cause: "owner" }],
  })
  const qOwnerGit2 = mkQuest({
    ...qOwnerDisk,
    why: "Git waits: fatal: Authentication failed for 'https://example.invalid/a.git'",
    events: [...qOwnerGit1.events!, { at: 5000, what: "on" }, { at: 6000, what: "waits", cause: "owner" }],
  })
  const qOwnerNoSrv = mkQuest({
    ...qOwnerDisk,
    why: "This project allows no server that is on.",
  })
  const qOwnerNoModParty = mkQuest({
    ...qOwnerDisk,
    why: "No model is chosen for the party. Choose one in the settings of the workspace.",
  })
  const qOwnerNoModJudge = mkQuest({
    ...qOwnerDisk,
    why: "No model is chosen for the judge. Choose one in the settings of the workspace.",
  })
  const koDisk = openNeeds({ quests: [qOwnerDisk], messages: [], projects, users })[0]!.key
  const koGit1 = openNeeds({ quests: [qOwnerGit1], messages: [], projects, users })[0]!.key
  const koGit2 = openNeeds({ quests: [qOwnerGit2], messages: [], projects, users })[0]!.key
  const koNoSrv = openNeeds({ quests: [qOwnerNoSrv], messages: [], projects, users })[0]!.key
  const koModP = openNeeds({ quests: [qOwnerNoModParty], messages: [], projects, users })[0]!.key
  const koModJ = openNeeds({ quests: [qOwnerNoModJudge], messages: [], projects, users })[0]!.key
  need(koDisk !== koGit1, `different owner block reasons must have different keys: ${koDisk} vs ${koGit1}`)
  need(koDisk.includes(":disk:"), `disk owner key must include kind: ${koDisk}`)
  need(koGit1.includes(":git-access:"), `git owner key must include kind: ${koGit1}`)
  eq(koGit1, koGit2, "same owner block kind (git-access) must keep the same key across retries")
  need(new Set([koDisk, koGit1, koNoSrv, koModP, koModJ]).size === 5, "all distinct owner block kinds must produce distinct keys")

  // Money key strips USD numbers within the same month/occurrence, and separates months & occurrences
  const qW = mkQuest({ id: "qkm", state: "working", events: [{ at: 1000, what: "waits", cause: "room" }] })
  const jun25 = Date.UTC(2026, 5, 25, 12, 0, 0)
  const jun26 = Date.UTC(2026, 5, 26, 12, 0, 0)
  const jul22 = Date.UTC(2026, 6, 22, 12, 0, 0)
  const m10: Settings = { id: "main", rent: { ...rentDefaults, on: true }, rent_state: { at: jun25, day_usd: 1, month_usd: 10, why: "The limit for this month (10 USD) is used up.", owner: true } }
  const m25: Settings = { id: "main", rent: { ...rentDefaults, on: true }, rent_state: { at: jun26, day_usd: 1, month_usd: 25, why: "The limit for this month (25 USD) is used up.", owner: true } }
  const mJul: Settings = { id: "main", rent: { ...rentDefaults, on: true }, rent_state: { at: jul22, day_usd: 1, month_usd: 10, why: "The limit for this month (10 USD) is used up.", owner: true } }
  const kmJun10 = openNeeds({ quests: [qW], messages: [], projects, users, settings: m10 })[0]!.key
  const kmJun25 = openNeeds({ quests: [qW], messages: [], projects, users, settings: m25 })[0]!.key
  const kmJul10 = openNeeds({ quests: [qW], messages: [], projects, users, settings: mJul })[0]!.key
  eq(kmJun10, kmJun25, "money key must strip USD numbers within the same month")
  need(kmJun10 !== kmJul10, `money month limit in June and July must have different keys: ${kmJun10} vs ${kmJul10}`)

  // Past due across two months and across two occurrences in the same month (via since)
  const pdJun: Settings = { id: "main", rent: { ...rentDefaults, on: true }, rent_state: { at: jun25, day_usd: 0, month_usd: 0, why: "The account at Agent 37 is past due.", owner: true } }
  const pdJul: Settings = { id: "main", rent: { ...rentDefaults, on: true }, rent_state: { at: jul22, day_usd: 0, month_usd: 0, why: "The account at Agent 37 is past due.", owner: true } }
  need(
    openNeeds({ quests: [qW], messages: [], projects, users, settings: pdJun })[0]!.key
      !== openNeeds({ quests: [qW], messages: [], projects, users, settings: pdJul })[0]!.key,
    "past due in June and July must have different keys",
  )

  const rentSince = (elastic as Record<string, unknown>).rentSince as
    | ((prev: Settings["rent_state"], next: { at: number; why?: string; owner?: boolean }) => number | undefined)
    | undefined
  need(typeof rentSince === "function", "elastic.rentSince must be exported")
  const s1 = rentSince(undefined, { at: jun25, why: "The account at Agent 37 is past due.", owner: true })
  eq(s1, jun25, "first past-due occurrence sets since")
  const s1Keep = rentSince({ at: jun25, day_usd: 0, month_usd: 0, why: "The account at Agent 37 is past due.", owner: true, since: s1 }, { at: jun26, why: "The account at Agent 37 is past due.", owner: true })
  eq(s1Keep, jun25, "ongoing past-due keeps since")
  const sClear = rentSince({ at: jun26, day_usd: 0, month_usd: 0, why: "The account at Agent 37 is past due.", owner: true, since: s1 }, { at: jun26 + 3_600_000, owner: false })
  eq(sClear, undefined, "cleared rent state clears since")
  const jun28 = Date.UTC(2026, 5, 28, 12, 0, 0)
  const s2 = rentSince({ at: jun26 + 3_600_000, day_usd: 0, month_usd: 0 }, { at: jun28, why: "The account at Agent 37 is past due.", owner: true })
  eq(s2, jun28, "second past-due occurrence in same month gets new since")
  const kPd1 = openNeeds({ quests: [qW], messages: [], projects, users, settings: { ...pdJun, rent_state: { ...pdJun.rent_state!, since: s1 } } })[0]!.key
  const kPd2 = openNeeds({ quests: [qW], messages: [], projects, users, settings: { ...pdJun, rent_state: { ...pdJun.rent_state!, at: jun28, since: s2 } } })[0]!.key
  need(kPd1 !== kPd2, `second past-due occurrence in same month must get a new key: ${kPd1} vs ${kPd2}`)
  const sMonthRoll = rentSince(
    { at: jun25, day_usd: 1, month_usd: 10, why: "The limit for this month (10 USD) is used up.", owner: true, since: jun25 },
    { at: jul22, why: "The limit for this month (10 USD) is used up.", owner: true },
  )
  eq(sMonthRoll, jul22, "month limit crossing into a new month gets a new since even without an intervening clear")
}

// 6. Settling rules
{
  const ask: Message = { id: "ms-1", project: pLive.id, from: "god", asks: true, text: "Which color?", at: 1000 }
  // Habit later does NOT settle
  const habitLater: Message = { id: "ms-h", project: pLive.id, from: "you", by: ownerUser.id, habit: "h1", text: "Daily check", at: 2000 }
  // Another God later does NOT settle
  const otherGodLater: Message = { id: "ms-g", project: pLive.id, from: "you", by: pOther.id, text: "Update from Beta", at: 2500 }
  // Back message from another God does NOT settle
  const backLater: Message = { id: "ms-b", project: pLive.id, from: "you", back: true, text: "Answer back", at: 2600 }
  // Message in another project does NOT settle
  const otherChatLater: Message = { id: "ms-o", project: pNoLive.id, from: "you", by: ownerUser.id, text: "Blue", at: 2700 }
  eq(openNeeds({ quests: [], messages: [ask, habitLater, otherGodLater, backLater, otherChatLater], projects, users }).length, 1,
    "habit, other God, back, and other chat must not settle question")

  // Person writing later in same chat settles!
  const personLater: Message = { id: "ms-p", project: pLive.id, from: "you", by: ownerUser.id, text: "Blue", at: 3000 }
  eq(openNeeds({ quests: [], messages: [ask, habitLater, personLater], projects, users }).length, 0,
    "person writing later must settle question")

  const another = { ...ask, id: "other-question" }
  const reply: Message = { ...personLater, re: { message: ask.id, from: "god", text: ask.text } }
  eq(openNeeds({ quests: [], messages: [ask, another, reply], projects, users }).map(n => n.key).join(), "ask:other-question",
    "an Inbox answer resolves only the selected God question")
  const status = { ...personLater, text: "status" }
  const automatic = { ...ask, id: "status-" + status.id, asks: false, at: status.at + 1 }
  eq(openNeeds({ quests: [], messages: [ask, status, automatic], projects, users }).length, 1,
    "a direct status lookup must leave open questions alone")
  // Several people in one chat: what the God asks a member waits for that member and for nobody else.
  const member: Message = { id: "mr-g", project: pLive.id, from: "you", by: guestUser.id, text: "Can you change it?", at: 1000 }
  const askMember: Message = { id: "mr-q1", project: pLive.id, from: "god", asks: true, to: guestUser.id, text: "Which option?", at: 1100 }
  const askOwner: Message = { id: "mr-q2", project: pLive.id, from: "god", asks: true, text: "May it cost money?", at: 1150 }
  const keys = (messages: Message[], who?: string) => openNeeds({ quests: [], messages, projects, users, ...(who && { member: who }) }).map(n => n.key).join()
  eq(keys([member, askMember, askOwner]), "ask:mr-q2", "the owner has to answer only what is asked of the owner")
  eq(keys([member, askMember, askOwner], guestUser.id), "ask:mr-q1", "a member has to answer only what is asked of them")
  eq(keys([member, askMember, askOwner], "somebody-else"), "", "a question to one member waits for another one")
  const memberLater: Message = { id: "mr-g2", project: pLive.id, from: "you", by: guestUser.id, text: "Option B", at: 1200 }
  eq(keys([member, askMember, askOwner, memberLater], guestUser.id), "", "answering settles a member's question")
  eq(keys([member, askMember, askOwner, memberLater]), "ask:mr-q2", "a member's words settle a question to the owner")
  const ownerLater: Message = { id: "mr-o", project: pLive.id, from: "you", by: ownerUser.id, text: "No", at: 1250 }
  eq(keys([member, askMember, askOwner, ownerLater]), "", "answering settles the owner's question")
  eq(keys([member, askMember, askOwner, ownerLater], guestUser.id), "ask:mr-q1", "the owner's words settle a question to a member")
  const failed: Message = { ...member, id: "mr-f", note: "open", state: "failed" }
  eq(keys([failed], guestUser.id), "note:mr-f", "a member does not see that their words were not read")
  eq(keys([{ ...failed, by: ownerUser.id }], guestUser.id), "", "a member is told of the owner's unread words")
  need(openNeeds({ quests: [], messages: [failed], projects, users })[0]!.title === "Ichor: could not read a message", "the owner is told it was their message")

  // waits-about settles when note is no longer open
  const noteDone: Message = { id: "nw-1", project: pLive.id, from: "you", by: ownerUser.id, text: "Do it", note: "done", at: 1000 }
  const waitsMsg: Message = { id: "waits-nw-1-xyz", project: pLive.id, from: "god", asks: true, about: noteDone.id, text: "I cannot read your message yet.", at: 1100 }
  eq(openNeeds({ quests: [], messages: [noteDone, waitsMsg], projects, users }).length, 0,
    "waits-about must settle when note is done")
}

// 7. gitWait (quests.ts), place (servers.ts), GOD prompt & god.apply / godStep waits(about)
{
  // gitWait
  for (const err of [
    "Permission denied (publickey).",
    "fatal: Authentication failed for 'https://github.com/a/b.git'",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "ERROR: Repository not found.",
  ]) {
    const w = gitWait(err)
    eq(w.cause, "owner", `gitWait should give cause "owner" for: ${err}`)
  }
  for (const err of ["lock file busy", "Could not resolve host", "It took too long."]) {
    const w = gitWait(err)
    eq(w.cause, "git", `gitWait should keep cause "git" for: ${err}`)
  }

  // elastic.ts: owner flag set for missing key, past due, low balance, month limit (including barred); NOT for day limit, passing errors or halted
  eq(rentStatus({ hasKey: false, rentOn: true }).owner, true, "elastic missing AGENT37_KEY -> owner:true")
  eq(rentStatus({ hasKey: true, rentOn: true, missing: "No machine can be made. Ichor still needs MODEL_KEY." }).owner, true, "elastic missing relay key -> owner:true")
  eq(rentStatus({ hasKey: true, rentOn: true, pastDue: true }).owner, true, "elastic past due -> owner:true")
  const monthHit = limitOf({ day: 0.5, month: 10, more: 0.1, day_usd: 1, month_usd: 10 })
  need(monthHit && monthHit.owner === true, "elastic month limit -> owner:true")
  eq(rentStatus({ hasKey: true, rentOn: true, spent: monthHit }).owner, true, "elastic status month limit -> owner:true")
  eq(rentStatus({ hasKey: true, rentOn: true, barred: monthHit }).owner, true, "elastic status barred month limit -> owner:true")
  const lowBal = { why: "The balance at Agent 37 (0.00 USD) does not cover one day of a machine.", owner: true }
  eq(rentStatus({ hasKey: true, rentOn: true, barred: lowBal }).owner, true, "elastic status barred low balance -> owner:true")
  eq(rentStatus({ hasKey: true, rentOn: false, barred: lowBal }).owner, false, "elastic status barred ignored when rent off -> owner:false")
  const dayHit = limitOf({ day: 1, month: 2, more: 0.1, day_usd: 1, month_usd: 10 })
  need(dayHit && dayHit.owner === false, "elastic day limit -> owner:false")
  eq(rentStatus({ hasKey: true, rentOn: true, spent: dayHit }).owner, false, "elastic status day limit -> owner:false")
  eq(rentStatus({ hasKey: true, rentOn: true, barred: dayHit }).owner, false, "elastic status barred day limit -> owner:false")
  eq(rentStatus({ hasKey: true, rentOn: true, problem: "The machine did not start." }).owner, false, "elastic passing error -> owner:false")
  eq(rentStatus({ hasKey: true, rentOn: true, halted: true, pastDue: true }).owner, false, "elastic owner stop (halted) -> owner:false")

  // moneyTitle gives low balance its own title
  const qWaitBal = mkQuest({ id: "q-bal-wait", state: "working", events: [{ at: NOW - 5_000, what: "waits", cause: "room" }] })
  const balSettings: Settings = {
    id: "main",
    rent: { ...rentDefaults, on: true },
    rent_state: { at: NOW - 4_000, balance_usd: 0, day_usd: 0, month_usd: 0, why: lowBal.why, owner: true, since: NOW - 4_000 },
  }
  const balNeeds = openNeeds({ quests: [qWaitBal], messages: [], projects, users, settings: balSettings })
  eq(balNeeds.length, 1, "low balance with waiting quest must produce 1 money need")
  eq(balNeeds[0]!.title, "Ichor: rented server balance is too low", "low balance moneyTitle")

  // GOD prompt stays within limit (1,200, strictly < 1,200) and mentions asks + answers
  need(GOD.length < 1_200, `GOD prompt too long: ${GOD.length}`)
  need(GOD.includes('"asks":false'), "GOD prompt must include '\"asks\":false'")
  need(GOD.includes('"answers":'), "GOD prompt must include answers field")
  need(/asks\s*=\s*blocked or choices/i.test(GOD), "GOD must limit asks to blockers and choice requests")
  need(/standalone choices,\s*never yes\/no/i.test(GOD), "GOD must name complete choices and exclude yes/no")

  // Store-backed checks for servers.place(), god.apply() answers, and godStep waits(about)
  await openStore()
  const p = save("project", {
    id: "p-test", name: "Forge", url: "https://example.invalid/f.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  })
  save("user", ownerUser)

  // place(): no server on -> cause "owner"
  const noSrv = place(p)
  need("full" in noSrv && noSrv.cause === "owner", `place with no server on should give cause owner: ${JSON.stringify(noSrv)}`)

  // place(): full disk -> cause "owner"
  save("server", { id: "s-disk", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 1 } })
  const fullDisk = place(p)
  need("full" in fullDisk && fullDisk.cause === "owner", `place with full disk should give cause owner: ${JSON.stringify(fullDisk)}`)

  // place(): offline server -> cause "room"
  save("server", { id: "s-disk", ssh: null, on: true, load: { at: Date.now(), online: false, cores: 0, load1: 0, freeGb: 0, totalGb: 0 } })
  const offline = place(p)
  need("full" in offline && offline.cause === "room", `place with offline server should give cause room: ${JSON.stringify(offline)}`)

  // godStep when pick(p, "god") returns cause "owner" (no god model) saves waits- with asks:true and about:note.id
  const n1 = wish(p, { text: "Build a search bar", by: ownerUser.id })
  await godStep(p)
  const waitMsgs = all("message").filter(m => m.id.startsWith(`waits-${n1.id}-`))
  eq(waitMsgs.length, 1, "godStep should save one waits- message when god model is missing")
  eq(waitMsgs[0]!.asks, true, "waits- message for owner cause must have asks:true")
  eq(waitMsgs[0]!.about, n1.id, "waits- message for owner cause must have about = note id")

  const storeNeeds = openNeeds({ quests: [], messages: all("message"), projects: all("project"), users: all("user") })
  eq(storeNeeds.length, 1, "openNeeds should surface god waits-about as 1 unread need")
  eq(storeNeeds[0]!.kind, "unread", "god waits-about kind must be unread")

  // In-chat choices may be longer than push buttons. Never clip or silently change a choice.
  const run = { server: "s1", thread: "t1", link: "", model: "a/b", started: Date.now() }
  const nAsk = wish(p, { text: "Change logo", by: ownerUser.id })
  apply(p, [nAsk], {
    reply: "Which logo should we use?",
    asks: true,
    answers: ["  Lantern icon  ", "Owl icon with a very very long label over thirty characters", "x".repeat(101), "Third option"],
    notes: [{ id: nAsk.id.slice(-6), became: "answer" }],
  }, run)
  const mAskSaved = all("message").find(m => m.id === `reply-${nAsk.id}-${run.started}`)
  need(mAskSaved && mAskSaved.asks === true, "apply asks:true not saved")
  eq(mAskSaved!.answers?.length, 3, "apply keeps valid chat answers")
  eq(mAskSaved!.answers![0], "Lantern icon", "apply answer 1 trimmed")
  eq(mAskSaved!.answers![1], "Owl icon with a very very long label over thirty characters", "preserve the full chat label")
  eq(mAskSaved!.answers![2], "Third option", "apply must skip an overlong choice without clipping it")

  // Variation selectors do not change the visible bare answer. Check the saved reply,
  // including a bare answer that follows two otherwise usable choices.
  const plain = wish(p, { text: "Choose a logo", by: ownerUser.id })
  apply(p, [plain], {
    reply: "Which logo should we use?", asks: true,
    answers: ["Lantern icon", "Owl icon", "Yes\uFE0F"],
    notes: [{ id: plain.id.slice(-6), became: "answer" }],
  }, run)
  const saved = all("message").find(m => m.id === `reply-${plain.id}-${run.started}`)
  need(saved?.asks === true, "the question must still open in chat")
  eq(saved?.answers, undefined, "a visually bare Yes must suppress every notification button")

  const nNoAsk = wish(p, { text: "Status", by: ownerUser.id })
  apply(p, [nNoAsk], {
    reply: "All done. Shall I also tidy CSS?",
    asks: false,
    answers: ["Tidy CSS", "Leave CSS unchanged"],
    notes: [{ id: nNoAsk.id.slice(-6), became: "answer" }],
  }, { ...run, started: run.started + 1 })
  const mNoAskSaved = all("message").find(m => m.id === `reply-${nNoAsk.id}-${run.started + 1}`)
  need(mNoAskSaved && mNoAskSaved.asks === false && mNoAskSaved.answers === undefined, "apply asks:false must not save answers")
}

// 8. All quests of deploy/made-up.ts
{
  const got = openNeeds({
    quests: madeUpQuests,
    tasks: madeUpTasks,
    messages: [],
    projects: [madeUpProject],
    users,
  })
  const needByQuest = new Map(got.map(n => [n.quest!, n]))

  for (const q of madeUpQuests) {
    const qTasks = madeUpTasks.filter(t => t.quest === q.id)
    const s = say(q, qTasks, { ask: madeUpProject.push === "ask", live: !!madeUpProject.live, title: titleOf, now: NOW })
    const n = needByQuest.get(q.id)
    eq(!!n, needsYou(q), `made-up ${q.id}: openNeeds must agree with needsYou`)
    eq(s.needs, needsYou(q), `made-up ${q.id}: say().needs must agree with needsYou`)
    if (n) {
      checkNeedShape(n, `made-up ${q.id}`, madeUpProject.name)
      if (q.why && q.why.length >= 16) {
        need(!n.body.includes(q.why), `made-up ${q.id}: body leaked raw q.why`)
        need(!n.title.includes(q.why), `made-up ${q.id}: title leaked raw q.why`)
      }
    }
  }

  // Specific made-up checks: working_wants included with 2 answers; working_wants_none_free excluded
  const wNeed = needByQuest.get(byKey.working_wants!.id)
  need(wNeed && wNeed.kind === "model" && wNeed.answers.length === 2, "made-up working_wants must be a model need with 2 answers")
  eq(needByQuest.get(byKey.working_wants_none_free!.id), undefined, "made-up working_wants_none_free must not be a need")
}

console.log(`All needs checks passed (RULE exhaustive tables, ${Object.keys(RULE.event).length} quest events including recorded decisions, source scan, all 8 NeedKinds, keys, settling, gitWait, place, GOD, ${madeUpQuests.length} made-up quests).`)
