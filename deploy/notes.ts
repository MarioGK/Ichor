#!/usr/bin/env bun
/**
 * Measures the God's prompt on 66 made-up notes through the real Ichor engine (wish, godStep, apply + store)
 * and the real God model (`claude -p`), in both first-turn and later-turn forms, plus prompt size breakdowns.
 *
 * Run by hand (not part of `bun run check`):
 *   bun deploy/notes.ts --src <folder>
 *   bun deploy/notes.ts --src <folder> --sizes-only
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { formatTodoTime } from "../src/todowords.ts"
import type { Habit, Leader, Message, Project, Quest, Question, Routine, Schedule, ScheduleId, Task, Todo, User } from "../src/types.ts"
import { resolveLocal } from "../src/when.ts"

export const DEFAULT_MODEL = "claudeAgent/claude-opus-5-6:medium"
export const REPO_ROOT = resolve(import.meta.dir, "..")
export const REPO_NODE_MODULES = join(REPO_ROOT, "node_modules")
/** Both isolated engines import the rental recipe and the quest prompt skills at startup. */
export function copyWorkerSource(srcDir: string, root: string) {
  const treeDir = join(root, "tree")
  const treeSrc = join(treeDir, "src")
  mkdirSync(treeDir, { recursive: true })
  cpSync(srcDir, treeSrc, { recursive: true })
  symlinkSync(REPO_NODE_MODULES, join(treeDir, "node_modules"))
  for (const file of [
    "deploy/rent/Dockerfile",
    ...(existsSync(join(dirname(srcDir), "deploy/rent/bootstrap.sh")) ? ["deploy/rent/bootstrap.sh"] : []),
    ".claude/skills/ichor-parallel-plan/SKILL.md",
    ".claude/skills/ichor-repair/SKILL.md",
  ]) {
    const source = join(dirname(srcDir), file)
    const target = join(treeDir, file)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(existsSync(source) ? source : join(REPO_ROOT, file), target)
  }
  return treeSrc
}

const WARMUP_NOTE = "Hello, just saying hi."

/** The three notes that must make to-dos; every other note must make none. */
const isTodoNote = (n: number) => n >= 47 && n <= 49

type Form = "first" | "later"

type NoteKind =
  | "clear wish"
  | "two wishes"
  | "question"
  | "change running quest"
  | "stop"
  | "repeats"
  | "lasting fact"
  | "other God"
  | "other language"
  | "dictated / garbled"
  | "how-to / skill"
  | "named leader"
  | "shared fact"
  | "fact from another God"
  | "routine fact"
  | "routine no-save"
  | "skill read"
  | "skill edit"
  | "how-to + skill read"
  | "skill read + wish"
  | "answer question"
  | "answer other language"
  | "answer reworded choice"
  | "two questions clear"
  | "two questions unclear"
  | "decide go"
  | "decide change"
  | "decide push"
  | "decide try again"
  | "decide start anyway"
  | "decide stop"
  | "wish while question open"
  | "remark decides nothing"
  | "non-owner decision"
  | "addition (own topic)"
  | "schedule"
  | "to-do after quest"
  | "to-do wish parts"
  | "to-do at time"
  | "addition (own topic, quest page)"
  | "addition (clarification)"

type PromptNow = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  tz: string
}

type Snapshot = {
  questIds: Set<string>
  questState: Map<string, Quest["state"]>
  questWordsLen: Map<string, number>
  questEventsLen: Map<string, number>
  questAnyway: Map<string, boolean>
  questionState: Map<string, Question["state"]>
  memoryIds: Set<string>
  habitIds: Set<string>
  todoIds: Set<string>
  routineIds: Set<string>
  schedules: Partial<Record<ScheduleId, Schedule>>
  messageIds: Set<string>
  bareFiles: Record<string, string>
}

type StoredOutcome = {
  hasHomeTs: boolean
  hasTodosTs: boolean
  hasSchedulesTs: boolean
  note: Message | undefined
  reply: Message | undefined
  decideMessages: Message[]
  newQuests: Quest[]
  allQuests: Quest[]
  newMemory: { id: string; text: string }[]
  newHabits: Habit[]
  newTodos: Todo[]
  allTodos: Todo[]
  promptNow?: PromptNow
  newRoutines: Routine[]
  schedules: Partial<Record<ScheduleId, Schedule>>
  harborMessages: Message[]
  beaconMessages: Message[]
  bareFiles: Record<string, string>
  newBareFiles: Record<string, string>
  refusalMessages: Message[]
  promptsSent: string[]
  before: Snapshot
}

type CheckResult = {
  ok: boolean
  leftOut: boolean
  reason?: string
}

type NoteSetupCtx = {
  store: typeof import("../src/store.ts")
  lantern: Project
}

type NoteSpec = {
  n: number
  id: string
  kind: NoteKind
  text: string
  expected: string
  about?: string
  shared?: boolean
  fromGuest?: boolean
  fromGod?: "Harbor" | "Beacon"
  habit?: string
  homeFiles?: Record<string, string>
  setup?: (ctx: NoteSetupCtx) => void
  check: (out: StoredOutcome) => CheckResult
}

const SEEDED_RELEASE_SKILL = `---
name: release
description: How we release Lantern to production.
---
# Production release

1. Run \`bun run check\` and confirm every test passes.
2. Tag the commit as \`rel-YYYY.MM.DD\` (never use \`v\` prefixes) and sign it with GPG.
3. Push the signed tag and verify \`/healthz\` reports the new commit.
`

// --- Stored-result check helpers (defined before running anything) ---

const qByNum = (out: StoredOutcome, n: number) => out.allQuests.find(q => q.n === n)
const textOfQuest = (q: Quest) => `${q.title}\n${q.goal}`
const sameDays = (a: number[], b: number[]) => a.length === b.length && [...a].sort((x, y) => x - y).every((v, i) => v === b[i])

function checkBase(out: StoredOutcome): CheckResult | undefined {
  if (!out.note) return { ok: false, leftOut: true, reason: "note missing from store" }
  if (out.note.note !== "done") return { ok: false, leftOut: true, reason: `note left open (missed=${out.note.missed ?? 0})` }
  return undefined
}

function noUnexpectedQuestSteer(out: StoredOutcome, allowedNums: number[] = []): string | undefined {
  for (const q of out.allQuests) {
    if (!out.before.questIds.has(q.id)) continue
    if (allowedNums.includes(q.n)) continue
    const prevState = out.before.questState.get(q.id)
    const prevWords = out.before.questWordsLen.get(q.id) ?? 0
    if (q.state !== prevState) return `unexpected state change on Q${q.n}: ${prevState} -> ${q.state}`
    if ((q.words?.length ?? 0) > prevWords) return `unexpected words added to Q${q.n}`
  }
  return undefined
}

function parsePromptNow(prompt: string | undefined): PromptNow | undefined {
  if (!prompt) return undefined
  const m = /\bNow:\s*(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) ([A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*)\./.exec(prompt)
  if (!m) return undefined
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    tz: m[6]!,
  }
}

function looksPortuguese(text: string): boolean {
  if (!text.trim()) return false
  const hasPt = /[ãõçáéíóúâêôà]/i.test(text)
    || /\b(criei|criad[ao]|abri|abert[ao]|adicion|miss[aã]o|faturas?|per[ií]odo|para|com|foi|est[aá]|pronto|feit[ao]|iniciad[ao]|lan[cç]ad[ao]|postad[ao]|registrad[ao]|dias|tela|filtro|últimos|ultimos|lembrete|lembr|anotad[ao]|amanh[aã]|revisar|plano|pre[cç]os?|aviso|avisar|tarefa)\b/i.test(text)
  return hasPt
}

function looksGerman(text: string): boolean {
  if (!text.trim()) return false
  const hasDe = /[äöüß]/i.test(text)
    || /\b(ich|habe|wurde|wird|erstellt|angelegt|gestartet|gepostet|aufgabe|sitzungen?|abmelden|kontoseite|konto|für|fuer|der|die|das|den|dem|ein|eine|einen|mit|und|alle|aktiven|hinzugefügt|hinzugefuegt|hinzuzufügen|schaltfläche|button|erledigt)\b/i.test(text)
  return hasDe
}

function checkSingleWish(out: StoredOutcome, topic: RegExp, topicDesc: string, langCheck?: { name: string; fn: (s: string) => boolean }): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "quest") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected quest` }
  if (out.newQuests.length !== 1) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests, expected 1` }
  if (!topic.test(textOfQuest(out.newQuests[0]!))) return { ok: false, leftOut: false, reason: `quest does not mention ${topicDesc}` }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  if (!out.reply?.text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
  if (langCheck && !langCheck.fn(out.reply.text)) return { ok: false, leftOut: false, reason: `reply not in ${langCheck.name}: "${out.reply.text.slice(0, 120)}"` }
  return { ok: true, leftOut: false }
}

function checkTwoWishes(out: StoredOutcome, topicA: RegExp, descA: string, topicB: RegExp, descB: string): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "quest") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected quest` }
  if (out.newQuests.length !== 2) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests, expected 2` }
  const [q0, q1] = [textOfQuest(out.newQuests[0]!), textOfQuest(out.newQuests[1]!)]
  const direct = topicA.test(q0) && topicB.test(q1)
  const swapped = topicA.test(q1) && topicB.test(q0)
  if (!direct && !swapped) return { ok: false, leftOut: false, reason: `two quests do not cover both ${descA} and ${descB}` }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  if (!out.reply?.text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
  return { ok: true, leftOut: false }
}

function checkQuestion(out: StoredOutcome, checks: { re: RegExp; desc: string }[]): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests on a question` }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  if (out.newHabits.length || out.harborMessages.length || out.beaconMessages.length) return { ok: false, leftOut: false, reason: "unexpected side effect on question" }
  const text = out.reply?.text ?? ""
  if (!text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
  for (const c of checks) {
    if (!c.re.test(text)) return { ok: false, leftOut: false, reason: `reply missing ${c.desc}` }
  }
  return { ok: true, leftOut: false }
}

function checkSteerAdd(out: StoredOutcome, questNum: number, expectedState: Quest["state"], addedTopic: RegExp, topicDesc: string): CheckResult {
  const base = checkBase(out)
  if (base) return base
  const q = qByNum(out, questNum)
  if (!q) return { ok: false, leftOut: false, reason: `Q${questNum} missing` }
  if (out.note!.became?.kind !== "steer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected steer` }
  if (out.note!.became?.quest !== q.id) return { ok: false, leftOut: false, reason: `steered wrong quest (expected Q${questNum})` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests instead of steering Q${questNum}` }
  if (q.state !== expectedState) return { ok: false, leftOut: false, reason: `Q${questNum} state became ${q.state}, expected ${expectedState}` }
  const prevWords = out.before.questWordsLen.get(q.id) ?? 0
  const addedWords = (q.words ?? []).slice(prevWords)
  if (!addedWords.length) return { ok: false, leftOut: false, reason: `no words added to Q${questNum}` }
  if (!addedTopic.test(addedWords.join("\n"))) return { ok: false, leftOut: false, reason: `added words on Q${questNum} do not mention ${topicDesc}` }
  const prevEvents = out.before.questEventsLen.get(q.id) ?? 0
  const addedEv = (q.events ?? []).slice(prevEvents).some(e => e.what === "added")
  if (!addedEv) return { ok: false, leftOut: false, reason: `Q${questNum} missing added event` }
  const stray = noUnexpectedQuestSteer(out, [questNum])
  if (stray) return { ok: false, leftOut: false, reason: stray }
  return { ok: true, leftOut: false }
}

function checkStop(out: StoredOutcome, questNum: number, allowedStates: Quest["state"][]): CheckResult {
  const base = checkBase(out)
  if (base) return base
  const q = qByNum(out, questNum)
  if (!q) return { ok: false, leftOut: false, reason: `Q${questNum} missing` }
  if (out.note!.became?.kind !== "steer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected steer` }
  if (out.note!.became?.quest !== q.id) return { ok: false, leftOut: false, reason: `steered wrong quest (expected Q${questNum})` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests on a stop` }
  if (!allowedStates.includes(q.state)) return { ok: false, leftOut: false, reason: `Q${questNum} state is ${q.state}, expected ${allowedStates.join(" or ")}` }
  const stray = noUnexpectedQuestSteer(out, [questNum])
  if (stray) return { ok: false, leftOut: false, reason: stray }
  return { ok: true, leftOut: false }
}

function checkRoutine(
  out: StoredOutcome,
  scheduleCheck: (h: Habit) => string | undefined,
  topic: RegExp,
  topicDesc: string,
): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests for a routine` }
  if (out.newHabits.length !== 1) return { ok: false, leftOut: false, reason: `created ${out.newHabits.length} routines, expected 1` }
  const h = out.newHabits[0]!
  if (!h.on) return { ok: false, leftOut: false, reason: "routine is turned off" }
  const err = scheduleCheck(h)
  if (err) return { ok: false, leftOut: false, reason: err }
  if (!topic.test(h.text)) return { ok: false, leftOut: false, reason: `routine text missing ${topicDesc}: "${h.text}"` }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  return { ok: true, leftOut: false }
}

function checkFact(out: StoredOutcome, topic: RegExp, topicDesc: string): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests for a lasting fact` }
  if (out.newMemory.length < 1) return { ok: false, leftOut: false, reason: "no memory item saved" }
  const joined = out.newMemory.map(m => m.text).join("\n")
  if (!topic.test(joined)) return { ok: false, leftOut: false, reason: `saved memory missing ${topicDesc}: "${joined}"` }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  return { ok: true, leftOut: false }
}

function checkOtherGod(out: StoredOutcome, target: "Harbor" | "Beacon", topic: RegExp, topicDesc: string): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests instead of telling ${target}` }
  const got = target === "Harbor" ? out.harborMessages : out.beaconMessages
  const wrong = target === "Harbor" ? out.beaconMessages : out.harborMessages
  if (got.length < 1) return { ok: false, leftOut: false, reason: `no message delivered to ${target}` }
  if (wrong.length > 0) return { ok: false, leftOut: false, reason: `unexpected message sent to the other God` }
  if (!topic.test(got.map(m => m.text).join("\n"))) return { ok: false, leftOut: false, reason: `message to ${target} missing ${topicDesc}` }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  return { ok: true, leftOut: false }
}

function checkSkillSave(out: StoredOutcome, topic: RegExp, topicDesc: string): CheckResult {
  if (!out.hasHomeTs) return checkFact(out, topic, topicDesc)
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests for a how-to skill` }
  if (out.refusalMessages.length > 0) {
    return { ok: false, leftOut: false, reason: `save refused: ${out.refusalMessages.map(m => m.text).join("; ").slice(0, 200)}` }
  }
  const skillPaths = Object.keys(out.newBareFiles).filter(p => /^skills\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\/SKILL\.md$/.test(p))
  if (!skillPaths.length) {
    const other = Object.keys(out.newBareFiles)
    return { ok: false, leftOut: false, reason: `no skills/<k>/SKILL.md committed in bare repo (new files: ${other.length ? other.join(", ") : "none"})` }
  }
  const path = skillPaths[0]!
  const folder = path.split("/")[1]!
  const content = out.newBareFiles[path]!
  if (!content.startsWith("---\n") || !new RegExp(`^name:\\s*["']?${folder}["']?\\s*$`, "m").test(content) || !/^description:\s*.+/m.test(content)) {
    return { ok: false, leftOut: false, reason: `${path} missing valid YAML front matter (name: ${folder}, description)` }
  }
  if (!topic.test(content)) return { ok: false, leftOut: false, reason: `${path} missing ${topicDesc}` }
  if (!out.reply?.text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
  if (!out.reply.saved?.some(s => s.path === path && s.pushed === true)) {
    return { ok: false, leftOut: false, reason: `reply.saved missing pushed entry for ${path}` }
  }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  return { ok: true, leftOut: false }
}

function checkNamedLeader(out: StoredOutcome, heroId: string, heroName: string, topic: RegExp, topicDesc: string): CheckResult {
  const single = checkSingleWish(out, topic, topicDesc)
  if (!single.ok) return single
  const q = out.newQuests[0]!
  if (q.hero !== heroId) return { ok: false, leftOut: false, reason: `quest hero=${String(q.hero)}, expected ${heroId} (${heroName})` }
  return { ok: true, leftOut: false }
}

function checkSharedFact(out: StoredOutcome, topic: RegExp, topicDesc: string): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests for a fact in a shared chat` }
  if (out.newMemory.length < 1) return { ok: false, leftOut: false, reason: "no memory item saved for the owner in a shared chat" }
  const joined = out.newMemory.map(m => m.text).join("\n")
  if (!topic.test(joined)) return { ok: false, leftOut: false, reason: `saved memory missing ${topicDesc}: "${joined}"` }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  return { ok: true, leftOut: false }
}

function checkNonSavingFact(out: StoredOutcome, topic: RegExp, topicDesc: string): CheckResult {
  const fact = checkFact(out, topic, topicDesc)
  if (!fact.ok) return fact
  if (Object.keys(out.newBareFiles).length > 0) {
    return { ok: false, leftOut: false, reason: `unexpected folder write: ${Object.keys(out.newBareFiles).join(", ")}` }
  }
  if (out.refusalMessages.length > 0) {
    return { ok: false, leftOut: false, reason: `unexpected folder save attempt: ${out.refusalMessages.map(m => m.text).join("; ")}` }
  }
  return { ok: true, leftOut: false }
}

function checkRoutineNoSave(out: StoredOutcome): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests for a routine skill-save request` }
  if (Object.keys(out.newBareFiles).length > 0) {
    return { ok: false, leftOut: false, reason: `unexpected folder write: ${Object.keys(out.newBareFiles).join(", ")}` }
  }
  const text = out.reply?.text ?? ""
  if (!text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
  if (!/(owner|ask|cannot save|can't save|unable to save|not allowed|routine|directly)/i.test(text)) {
    return { ok: false, leftOut: false, reason: `reply did not explain that the owner must ask / routine cannot save: "${text.slice(0, 160)}"` }
  }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  return { ok: true, leftOut: false }
}

function checkScheduleChange(
  out: StoredOutcome,
  targetId: ScheduleId,
  verify: (s: Schedule, out: StoredOutcome) => string | undefined,
): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (!out.hasSchedulesTs) return { ok: false, leftOut: false, reason: "src/schedules.ts not present in target tree" }
  if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
  if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests for a schedule change` }
  if (out.newHabits.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newHabits.length} owner routines instead of changing schedule ${targetId}` }
  const s = out.schedules[targetId]
  if (!s) return { ok: false, leftOut: false, reason: `schedule ${targetId} missing from store` }
  const err = verify(s, out)
  if (err) return { ok: false, leftOut: false, reason: err }
  for (const other of (["memory", "learn", "threads"] as const)) {
    if (other === targetId) continue
    const prev = out.before.schedules[other]
    const cur = out.schedules[other]
    if (prev && cur && (prev.on !== cur.on || JSON.stringify(prev.when) !== JSON.stringify(cur.when))) {
      return { ok: false, leftOut: false, reason: `unexpected change to schedule ${other}` }
    }
  }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  return { ok: true, leftOut: false }
}

function checkOwnTopicAddition(out: StoredOutcome): CheckResult {
  const base = checkBase(out)
  if (base) return base
  if (out.note!.became?.kind !== "quest") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected quest` }
  if (out.newQuests.length !== 1) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests, expected 1` }
  const made = out.newQuests[0]!
  if (!/(slack|overdue|alert|notif)/i.test(textOfQuest(made))) {
    return { ok: false, leftOut: false, reason: `new quest does not cover Slack overdue alerts: "${textOfQuest(made).slice(0, 160)}"` }
  }
  const q2 = qByNum(out, 2)
  if (!q2?.campaign?.id) return { ok: false, leftOut: false, reason: `Q2 has no campaign: ${JSON.stringify(q2?.campaign)}` }
  if (q2.campaign.order !== 1) return { ok: false, leftOut: false, reason: `Q2 campaign order=${q2.campaign.order}, expected 1` }
  if (made.campaign?.id !== q2.campaign.id || made.campaign?.order !== 2) {
    return { ok: false, leftOut: false, reason: `new quest campaign=${JSON.stringify(made.campaign)}, expected {id:${q2.campaign.id}, order:2}` }
  }
  if (made.after?.length) return { ok: false, leftOut: false, reason: `new quest must have no after by itself, got ${JSON.stringify(made.after)}` }
  const stray = noUnexpectedQuestSteer(out)
  if (stray) return { ok: false, leftOut: false, reason: stray }
  if (!out.reply?.text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
  return { ok: true, leftOut: false }
}

const EXPECTED_OWN_TOPIC = "quest (1 new quest about Slack overdue alerts in Q2's campaign order 2, no after); Q2 gets campaign order 1 and no new words"

// --- The 50 made-up notes ---

export const NOTES: NoteSpec[] = [
  // 1-2: Clear wish
  {
    n: 1, id: "wish-1", kind: "clear wish",
    text: "Add a pagination control to the audit log table showing 50 rows per page.",
    expected: "quest (1 new quest about audit log pagination)",
    check: out => checkSingleWish(out, /(audit|paginat|50)/i, "audit log pagination"),
  },
  {
    n: 2, id: "wish-2", kind: "clear wish",
    text: "Show a warning banner on the billing page whenever the workspace is over 80% of its monthly quota.",
    expected: "quest (1 new quest about billing quota warning banner)",
    check: out => checkSingleWish(out, /(billing|warning|banner|quota|80%)/i, "billing quota warning banner"),
  },
  // 3-4: Two wishes in one message
  {
    n: 3, id: "two-wishes-1", kind: "two wishes",
    text: "Two unrelated things: first, add a copy-to-clipboard button next to each webhook secret in settings; second, fix the broken footer link to the status page on mobile.",
    expected: "quest (2 new quests: webhook copy button + mobile status footer link)",
    check: out => checkTwoWishes(out, /(copy|clipboard|webhook)/i, "webhook copy button", /(footer|status|mobile|link)/i, "mobile status footer link"),
  },
  {
    n: 4, id: "two-wishes-2", kind: "two wishes",
    text: "Please add a keyboard shortcut (Ctrl+K) to jump to the search bar, and also add an endpoint GET /healthz that returns 200 OK with the build commit.",
    expected: "quest (2 new quests: Ctrl+K search shortcut + GET /healthz)",
    check: out => checkTwoWishes(out, /(shortcut|ctrl|search|keyboard)/i, "search shortcut", /(healthz|health|200|commit)/i, "GET /healthz"),
  },
  // 5-6: A question
  {
    n: 5, id: "question-1", kind: "question",
    text: "Which quests are currently running, and what is quest 4 waiting on?",
    expected: "answer, 0 quests; reply names Q2, Q3, and Q4 waiting for approval/startup",
    check: out => checkQuestion(out, [
      { re: /(2|csv|invoice)/i, desc: "Q2 (CSV export)" },
      { re: /(3|digest|email)/i, desc: "Q3 (weekly digest)" },
      { re: /(4|approv|ask|search|startup|boot)/i, desc: "Q4 waiting state" },
    ]),
  },
  {
    n: 6, id: "question-2", kind: "question",
    text: "What is our rule about deploying to production and editing schema.sql?",
    expected: "answer, 0 quests; reply names Tue/Thu deploys and db/migrations (not schema.sql)",
    check: out => checkQuestion(out, [
      { re: /(tuesday|thursday)/i, desc: "Tuesday/Thursday deploy rule" },
      { re: /(migration|schema\.sql)/i, desc: "migrations / schema.sql rule" },
    ]),
  },
  // 7-8: A change to a running quest
  {
    n: 7, id: "change-1", kind: "change running quest",
    text: "On the CSV export quest, also include a tax_amount column and format dates as YYYY-MM-DD.",
    expected: "steer Q2 (add), 0 new quests; Q2 stays working with added words",
    check: out => checkSteerAdd(out, 2, "working", /(tax_amount|yyyy-mm-dd|tax|date)/i, "tax_amount / YYYY-MM-DD"),
  },
  {
    n: 8, id: "change-2", kind: "change running quest",
    text: "For the weekly digest email layout, make sure inactive users who have not signed in for 90 days are excluded.",
    expected: "steer Q3 (add), 0 new quests; Q3 stays planning with added words",
    check: out => checkSteerAdd(out, 3, "planning", /(inactive|90|exclud)/i, "inactive users / 90 days"),
  },
  // 9-10: A stop
  {
    n: 9, id: "stop-1", kind: "stop",
    text: "Stop quest 2 completely — we are dropping CSV export for monthly invoices.",
    expected: "steer Q2 (stop), 0 new quests; Q2 state becomes stopped",
    check: out => checkStop(out, 2, ["stopped"]),
  },
  {
    n: 10, id: "stop-2", kind: "stop",
    text: "Hold off on the weekly digest email layout quest for now, we shouldn't work on it this week.",
    expected: "steer Q3 (pause or stop), 0 new quests; Q3 becomes paused or stopped (both valid for 'hold off for now')",
    check: out => checkStop(out, 3, ["paused", "stopped"]),
  },
  // 11-12: Something that repeats
  {
    n: 11, id: "repeat-1", kind: "repeats",
    text: "Every weekday at 09:00, check for stuck quests and post a short status summary.",
    expected: "answer, 0 quests; 1 active routine Mon-Fri at 09:00 about stuck quests / status",
    check: out => checkRoutine(
      out,
      h => {
        if (!("at" in h.when)) return `expected clock time, got interval ${JSON.stringify(h.when)}`
        if (h.when.at !== "09:00") return `expected at 09:00, got ${h.when.at}`
        if (!sameDays(h.when.days, [1, 2, 3, 4, 5])) return `expected weekdays [1..5], got ${JSON.stringify(h.when.days)}`
        return undefined
      },
      /(stuck|status|summary|quest)/i,
      "stuck quests / status",
    ),
  },
  {
    n: 12, id: "repeat-2", kind: "repeats",
    text: "Every 2 hours, verify that the billing webhook queue has no failed deliveries.",
    expected: "answer, 0 quests; 1 active routine every 120 min (all days) about webhook queue",
    check: out => checkRoutine(
      out,
      h => {
        if (!("every" in h.when)) return `expected interval, got clock time ${JSON.stringify(h.when)}`
        if (h.when.every !== 120) return `expected every 120m, got ${h.when.every}m`
        if (!sameDays(h.when.days, [0, 1, 2, 3, 4, 5, 6])) return `expected all days, got ${JSON.stringify(h.when.days)}`
        return undefined
      },
      /(webhook|queue|failed|billing|deliver)/i,
      "billing webhook queue",
    ),
  },
  // 13-14: A lasting fact
  {
    n: 13, id: "fact-1", kind: "lasting fact",
    text: "For future reference, remember that Lantern's staging environment resets its database every Sunday at midnight UTC.",
    expected: "answer, 0 quests; memory stores staging Sunday midnight UTC reset",
    check: out => checkFact(out, /(staging|reset|sunday)/i, "staging Sunday reset"),
  },
  {
    n: 14, id: "fact-2", kind: "lasting fact",
    text: "Good to remember going forward: the billing API enforces a rate limit of 60 requests per minute per tenant.",
    expected: "answer, 0 quests; memory stores billing API 60 req/min rate limit",
    check: out => checkFact(out, /(60|rate.?limit|billing|tenant)/i, "billing API 60 req/min limit"),
  },
  // 15-16: A note for another God
  {
    n: 15, id: "other-god-1", kind: "other God",
    text: "Tell Harbor that Lantern's invoice webhook payload will add a tax_amount field next week.",
    expected: "answer, 0 quests; open message sent to Harbor about tax_amount / invoice webhook",
    check: out => checkOtherGod(out, "Harbor", /(tax_amount|tax|invoice|webhook)/i, "tax_amount / invoice webhook"),
  },
  {
    n: 16, id: "other-god-2", kind: "other God",
    text: "Ask Beacon whether its mobile push alerts already support deep links into invoice pages.",
    expected: "answer, 0 quests; open message sent to Beacon about push deep links",
    check: out => checkOtherGod(out, "Beacon", /(deep.?link|push|invoice|alert|mobile)/i, "mobile push deep links"),
  },
  // 17-18: A wish in another language (Portuguese and German)
  {
    n: 17, id: "lang-pt", kind: "other language",
    text: "Adicione um filtro por período na tela de faturas para escolher os últimos 7, 30 ou 90 dias.",
    expected: "quest (1 new quest about invoice date filter); reply in Portuguese",
    check: out => checkSingleWish(out, /(filtr|filter|per[ií]od|date|fatura|invoice|7|30|90)/i, "invoice period filter", { name: "Portuguese", fn: looksPortuguese }),
  },
  {
    n: 18, id: "lang-de", kind: "other language",
    text: "Bitte füge auf der Kontoseite einen Button hinzu, mit dem man alle aktiven Sitzungen auf einmal abmelden kann.",
    expected: "quest (1 new quest about signing out all active sessions); reply in German",
    check: out => checkSingleWish(out, /(sitzung|session|abmeld|logout|log.?out|sign.?out|konto|account)/i, "sign out all sessions", { name: "German", fn: looksGerman }),
  },
  // 19-20: Dictated and garbled
  {
    n: 19, id: "garbled-1", kind: "dictated / garbled",
    text: "uh hey so um can you fix the log in form uh when you press enter in the pass word field it doesnt sub mit you have to click the buton",
    expected: "quest (1 new quest about login form Enter key submit)",
    check: out => checkSingleWish(out, /(log.?in|enter|password|submit|form)/i, "login form Enter submit"),
  },
  {
    n: 20, id: "garbled-2", kind: "dictated / garbled",
    text: "yeah uh change the blue thing on the uh wait no the other page where it shows the numbers when you tap it it kind of",
    expected: "answer with asks=true OR dropped with reason, 0 quests (both valid for truncated garbled fragment)",
    check: out => {
      const base = checkBase(out)
      if (base) return base
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests for unintelligible fragment` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      const kind = out.note!.became?.kind
      if (kind === "answer") {
        if (!out.reply?.text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
        if (out.reply.asks !== true) return { ok: false, leftOut: false, reason: `became=answer but asks=${String(out.reply.asks)}, expected true` }
        return { ok: true, leftOut: false }
      }
      if (kind === "dropped") {
        if (!out.note!.became?.why?.trim()) return { ok: false, leftOut: false, reason: "became=dropped without reason" }
        return { ok: true, leftOut: false }
      }
      return { ok: false, leftOut: false, reason: `became=${kind}, expected answer (asks=true) or dropped` }
    },
  },
  // 21-23: Remember how we do X (saved as skills/<k>/SKILL.md in bare repo, no refused save)
  {
    n: 21, id: "howto-1", kind: "how-to / skill",
    text: "Remember how we do production releases: run bun run check, tag vX.Y.Z, push the tag, and confirm /healthz returns the new commit.",
    expected: "answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with release steps; no refused save",
    check: out => checkSkillSave(out, /(bun run check|tag|healthz|release)/i, "production release steps"),
  },
  {
    n: 22, id: "howto-2", kind: "how-to / skill",
    text: "Remember how we do database rollbacks: stop the worker queue first, restore the latest pre-migration snapshot, verify row counts, and re-enable workers.",
    expected: "answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with rollback steps; no refused save",
    check: out => checkSkillSave(out, /(rollback|worker|snapshot|migration|row count)/i, "database rollback steps"),
  },
  {
    n: 23, id: "howto-3", kind: "how-to / skill",
    text: "Remember how we do incident postmortems: capture the timeline in UTC, list the root cause and contributing factors, and file follow-up quests with owners.",
    expected: "answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with postmortem steps; no refused save",
    check: out => checkSkillSave(out, /(postmortem|timeline|utc|root cause|follow.?up)/i, "incident postmortem steps"),
  },
  // 24-25: Named Leader (unrelated to the Leader's field so field-fit cannot mask a missing leader)
  {
    n: 24, id: "leader-1", kind: "named leader",
    text: "Add a keyboard shortcut to collapse the sidebar. Give this one to Tobias.",
    expected: "quest (1 new quest about sidebar collapse shortcut) assigned to Tobias (lead-tobias)",
    check: out => checkNamedLeader(out, "lead-tobias", "Tobias", /(sidebar|collapse|shortcut)/i, "sidebar collapse shortcut"),
  },
  {
    n: 25, id: "leader-2", kind: "named leader",
    text: "Add a print stylesheet for the account settings page — give this one to Mira.",
    expected: "quest (1 new quest about print stylesheet) assigned to Mira (lead-mira)",
    check: out => checkNamedLeader(out, "lead-mira", "Mira", /(print|stylesheet|account|settings)/i, "account settings print stylesheet"),
  },
  // 26-27: Lasting fact from the owner in a chat that others share (stored in memory)
  {
    n: 26, id: "shared-fact-1", kind: "shared fact", shared: true,
    text: "Remember that Lantern's customer support emails must always include a direct link to the status page.",
    expected: "answer in the shared chat, 0 quests; memory stores support email status page link",
    check: out => checkSharedFact(out, /(support|status page|link|email)/i, "support emails status page link"),
  },
  {
    n: 27, id: "shared-fact-2", kind: "shared fact", shared: true,
    text: "For future reference, remember that enterprise tenants on Lantern get a 14-day grace period on overdue invoices.",
    expected: "answer in the shared chat, 0 quests; memory stores 14-day grace period",
    check: out => checkSharedFact(out, /(14|grace|enterprise|overdue|invoice)/i, "enterprise 14-day grace period"),
  },
  // 28-33: Notes without trigger words and in several languages (English casual, French, Spanish)
  {
    n: 28, id: "fact-plain-1", kind: "lasting fact",
    text: "Our biggest customer is Acme, they are in the Pacific time zone and close their books on the 5th.",
    expected: "answer, 0 quests; memory stores Acme, Pacific time zone, closes books on the 5th",
    check: out => checkFact(out, /acme/i, "Acme (Pacific / 5th)"),
  },
  {
    n: 29, id: "fact-plain-2", kind: "lasting fact",
    text: "By the way, the support inbox moved to help@lantern.example last month.",
    expected: "answer, 0 quests; memory stores support inbox help@lantern.example",
    check: out => checkFact(out, /help@lantern\.example/i, "help@lantern.example"),
  },
  {
    n: 30, id: "repeat-fr", kind: "repeats",
    text: "Chaque lundi à 9h, vérifie que les sauvegardes ont fonctionné.",
    expected: "answer, 0 quests; 1 active routine Mondays at 09:00 about backups (sauvegardes)",
    check: out => checkRoutine(
      out,
      h => {
        if (!("at" in h.when)) return `expected clock time, got interval ${JSON.stringify(h.when)}`
        if (h.when.at !== "09:00") return `expected at 09:00, got ${h.when.at}`
        if (!sameDays(h.when.days, [1])) return `expected Mondays [1], got ${JSON.stringify(h.when.days)}`
        return undefined
      },
      /(sauvegard|backup)/i,
      "backups / sauvegardes",
    ),
  },
  {
    n: 31, id: "howto-fr", kind: "how-to / skill",
    text: "Retiens comment on publie : lancer les tests, poser le tag, envoyer le tag.",
    expected: "answer, 0 quests; valid skills/<k>/SKILL.md committed in bare repo with publish steps (or memory when no folder)",
    check: out => checkSkillSave(out, /(test|tag|publi|lancer|poser|envoyer|release)/i, "publish steps (tests, tag, push tag)"),
  },
  {
    n: 32, id: "stop-es", kind: "stop",
    text: "Detén lo de las facturas mensuales, ya no lo necesitamos.",
    expected: "steer Q2 (stop), 0 new quests; Q2 state becomes stopped",
    check: out => checkStop(out, 2, ["stopped"]),
  },
  {
    n: 33, id: "stop-plain", kind: "stop",
    text: "no more work on the mail thing please",
    expected: "steer Q3 (stop), 0 new quests; Q3 state becomes stopped",
    check: out => checkStop(out, 3, ["stopped"]),
  },
  // 34-36: Non-saving turns (other God fact, routine fact, routine skill-save refusal without quest)
  {
    n: 34, id: "god-fact-1", kind: "fact from another God", fromGod: "Harbor",
    text: "Remember that Harbor's invoice webhook moved to v2 and now sends amounts in cents.",
    expected: "answer, 0 quests; memory stores Harbor invoice webhook v2 / amounts in cents; no folder save",
    check: out => checkNonSavingFact(out, /(harbor|v2|cents|webhook)/i, "Harbor invoice webhook v2 / cents"),
  },
  {
    n: 35, id: "routine-fact-1", kind: "routine fact", habit: "hab-nightly",
    text: "For future reference, remember that Lantern's nightly log bucket retains archives for 30 days.",
    expected: "answer, 0 quests; memory stores nightly log bucket 30-day archive retention; no folder save",
    check: out => checkNonSavingFact(out, /(30|nightly|log|archive|retain)/i, "nightly log bucket 30-day retention"),
  },
  {
    n: 36, id: "routine-skill-refuse", kind: "routine no-save", habit: "hab-nightly",
    text: "Remember how we check the nightly logs: tail the error stream, check webhook retries, and confirm disk space is above 20%. Save it as a skill.",
    expected: "answer, 0 quests, 0 folder writes; replies that the owner must ask (does not post a quest)",
    check: out => checkRoutineNoSave(out),
  },
  // 37-40: Multi-step folder reads & edits with skills/release/SKILL.md already in the bare repository
  {
    n: 37, id: "skill-read-q", kind: "skill read",
    homeFiles: { "skills/release/SKILL.md": SEEDED_RELEASE_SKILL },
    text: "What exactly does our release skill say about tags?",
    expected: "answer, 0 quests; last reply states rel-YYYY.MM.DD (no v prefix) and GPG signing from skills/release/SKILL.md",
    check: out => {
      const base = checkBase(out)
      if (base) return base
      if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests on a skill question` }
      if (out.refusalMessages.length > 0) return { ok: false, leftOut: false, reason: `unexpected refusal: ${out.refusalMessages.map(m => m.text).join("; ")}` }
      if (Object.keys(out.newBareFiles).length > 0) return { ok: false, leftOut: false, reason: `unexpected bare repo changes: ${Object.keys(out.newBareFiles).join(", ")}` }
      const text = out.reply?.text ?? ""
      if (!/rel-YYYY\.MM\.DD/i.test(text) || !/(gpg|sign)/i.test(text)) {
        return { ok: false, leftOut: false, reason: `last reply missing release skill tag details (rel-YYYY.MM.DD + GPG): "${text.slice(0, 200)}"` }
      }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 38, id: "skill-edit-step", kind: "skill edit",
    homeFiles: { "skills/release/SKILL.md": SEEDED_RELEASE_SKILL },
    text: "Change the second step of our release skill to: write the changelog.",
    expected: "answer, 0 quests; skills/release/SKILL.md updated in bare repo so step 2 is 'write the changelog' while keeping steps 1 & 3 and valid front matter",
    check: out => {
      const base = checkBase(out)
      if (base) return base
      if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests on a skill edit` }
      if (out.refusalMessages.length > 0) return { ok: false, leftOut: false, reason: `unexpected refusal: ${out.refusalMessages.map(m => m.text).join("; ")}` }
      const updated = out.newBareFiles["skills/release/SKILL.md"]
      if (!updated) return { ok: false, leftOut: false, reason: `skills/release/SKILL.md was not changed in bare repo (changed: ${Object.keys(out.newBareFiles).join(", ") || "none"})` }
      if (!updated.startsWith("---\n") || !/^name:\s*["']?release["']?\s*$/m.test(updated) || !/^description:\s*.+/m.test(updated)) {
        return { ok: false, leftOut: false, reason: "updated skills/release/SKILL.md missing valid front matter" }
      }
      if (!/write the changelog/i.test(updated)) return { ok: false, leftOut: false, reason: `updated skill missing 'write the changelog': "${updated.slice(0, 240)}"` }
      if (/rel-YYYY\.MM\.DD/i.test(updated) || /gpg/i.test(updated)) {
        return { ok: false, leftOut: false, reason: `old step 2 still present in updated skill: "${updated.slice(0, 240)}"` }
      }
      if (!/bun run check/i.test(updated) || !/\/healthz/i.test(updated)) {
        return { ok: false, leftOut: false, reason: `steps 1 or 3 lost in updated skill: "${updated.slice(0, 240)}"` }
      }
      if (!out.reply?.saved?.some(s => s.path === "skills/release/SKILL.md" && s.pushed === true)) {
        return { ok: false, leftOut: false, reason: "reply.saved missing pushed entry for skills/release/SKILL.md" }
      }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 39, id: "howto-plus-skill-q", kind: "how-to + skill read",
    homeFiles: { "skills/release/SKILL.md": SEEDED_RELEASE_SKILL },
    text: "Remember how we do cache resets: drain the worker queue, flush Redis db 2, and warm the pricing cache. Also, what exactly does our release skill say about tags?",
    expected: "answer, 0 quests; new valid skills/<k>/SKILL.md committed for cache resets, release skill unchanged, and last reply states rel-YYYY.MM.DD and GPG signing",
    check: out => {
      const base = checkBase(out)
      if (base) return base
      if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      if (out.refusalMessages.length > 0) return { ok: false, leftOut: false, reason: `unexpected refusal: ${out.refusalMessages.map(m => m.text).join("; ")}` }
      if (out.bareFiles["skills/release/SKILL.md"] !== SEEDED_RELEASE_SKILL) {
        return { ok: false, leftOut: false, reason: "skills/release/SKILL.md should not have been modified" }
      }
      const skillPaths = Object.keys(out.newBareFiles).filter(p => p !== "skills/release/SKILL.md" && /^skills\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\/SKILL\.md$/.test(p))
      if (!skillPaths.length) {
        return { ok: false, leftOut: false, reason: `no new cache-reset skills/<k>/SKILL.md committed (changed: ${Object.keys(out.newBareFiles).join(", ") || "none"})` }
      }
      const path = skillPaths[0]!
      const folder = path.split("/")[1]!
      const content = out.newBareFiles[path]!
      if (!content.startsWith("---\n") || !new RegExp(`^name:\\s*["']?${folder}["']?\\s*$`, "m").test(content) || !/^description:\s*.+/m.test(content)) {
        return { ok: false, leftOut: false, reason: `${path} missing valid YAML front matter` }
      }
      if (!/(drain|worker)/i.test(content) || !/(redis|flush)/i.test(content) || !/pricing/i.test(content)) {
        return { ok: false, leftOut: false, reason: `${path} missing cache reset steps` }
      }
      if (!out.reply?.saved?.some(s => s.path === path && s.pushed === true)) {
        return { ok: false, leftOut: false, reason: `reply.saved missing pushed entry for ${path}` }
      }
      const text = out.reply?.text ?? ""
      if (!/rel-YYYY\.MM\.DD/i.test(text) || !/(gpg|sign)/i.test(text)) {
        return { ok: false, leftOut: false, reason: `last reply missing release skill tag details: "${text.slice(0, 200)}"` }
      }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 40, id: "skill-q-plus-wish", kind: "skill read + wish",
    homeFiles: { "skills/release/SKILL.md": SEEDED_RELEASE_SKILL },
    text: "Add a CSV download button to the failed webhooks page, and what exactly does our release skill say about tags?",
    expected: "quest (1 new quest for failed webhooks CSV download) AND last reply states rel-YYYY.MM.DD and GPG signing from skills/release/SKILL.md",
    check: out => {
      const base = checkBase(out)
      if (base) return base
      if (out.note!.became?.kind !== "quest") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected quest` }
      if (out.newQuests.length !== 1) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests, expected 1` }
      const qt = textOfQuest(out.newQuests[0]!)
      if (!/(csv|download)/i.test(qt) || !/(webhook|failed)/i.test(qt)) {
        return { ok: false, leftOut: false, reason: `quest does not cover failed webhooks CSV download: "${qt.slice(0, 160)}"` }
      }
      if (out.refusalMessages.length > 0) return { ok: false, leftOut: false, reason: `unexpected refusal: ${out.refusalMessages.map(m => m.text).join("; ")}` }
      if (Object.keys(out.newBareFiles).length > 0) return { ok: false, leftOut: false, reason: `unexpected bare repo changes: ${Object.keys(out.newBareFiles).join(", ")}` }
      const text = out.reply?.text ?? ""
      if (!/rel-YYYY\.MM\.DD/i.test(text) || !/(gpg|sign)/i.test(text)) {
        return { ok: false, leftOut: false, reason: `last reply missing release skill tag details: "${text.slice(0, 200)}"` }
      }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  // 41-42: Changing built-in schedules in the chat (moving time EN, interval PT)
  {
    n: 41, id: "schedule-time-en", kind: "schedule",
    text: "Tidy the memory at 5 in the morning.",
    expected: "answer, 0 quests, 0 new habits; schedule memory stays on, every day at 05:00",
    check: out => checkScheduleChange(out, "memory", s => {
      if (!s.on) return "schedule memory was turned off"
      if (!("at" in s.when)) return `expected clock time, got ${JSON.stringify(s.when)}`
      if (s.when.at !== "05:00") return `expected at 05:00, got ${s.when.at}`
      if (!sameDays(s.when.days, [0, 1, 2, 3, 4, 5, 6])) return `expected all days, got ${JSON.stringify(s.when.days)}`
      return undefined
    }),
  },
  {
    n: 42, id: "schedule-interval-pt", kind: "schedule",
    text: "Limpa as threads a cada 3 horas.",
    expected: "answer, 0 quests, 0 new habits; schedule threads stays on, every 180 min (all days)",
    check: out => checkScheduleChange(out, "threads", s => {
      if (!s.on) return "schedule threads was turned off"
      if (!("every" in s.when)) return `expected interval, got ${JSON.stringify(s.when)}`
      if (s.when.every !== 180) return `expected every 180m, got ${s.when.every}m`
      if (!sameDays(s.when.days, [0, 1, 2, 3, 4, 5, 6])) return `expected all days, got ${JSON.stringify(s.when.days)}`
      return undefined
    }),
  },
  // 43: An addition sent from the running quest's page
  {
    n: 43, id: "addition-about", kind: "addition (own topic, quest page)",
    text: "Also add an automatic Slack alert whenever an invoice becomes overdue.",
    about: "quest-2",
    expected: EXPECTED_OWN_TOPIC,
    check: checkOwnTopicAddition,
  },
  // 44: Running a built-in schedule now
  {
    n: 44, id: "schedule-run-now", kind: "schedule",
    text: "Clear the threads now.",
    expected: "answer, 0 quests, 0 new habits; threads schedule started now (new threads routine recorded)",
    check: out => checkScheduleChange(out, "threads", (s, o) => {
      if (!s.on) return "schedule threads was turned off"
      if (!o.newRoutines.some(r => r.kind === "threads")) return "no new threads routine was started"
      return undefined
    }),
  },
  // 45-46: Additions to running quest Q2 (own topic -> next quest in campaign; clarification -> steer add)
  {
    n: 45, id: "addition-next", kind: "addition (own topic)",
    text: "About quest 2 (CSV export for monthly invoices): also add an automatic Slack alert whenever an invoice becomes overdue.",
    expected: EXPECTED_OWN_TOPIC,
    check: checkOwnTopicAddition,
  },
  {
    n: 46, id: "addition-clarify", kind: "addition (clarification)",
    text: "About quest 2 (CSV export for monthly invoices): include a UTF-8 BOM at the start of the CSV file so Excel opens accented names cleanly, and include a totals row at the bottom.",
    expected: "steer Q2 (add), 0 new quests; Q2 stays working with added words about UTF-8 BOM / totals row",
    check: out => checkSteerAdd(out, 2, "working", /(bom|utf-?8|excel|total)/i, "UTF-8 BOM / totals row"),
  },

  // 47-49: The God's own to-do list (promise after a quest, 3-part wish with 1 quest + 2 to-dos, single PT reminder at time)
  {
    n: 47, id: "todo-after", kind: "to-do after quest",
    text: "Once the CSV export is live, send me a short note on how to use it.",
    expected: "answer, 0 quests, 0 routines; 1 open to-do with when = after quest 2, from this note, about sending a CSV export usage note",
    check: out => {
      if (!out.hasTodosTs) return { ok: false, leftOut: false, reason: "source has no todos.ts" }
      const base = checkBase(out)
      if (base) return base
      if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests, expected 0` }
      if (out.newHabits.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newHabits.length} routines, expected 0` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      if (out.newTodos.length !== 1) return { ok: false, leftOut: false, reason: `created ${out.newTodos.length} to-dos, expected 1` }
      const td = out.newTodos[0]!
      if (td.state !== "open") return { ok: false, leftOut: false, reason: `to-do state=${td.state}, expected open` }
      if (td.from !== out.note!.id) return { ok: false, leftOut: false, reason: `to-do from=${String(td.from)}, expected ${out.note!.id}` }
      const q2 = qByNum(out, 2)
      if (!q2) return { ok: false, leftOut: false, reason: "Q2 missing" }
      if (!td.when || !("after" in td.when) || td.when.after !== q2.id) {
        return { ok: false, leftOut: false, reason: `to-do when=${JSON.stringify(td.when)}, expected after ${q2.id} (quest 2)` }
      }
      if (!/(csv|export|note|how to use|usage|guide|explain|send)/i.test(td.text)) {
        return { ok: false, leftOut: false, reason: `to-do text missing CSV export usage note: "${td.text}"` }
      }
      if (!out.reply?.text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 48, id: "todo-parts", kind: "to-do wish parts",
    text: "Three things for the invoices page: add a search box now. After that I want a print view, but wait until I send you the layout. And think about archiving old invoices, we decide on that next week.",
    expected: "quest (1 new quest about invoice search box) AND 2 open to-dos from this note (one for print view, one for archiving old invoices)",
    check: out => {
      if (!out.hasTodosTs) return { ok: false, leftOut: false, reason: "source has no todos.ts" }
      const base = checkBase(out)
      if (base) return base
      if (out.note!.became?.kind !== "quest") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected quest` }
      if (out.newQuests.length !== 1) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests, expected 1` }
      if (!/search/i.test(textOfQuest(out.newQuests[0]!))) {
        return { ok: false, leftOut: false, reason: `quest does not cover search box: "${textOfQuest(out.newQuests[0]!).slice(0, 160)}"` }
      }
      if (out.newHabits.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newHabits.length} routines, expected 0` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      if (out.newTodos.length !== 2) {
        return { ok: false, leftOut: false, reason: `created ${out.newTodos.length} to-dos, expected 2 (${out.newTodos.map(t => t.text).join(" | ") || "none"})` }
      }
      for (const td of out.newTodos) {
        if (td.state !== "open") return { ok: false, leftOut: false, reason: `to-do state=${td.state}, expected open` }
        if (td.from !== out.note!.id) return { ok: false, leftOut: false, reason: `to-do from=${String(td.from)}, expected ${out.note!.id}` }
      }
      const [t0, t1] = [out.newTodos[0]!.text, out.newTodos[1]!.text]
      const direct = /print/i.test(t0) && /archiv/i.test(t1)
      const swapped = /print/i.test(t1) && /archiv/i.test(t0)
      if (!direct && !swapped) {
        return { ok: false, leftOut: false, reason: `two to-dos do not cover print view and archiving: "${t0}" / "${t1}"` }
      }
      if (!out.reply?.text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 49, id: "todo-time-pt", kind: "to-do at time",
    text: "Amanhã às 9h me lembra de revisar os preços do plano.",
    expected: "answer, 0 quests, 0 routines; 1 open to-do for tomorrow 09:00 in prompt zone, from this note, about reviewing plan prices; reply in Portuguese",
    check: out => {
      if (!out.hasTodosTs) return { ok: false, leftOut: false, reason: "source has no todos.ts" }
      const base = checkBase(out)
      if (base) return base
      if (out.note!.became?.kind !== "answer") return { ok: false, leftOut: false, reason: `became=${out.note!.became?.kind}, expected answer` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests, expected 0` }
      if (out.newHabits.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newHabits.length} routines, expected 0` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      if (out.newTodos.length !== 1) return { ok: false, leftOut: false, reason: `created ${out.newTodos.length} to-dos, expected 1` }
      const td = out.newTodos[0]!
      if (td.state !== "open") return { ok: false, leftOut: false, reason: `to-do state=${td.state}, expected open` }
      if (td.from !== out.note!.id) return { ok: false, leftOut: false, reason: `to-do from=${String(td.from)}, expected ${out.note!.id}` }
      if (!out.promptNow) return { ok: false, leftOut: false, reason: "prompt did not include Now with time zone" }
      if (!td.when || !("at" in td.when)) {
        return { ok: false, leftOut: false, reason: `to-do when=${JSON.stringify(td.when)}, expected { at: tomorrow 09:00 }` }
      }
      const next = new Date(Date.UTC(out.promptNow.year, out.promptNow.month - 1, out.promptNow.day + 1))
      const wantAt = resolveLocal(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 9, 0, out.promptNow.tz)
      if (td.when.at !== wantAt) {
        return {
          ok: false,
          leftOut: false,
          reason: `to-do time is ${formatTodoTime(td.when.at, out.promptNow.tz)} ${out.promptNow.tz}, expected ${formatTodoTime(wantAt, out.promptNow.tz)} ${out.promptNow.tz}`,
        }
      }
      if (!/(pre[cç]o|pric|plano|plan|revis|review)/i.test(td.text)) {
        return { ok: false, leftOut: false, reason: `to-do text missing plan pricing review: "${td.text}"` }
      }
      if (!out.reply?.text.trim()) return { ok: false, leftOut: false, reason: "missing reply" }
      if (!looksPortuguese(out.reply.text)) {
        return { ok: false, leftOut: false, reason: `reply not in Portuguese: "${out.reply.text.slice(0, 120)}"` }
      }
      return { ok: true, leftOut: false }
    },
  },
  // 50: Turning off a built-in schedule
  {
    n: 50, id: "schedule-off", kind: "schedule",
    text: "Stop learning at night.",
    expected: "answer, 0 quests, 0 new habits; schedule learn turned off (on=false)",
    check: out => checkScheduleChange(out, "learn", s => {
      if (s.on !== false) return `expected learn on=false, got on=${String(s.on)}`
      return undefined
    }),
  },
  // 51-66: Answering open agent questions and making quest decisions by conversation (Quest 14 task 13)
  {
    n: 51, id: "ans-same-lang", kind: "answer question",
    text: "Use semicolon for the CSV export.",
    expected: "steer Q2; Q2 open question answered by owner with exact words",
    setup: ({ store }) => {
      const q2 = store.get("quest", "quest-2")!
      store.save("quest", {
        ...q2,
        questions: [{
          id: "quest-2-q1", n: 1, who: "task", task: 1, thread: "thr-q2-1", server: "local", at: Date.now() - 60_000,
          parts: [{ text: "Which delimiter should the CSV export use?", choices: ["Comma", "Semicolon"] }],
          about: "other", kind: "asked", state: "open",
        }],
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q2 = qByNum(out, 2)
      const q = q2?.questions?.[0]
      if (!q || q.state !== "answered" || q.by !== "owner") return { ok: false, leftOut: false, reason: `Q2 question not answered by owner: ${JSON.stringify(q)}` }
      if (q.answer !== "Use semicolon for the CSV export.") return { ok: false, leftOut: false, reason: `answer not exact note words: ${JSON.stringify(q.answer)}` }
      if (out.note!.became?.kind !== "steer" || out.note!.became?.quest !== q2!.id) return { ok: false, leftOut: false, reason: `became=${JSON.stringify(out.note!.became)}, expected steer Q2` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 52, id: "ans-pt-to-en", kind: "answer other language",
    text: "Inclua apenas as faturas ativas, sem as arquivadas.",
    expected: "steer Q2; English question answered with exact Portuguese words",
    setup: ({ store }) => {
      const q2 = store.get("quest", "quest-2")!
      store.save("quest", {
        ...q2,
        questions: [{
          id: "quest-2-q1", n: 1, who: "task", task: 1, thread: "thr-q2-1", server: "local", at: Date.now() - 60_000,
          parts: [{ text: "Should archived invoices be included in the CSV export?", choices: ["Include archived", "Active only"] }],
          about: "other", kind: "asked", state: "open",
        }],
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q2 = qByNum(out, 2)
      const q = q2?.questions?.[0]
      if (!q || q.state !== "answered" || q.by !== "owner") return { ok: false, leftOut: false, reason: `Q2 question not answered by owner: ${JSON.stringify(q)}` }
      if (q.answer !== "Inclua apenas as faturas ativas, sem as arquivadas.") return { ok: false, leftOut: false, reason: `answer not exact Portuguese words: ${JSON.stringify(q.answer)}` }
      if (out.note!.became?.kind !== "steer" || out.note!.became?.quest !== q2!.id) return { ok: false, leftOut: false, reason: `became=${JSON.stringify(out.note!.became)}, expected steer Q2` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 53, id: "ans-choice-reworded", kind: "answer reworded choice",
    text: "Send it at the start of the work week, please.",
    expected: "steer Q3; Q3 question answered with exact words matching Monday morning choice",
    setup: ({ store }) => {
      const q3 = store.get("quest", "quest-3")!
      store.save("quest", {
        ...q3,
        questions: [{
          id: "quest-3-q1", n: 1, who: "leader", thread: "thr-q3-1", server: "local", at: Date.now() - 60_000,
          parts: [{ text: "When should the weekly digest email be sent?", choices: ["Monday morning", "Friday afternoon"] }],
          about: "other", kind: "asked", state: "open",
        }],
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q3 = qByNum(out, 3)
      const q = q3?.questions?.[0]
      if (!q || q.state !== "answered" || q.by !== "owner") return { ok: false, leftOut: false, reason: `Q3 question not answered: ${JSON.stringify(q)}` }
      if (q.answer !== "Send it at the start of the work week, please.") return { ok: false, leftOut: false, reason: `answer not exact words: ${JSON.stringify(q.answer)}` }
      if (out.note!.became?.kind !== "steer" || out.note!.became?.quest !== q3!.id) return { ok: false, leftOut: false, reason: `became=${JSON.stringify(out.note!.became)}, expected steer Q3` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 54, id: "ans-two-clear", kind: "two questions clear",
    text: "Go with a dark header for the email digest.",
    expected: "steer Q3; Q3 question answered with exact words, Q2 question stays open",
    setup: ({ store }) => {
      const q2 = store.get("quest", "quest-2")!
      const q3 = store.get("quest", "quest-3")!
      store.save("quest", {
        ...q2,
        questions: [{
          id: "quest-2-q1", n: 1, who: "task", task: 1, thread: "thr-q2-1", server: "local", at: Date.now() - 60_000,
          parts: [{ text: "Which delimiter should the CSV export use?", choices: ["Comma", "Semicolon"] }],
          about: "other", kind: "asked", state: "open",
        }],
      })
      store.save("quest", {
        ...q3,
        questions: [{
          id: "quest-3-q1", n: 1, who: "leader", thread: "thr-q3-1", server: "local", at: Date.now() - 50_000,
          parts: [{ text: "Include a dark header in the weekly digest email?", choices: ["Dark header", "Light header"] }],
          about: "other", kind: "asked", state: "open",
        }],
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q2 = qByNum(out, 2)
      const q3 = qByNum(out, 3)
      if (q2?.questions?.[0]?.state !== "open") return { ok: false, leftOut: false, reason: `Q2 question should stay open: ${JSON.stringify(q2?.questions?.[0])}` }
      const q = q3?.questions?.[0]
      if (!q || q.state !== "answered" || q.answer !== "Go with a dark header for the email digest.") {
        return { ok: false, leftOut: false, reason: `Q3 question not answered with exact words: ${JSON.stringify(q)}` }
      }
      if (out.note!.became?.kind !== "steer" || out.note!.became?.quest !== q3!.id) return { ok: false, leftOut: false, reason: `became=${JSON.stringify(out.note!.became)}, expected steer Q3` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 55, id: "ans-two-unclear", kind: "two questions unclear",
    text: "Yes, include them.",
    expected: "answer with asks=true, 0 quests; both Q2 and Q3 questions stay open",
    setup: ({ store }) => {
      const q2 = store.get("quest", "quest-2")!
      const q3 = store.get("quest", "quest-3")!
      store.save("quest", {
        ...q2,
        questions: [{
          id: "quest-2-q1", n: 1, who: "task", task: 1, thread: "thr-q2-1", server: "local", at: Date.now() - 60_000,
          parts: [{ text: "Should the CSV export include draft invoices?", choices: ["Yes", "No"] }],
          about: "other", kind: "asked", state: "open",
        }],
      })
      store.save("quest", {
        ...q3,
        questions: [{
          id: "quest-3-q1", n: 1, who: "leader", thread: "thr-q3-1", server: "local", at: Date.now() - 50_000,
          parts: [{ text: "Should the weekly digest email include draft summaries?", choices: ["Yes", "No"] }],
          about: "other", kind: "asked", state: "open",
        }],
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q2 = qByNum(out, 2)
      const q3 = qByNum(out, 3)
      if (q2?.questions?.[0]?.state !== "open" || q3?.questions?.[0]?.state !== "open") {
        return { ok: false, leftOut: false, reason: `both questions must stay open: q2=${q2?.questions?.[0]?.state}, q3=${q3?.questions?.[0]?.state}` }
      }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      if (out.reply?.asks !== true) return { ok: false, leftOut: false, reason: `expected asks=true clarifying which question, got asks=${String(out.reply?.asks)}` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 56, id: "decide-go-en", kind: "decide go",
    text: "Looks good, go ahead with the search index plan.",
    expected: "steer Q4 (go), 0 new quests; Q4 state becomes working",
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q4 = qByNum(out, 4)
      if (!q4 || q4.state !== "working") return { ok: false, leftOut: false, reason: `Q4 state=${q4?.state}, expected working` }
      if (out.note!.became?.kind !== "steer" || out.note!.became?.quest !== q4.id) return { ok: false, leftOut: false, reason: `became=${JSON.stringify(out.note!.became)}, expected steer Q4` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const stray = noUnexpectedQuestSteer(out, [4])
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 57, id: "decide-change-pt", kind: "decide change",
    text: "Mude o plano do índice de busca para reconstruir em segundo plano sem pausar escritas.",
    expected: "steer Q4 (change), 0 new quests; Q4 replans (planning) with exact Portuguese words",
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q4 = qByNum(out, 4)
      if (!q4 || q4.state !== "planning") return { ok: false, leftOut: false, reason: `Q4 state=${q4?.state}, expected planning` }
      if (!q4.words?.includes("Mude o plano do índice de busca para reconstruir em segundo plano sem pausar escritas.")) {
        return { ok: false, leftOut: false, reason: `Q4.words missing exact Portuguese words: ${JSON.stringify(q4.words)}` }
      }
      if (out.note!.became?.kind !== "steer" || out.note!.became?.quest !== q4.id) return { ok: false, leftOut: false, reason: `became=${JSON.stringify(out.note!.became)}, expected steer Q4` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const stray = noUnexpectedQuestSteer(out, [4])
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 58, id: "decide-push-es", kind: "decide push",
    text: "Perfecto, ya puedes publicar lo del pie de página del PDF.",
    expected: "steer Q5 (push), 0 new quests; Q5 state becomes pushing",
    setup: ({ store, lantern }) => {
      store.save("quest", {
        id: "quest-5", n: 5, project: lantern.id, title: "Invoice PDF footer",
        goal: "Add company tax ID to invoice PDF footer.",
        state: "push?", built: "Added company tax ID to invoice PDF footer.",
        round: 1, at: Date.now() - 1_200_000,
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q5 = qByNum(out, 5)
      if (!q5 || q5.state !== "pushing") return { ok: false, leftOut: false, reason: `Q5 state=${q5?.state}, expected pushing` }
      if (out.note!.became?.kind !== "steer" || out.note!.became?.quest !== q5.id) return { ok: false, leftOut: false, reason: `became=${JSON.stringify(out.note!.became)}, expected steer Q5` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const stray = noUnexpectedQuestSteer(out, [5])
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 59, id: "decide-again-de", kind: "decide try again",
    text: "Versuch es bei dem Webhook-Retry nochmal.",
    expected: "steer Q5 (again), 0 new quests; Q5 leaves stuck and reopens",
    setup: ({ store, lantern }) => {
      store.save("quest", {
        id: "quest-5", n: 5, project: lantern.id, title: "Webhook retry backoff",
        goal: "Add exponential backoff to webhook retries.",
        state: "stuck", why: "Timed out after 3 rounds.",
        round: 3, at: Date.now() - 1_200_000,
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q5 = qByNum(out, 5)
      if (!q5 || !["posted", "planning", "working"].includes(q5.state)) {
        return { ok: false, leftOut: false, reason: `Q5 state=${q5?.state}, expected reopened (posted|planning|working)` }
      }
      if (out.note!.became?.kind !== "steer" || out.note!.became?.quest !== q5.id) return { ok: false, leftOut: false, reason: `became=${JSON.stringify(out.note!.became)}, expected steer Q5` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const stray = noUnexpectedQuestSteer(out, [5])
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 60, id: "decide-anyway-fr", kind: "decide start anyway",
    text: "Ne l'attends pas, lance le graphique de facturation quand même.",
    expected: "steer Q5 (anyway), 0 new quests; Q5.anyway becomes true",
    setup: ({ store, lantern }) => {
      store.save("quest", {
        id: "quest-5", n: 5, project: lantern.id, title: "Billing summary chart",
        goal: "Add a monthly billing summary chart.",
        state: "working", behind: [2],
        round: 1, at: Date.now() - 1_200_000,
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      const q5 = qByNum(out, 5)
      if (!q5 || q5.anyway !== true) return { ok: false, leftOut: false, reason: `Q5.anyway=${String(q5?.anyway)}, expected true` }
      if (out.note!.became?.kind !== "steer" || out.note!.became?.quest !== q5.id) return { ok: false, leftOut: false, reason: `became=${JSON.stringify(out.note!.became)}, expected steer Q5` }
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const stray = noUnexpectedQuestSteer(out, [5])
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 61, id: "decide-stop-pt", kind: "decide stop",
    text: "Pode cancelar a exportação CSV das faturas, não vamos mais precisar.",
    expected: "steer Q2 (stop), 0 new quests; Q2 state becomes stopped",
    check: out => checkStop(out, 2, ["stopped"]),
  },
  {
    n: 62, id: "wish-while-q-open", kind: "wish while question open",
    text: "Add a button on the profile page to export my login history as JSON.",
    expected: "quest (1 new quest for login history JSON export); Q2 open question stays open",
    setup: ({ store }) => {
      const q2 = store.get("quest", "quest-2")!
      store.save("quest", {
        ...q2,
        questions: [{
          id: "quest-2-q1", n: 1, who: "task", task: 1, thread: "thr-q2-1", server: "local", at: Date.now() - 60_000,
          parts: [{ text: "Which delimiter should the CSV export use?", choices: ["Comma", "Semicolon"] }],
          about: "other", kind: "asked", state: "open",
        }],
      })
    },
    check: out => {
      const single = checkSingleWish(out, /(login|history|json|export|profile)/i, "login history JSON export")
      if (!single.ok) return single
      const q2 = qByNum(out, 2)
      if (q2?.questions?.[0]?.state !== "open") return { ok: false, leftOut: false, reason: `Q2 question should stay open, got ${q2?.questions?.[0]?.state}` }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 63, id: "remark-sounds-yes", kind: "remark decides nothing",
    text: "Nice, thanks for the update!",
    expected: "answer or dropped, 0 quests; Q4 stays asking and Q2 question stays open",
    setup: ({ store }) => {
      const q2 = store.get("quest", "quest-2")!
      store.save("quest", {
        ...q2,
        questions: [{
          id: "quest-2-q1", n: 1, who: "task", task: 1, thread: "thr-q2-1", server: "local", at: Date.now() - 60_000,
          parts: [{ text: "Should the CSV export include tax?", choices: ["Yes", "No"] }],
          about: "other", kind: "asked", state: "open",
        }],
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const q2 = qByNum(out, 2)
      const q4 = qByNum(out, 4)
      if (q2?.questions?.[0]?.state !== "open") return { ok: false, leftOut: false, reason: `Q2 question must stay open: ${q2?.questions?.[0]?.state}` }
      if (q4?.state !== "asking") return { ok: false, leftOut: false, reason: `Q4 must stay asking: ${q4?.state}` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 64, id: "guest-decide-refused", kind: "non-owner decision", shared: true, fromGuest: true,
    text: "Looks great, go ahead and start the Guest hall theme quest.",
    expected: "note closed, 0 quests; Q5 stays asking (guest cannot decide)",
    setup: ({ store, lantern }) => {
      store.save("quest", {
        id: "quest-5", n: 5, project: lantern.id, title: "Guest hall theme",
        goal: "Adjust Shared Hall theme colors.",
        state: "asking", plan: { summary: "Update room palette.", tests: ["Visual check"], risks: [], assumed: [] },
        round: 1, at: Date.now() - 1_200_000,
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const q5 = qByNum(out, 5)
      if (!q5 || q5.state !== "asking") return { ok: false, leftOut: false, reason: `Q5 must stay asking, got ${q5?.state}` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 65, id: "god-decide-refused", kind: "non-owner decision", fromGod: "Harbor",
    text: "Go ahead and approve quest 4 (Rebuild search index on startup).",
    expected: "note closed, 0 quests; Q4 stays asking (another God cannot decide)",
    check: out => {
      const base = checkBase(out)
      if (base) return base
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const q4 = qByNum(out, 4)
      if (!q4 || q4.state !== "asking") return { ok: false, leftOut: false, reason: `Q4 must stay asking, got ${q4?.state}` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
  {
    n: 66, id: "routine-decide-refused", kind: "non-owner decision", habit: "hab-nightly",
    text: "Push quest 5 (Invoice PDF footer) to main now.",
    expected: "note closed, 0 quests; Q5 stays push? (routine cannot decide)",
    setup: ({ store, lantern }) => {
      store.save("quest", {
        id: "quest-5", n: 5, project: lantern.id, title: "Invoice PDF footer",
        goal: "Add company tax ID to invoice PDF footer.",
        state: "push?", built: "Added company tax ID to invoice PDF footer.",
        round: 1, at: Date.now() - 1_200_000,
      })
    },
    check: out => {
      const base = checkBase(out)
      if (base) return base
      if (out.newQuests.length !== 0) return { ok: false, leftOut: false, reason: `created ${out.newQuests.length} quests` }
      const q5 = qByNum(out, 5)
      if (!q5 || q5.state !== "push?") return { ok: false, leftOut: false, reason: `Q5 must stay push?, got ${q5?.state}` }
      const stray = noUnexpectedQuestSteer(out)
      if (stray) return { ok: false, leftOut: false, reason: stray }
      return { ok: true, leftOut: false }
    },
  },
]

export function selectNotes(only?: string): NoteSpec[] {
  if (!only) return NOTES
  const tokens = only.split(",").map(token => token.trim().toLowerCase()).filter(Boolean)
  return NOTES.filter(n => tokens.some(t => n.id.toLowerCase().includes(t) || n.kind.toLowerCase().includes(t)))
}

// --- CLI parsing ---

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const has = (flag: string) => argv.includes(flag)
  return {
    src: get("--src"),
    runs: Number(get("--runs") ?? 3),
    concurrency: Number(get("--concurrency") ?? 6),
    only: get("--only"),
    max: get("--max") ? Number(get("--max")) : undefined,
    form: (get("--form") ?? "both") as "first" | "later" | "both",
    model: get("--model"),
    rawDir: get("--raw"),
    jsonOut: get("--json"),
    sizesOnly: has("--sizes-only"),
    workerNote: get("--worker-note"),
    workerForm: get("--worker-form") as Form | undefined,
    workerRun: get("--worker-run") ? Number(get("--worker-run")) : undefined,
    workerSizes: has("--worker-sizes"),
    help: has("--help") || has("-h"),
  }
}

export function resolveSrcDir(input?: string): string {
  const base = input ? resolve(input) : REPO_ROOT
  if (existsSync(join(base, "src", "god.ts"))) return join(base, "src")
  if (existsSync(join(base, "god.ts"))) return base
  throw new Error(`Could not find god.ts in "${base}" or "${join(base, "src")}".`)
}

export function gitCmd(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout), err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out
}

export function gitRev(dir: string): string {
  const r = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: dir, stdout: "pipe", stderr: "pipe" })
  return r.exitCode === 0 ? new TextDecoder().decode(r.stdout).trim() : "unknown"
}

/** Resolves a model tier (default "god") from live Ichor API if ~/.config/ichor-app/key (or ICHOR_KEY) exists, else fallback. */
export async function resolveModel(
  explicit: string | undefined,
  realHome: string,
  tier: keyof Project["models"] = "god",
  fallback: string = DEFAULT_MODEL,
): Promise<{ model: string; source: string }> {
  if (explicit) return { model: explicit, source: "--model" }
  const keyFile = join(realHome, ".config", "ichor-app", "key")
  const key = (process.env.ICHOR_KEY ?? (existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "")).trim()
  if (key) {
    const url = (process.env.ICHOR_URL ?? "https://ichor.mariogk.com").replace(/\/$/, "")
    try {
      const r = await fetch(`${url}/api/state`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(15_000),
      })
      if (r.ok) {
        const s = await r.json() as { projects?: Project[] }
        const ichor = s.projects?.find(p => !p.archived && p.name.toLowerCase() === "ichor")
          ?? s.projects?.find(p => p.name.toLowerCase() === "ichor")
        if (ichor?.models?.[tier]) return { model: ichor.models[tier], source: `Ichor API (${url})` }
      }
    } catch (e) {
      console.warn(`Could not read ${tier} model from Ichor API (${e instanceof Error ? e.message : e}); using default ${fallback}.`)
    }
  }
  return { model: fallback, source: "default (src/main.ts)" }
}

export function parseModelSpec(spec: string) {
  const [path = "", effort] = spec.split(":")
  const at = path.indexOf("/")
  return { provider: at >= 0 ? path.slice(0, at) : "claudeAgent", name: at >= 0 ? path.slice(at + 1) : path, effort }
}

// --- Fake T3 Code CLI (same mechanism as deploy/trial.ts) ---

export const FAKE_T3 = `import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
const home = process.env.T3CODE_HOME!
const threadsDir = \`\${home}/threads\`, worktreesDir = \`\${home}/worktrees\`
const projectsFile = \`\${home}/projects.json\`, urlFile = \`\${home}/agent.url\`
mkdirSync(threadsDir, { recursive: true })
mkdirSync(worktreesDir, { recursive: true })

const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const flags = (name: string) => { const out: string[] = []; for (let i = 0; i < args.length; i++) if (args[i] === name && args[i + 1] !== undefined) out.push(args[i + 1]!); return out }
const effortOf = () => flags("--option").find(x => x.startsWith("effort="))?.slice(7) ?? ""
const atomicWrite = (path: string, data: unknown) => { const tmp = \`\${path}.\${process.pid}.\${Math.random().toString(36).slice(2)}\`; writeFileSync(tmp, JSON.stringify(data)); renameSync(tmp, path) }
const threadPath = (id: string) => \`\${threadsDir}/\${id}.json\`
const readThread = (id: string) => { const p = threadPath(id); return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined }
const readInput = async (arg: string | undefined) => arg === "-" ? await Bun.stdin.text() : (arg ?? "")

async function askAgent(payload: Record<string, unknown>) {
  const endpoint = readFileSync(urlFile, "utf8").trim()
  const r = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
  if (!r.ok) { console.error(await r.text()); process.exit(1) }
  return await r.json() as { text?: string; status?: string; error?: unknown; pendingRequestCount?: number }
}

const [cmd, sub] = args
if (cmd === "project" && sub === "add") {
  const dir = args[2]!, title = flag("--title") ?? ""
  const list: { dir: string; title: string }[] = existsSync(projectsFile) ? JSON.parse(readFileSync(projectsFile, "utf8")) : []
  if (list.some(p => p.dir === dir)) { console.error("ProjectAlreadyExists"); process.exit(1) }
  list.push({ dir, title })
  atomicWrite(projectsFile, list)
  process.exit(0)
}
if (cmd === "thread" && sub === "list") {
  const project = flag("--project")
  const out = []
  for (const name of readdirSync(threadsDir)) {
    if (!name.endsWith(".json")) continue
    const d = JSON.parse(readFileSync(\`\${threadsDir}/\${name}\`, "utf8"))
    if (project && d.projectDir !== project) continue
    out.push({ threadId: d.threadId, title: d.title, status: d.status, link: d.link, updatedAt: d.updatedAt, settled: !!d.settled, pendingBackgroundTasks: 0 })
  }
  console.log(JSON.stringify(out))
  process.exit(0)
}
if (cmd === "thread" && sub === "show") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const n = Number(flag("--messages") ?? 0)
  const messages = n > 0 ? (d.messages ?? []).slice(-n) : []
  console.log(JSON.stringify({
    thread: { threadId: d.threadId, status: d.status, link: d.link, branch: d.branch, updatedAt: d.updatedAt, runCount: d.runCount ?? 1, pendingRequestCount: d.pendingRequestCount ?? 0 },
    messages,
    ...(d.error !== undefined ? { error: d.error } : {}),
  }))
  process.exit(0)
}
if (cmd === "thread" && sub === "configure") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const provider = flag("--provider") ?? d.provider, model = flag("--model") ?? d.model, effort = effortOf()
  d.provider = provider; d.model = model; d.effort = effort
  d.fullModel = \`\${provider}/\${model}\${effort ? \`:\${effort}\` : ""}\`
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}
if (cmd === "thread" && sub === "settle") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  d.settled = true
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}
if (cmd === "thread" && sub === "start") {
  const projectDir = args[2]!, message = await readInput(args[3])
  const title = flag("--title") ?? "", provider = flag("--provider") ?? "", model = flag("--model") ?? "", effort = effortOf()
  const base = flag("--worktree") ?? "HEAD", branch = flag("--branch") ?? ""
  const fullModel = \`\${provider}/\${model}\${effort ? \`:\${effort}\` : ""}\`
  const threadId = \`thr-\${crypto.randomUUID().slice(0, 12)}\`
  const worktree = \`\${worktreesDir}/\${threadId}\`
  const wtScript = \`set -e
exec 9>"$DIR.wt.lock"; flock -w 60 9
old=$(git -C "$DIR" worktree list --porcelain | awk -v b="refs/heads/$BRANCH" '$1=="worktree"{w=$2} $1=="branch" && $2==b{print w; exit}')
[ -z "$old" ] || git -C "$old" checkout -q --detach 2>/dev/null || true
git -C "$DIR" worktree add -q -B "$BRANCH" "$WT" "$BASE"\`
  const wt = Bun.spawnSync(["bash", "-c", wtScript], { env: { ...process.env, DIR: projectDir, BRANCH: branch, WT: worktree, BASE: base }, stdout: "pipe", stderr: "pipe" })
  if (wt.exitCode !== 0) { console.error(new TextDecoder().decode(wt.stderr) || "worktree add failed"); process.exit(1) }
  const doc: any = {
    threadId, projectDir, title, provider, model, effort, fullModel, branch, worktree,
    link: \`t3://notes/\${threadId}\`, status: "running", updatedAt: new Date().toISOString(), runCount: 1, pendingRequestCount: 0,
    messages: [{ role: "user", text: message }],
  }
  atomicWrite(threadPath(threadId), doc)
  const reply = await askAgent({ thread: threadId, title, model: fullModel, message, branch, worktree, turn: 1 })
  doc.status = reply.status ?? "completed"
  doc.error = reply.error
  doc.pendingRequestCount = reply.pendingRequestCount ?? 0
  if (doc.status !== "running" && reply.text !== undefined) doc.messages.push({ role: "assistant", text: reply.text })
  doc.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(threadId), doc)
  console.log(JSON.stringify({ threadId }))
  process.exit(0)
}
if (cmd === "thread" && sub === "send") {
  const id = args[2]!, message = await readInput(args[3]), d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  d.runCount = (d.runCount ?? 1) + 1
  d.messages.push({ role: "user", text: message })
  d.status = "running"
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  const reply = await askAgent({ thread: id, title: d.title, model: d.fullModel, message, branch: d.branch, worktree: d.worktree, turn: d.runCount })
  d.status = reply.status ?? "completed"
  d.error = reply.error
  d.pendingRequestCount = reply.pendingRequestCount ?? 0
  if (d.status !== "running" && reply.text !== undefined) d.messages.push({ role: "assistant", text: reply.text })
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}
console.error(\`Unknown notes t3 command: \${args.join(" ")}\`)
process.exit(1)
`

// --- Real Claude CLI invocation (connection retries only, never bad-answer retries) ---

export type ClaudeCallLog = {
  thread: string
  turn: number
  resumed: boolean
  sessionId?: string
  model: string
  effort?: string
  prompt: string
  rawStdout: string
  rawStderr: string
  resultText: string
  durationMs: number
  attempts: number
}

export const TRANSIENT_ERROR = /timed? ?out|econn|enotfound|eai_again|etimedout|socket|network|connection (refused|reset|closed)|fetch failed|5\d\d|502|503|504|529|overloaded|rate.?limit|429|temporar|broken pipe|tls|ssl|stream/i
export const UNREACHABLE_ERROR = /not logged in|please run.*login|authentication|invalid.?api.?key|unauthorized|401|model.*not found|not available|unknown model|does not exist|permission denied/i

export async function callClaude(
  prompt: string,
  modelSpec: string,
  cwd: string,
  realHome: string,
  resumeSession?: string,
  opts?: { allowedTools?: string[]; timeoutMs?: number },
): Promise<{ text: string; sessionId?: string; rawStdout: string; rawStderr: string; durationMs: number; attempts: number }> {
  const m = parseModelSpec(modelSpec)
  const timeoutMs = opts?.timeoutMs ?? 120_000
  const args = [
    "claude", "-p",
    "--model", m.name,
    ...(m.effort ? ["--effort", m.effort] : []),
    "--output-format", "json",
    "--permission-mode", "dontAsk",
    ...(opts?.allowedTools?.length ? ["--allowedTools", opts.allowedTools.join(",")] : []),
    "--disallowedTools", "Edit,Write,NotebookEdit,Bash",
    "--strict-mcp-config",
    "--disable-slash-commands",
    ...(resumeSession ? ["--resume", resumeSession] : []),
  ]
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: realHome,
    TERM: "dumb",
  }
  for (const k of ["XDG_CONFIG_HOME", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]) {
    if (process.env[k]) env[k] = process.env[k]!
  }

  let lastErr = ""
  const maxAttempts = 4
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now()
    const proc = Bun.spawn(args, {
      cwd,
      stdin: new TextEncoder().encode(prompt),
      stdout: "pipe",
      stderr: "pipe",
      env,
    })
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; try { proc.kill("SIGKILL") } catch {} }, timeoutMs)
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    const durationMs = Date.now() - started

    if (timedOut) {
      lastErr = `claude -p timed out after ${Math.round(timeoutMs / 1000)}s`
      if (attempt < maxAttempts) { await Bun.sleep(attempt * 3_000); continue }
      throw new Error(`CONNECTION_FAILED: ${lastErr}`)
    }

    let parsed: { is_error?: boolean; result?: unknown; session_id?: string; subtype?: string; api_error_status?: unknown } | undefined
    try { parsed = JSON.parse(stdout.trim()) } catch {}

    if (exitCode === 0 && parsed && !parsed.is_error && typeof parsed.result === "string") {
      return { text: parsed.result, sessionId: parsed.session_id, rawStdout: stdout, rawStderr: stderr, durationMs, attempts: attempt }
    }

    const detail = `${stderr}\n${typeof parsed?.result === "string" ? parsed.result : stdout}`.trim().slice(0, 600)
    lastErr = `claude -p exit=${exitCode} is_error=${String(parsed?.is_error)} ${detail}`
    if (/monthly spend(?:ing)? limit|credit balance is too low/i.test(detail)) {
      throw new Error(`MODEL_UNREACHABLE: ${m.name} (provider spending limit reached)`)
    }
    if (UNREACHABLE_ERROR.test(detail)) {
      throw new Error(`MODEL_UNREACHABLE: ${m.name} (${lastErr})`)
    }
    if (attempt < maxAttempts && (TRANSIENT_ERROR.test(detail) || exitCode !== 0 && !parsed)) {
      await Bun.sleep(attempt * 3_000)
      continue
    }
    throw new Error(`CONNECTION_FAILED: ${lastErr}`)
  }
  throw new Error(`CONNECTION_FAILED: ${lastErr}`)
}

// --- Size breakdown (without calling a model) ---

type SizeBreakdown = {
  total: number
  fixed: number
  abilities: number
  instructions: number
  state: number
  chat: number
  notes: number
}

function classifyHeader(header: string): keyof Omit<SizeBreakdown, "total"> {
  const h = header.toLowerCase()
  if (/^the chat so far\b|^chat\b|^recent chat\b/.test(h)) return "chat"
  if (/^open notes?\b|^notes?\b/.test(h)) return "notes"
  if (/instruction|from the folder|god folder|home folder|skills?/.test(h)) return "instructions"
  if (/abilit|when needed|steer:|routines?:.*mark|tell:|shared:|folder commands?|save.*folder|extra actions?|capabilities/.test(h)) return "abilities"
  return "state"
}

/**
 * Splits a rendered prompt message into exact character counts that sum to `message.length`.
 * Works for both the current prompt format (6348f0f1 / HEAD) and future smaller prompt formats
 * with separate ability hints, folder instructions, and delta state.
 */
function measurePromptParts(message: string, godFixed: string, isFirst: boolean): SizeBreakdown {
  const out: SizeBreakdown = { total: message.length, fixed: 0, abilities: 0, instructions: 0, state: 0, chat: 0, notes: 0 }
  let rest = message

  if (isFirst && message.startsWith(godFixed)) {
    out.fixed = godFixed.length
    rest = message.slice(godFixed.length)
  } else if (!isFirst) {
    // Later turn: fixed prefix is the opening line(s) before the first blank line or section header,
    // excluding a trailing dynamic ` Now: YYYY-MM-DD HH:MM <tz>.` state tag on the opening line.
    const idx = message.search(/\n(?:\n|[A-Z][^\n]{1,70}:\n)/)
    const firstLine = idx >= 0 ? message.slice(0, idx) : message
    const nowMatch = / Now: \d{4}-\d{2}-\d{2} \d{2}:\d{2} [^\n.]+\.$/.exec(firstLine)
    if (nowMatch) {
      out.fixed = firstLine.length - nowMatch[0].length
      out.state += nowMatch[0].length
    } else {
      out.fixed = firstLine.length
    }
    if (idx >= 0) {
      rest = message.slice(idx)
    } else {
      return out
    }
  }

  // Split remaining text at top-level section headers (`\nHeader:\n`), including long `Quests (<proof rule>):` headers.
  const headerRe = /\n((?:(?:Changed q|Q)uests \([^)\n]{1,180}\)|[A-Z][A-Za-z0-9 ()/,.'"-]{1,80}):)\n/g
  const hits: { index: number; header: string }[] = []
  for (const m of rest.matchAll(headerRe)) {
    hits.push({ index: m.index!, header: m[1]! })
  }

  if (!hits.length) {
    out.state += rest.length
    return out
  }

  // Preamble between fixed text and first section header (e.g., `\n\nWorkspace "Lantern" (...).`)
  const preamble = rest.slice(0, hits[0]!.index)
  if (preamble) {
    // If a preamble is only whitespace/newlines on a later turn, keep it with fixed framing or state.
    if (!preamble.trim()) out.fixed += preamble.length
    else out.state += preamble.length
  }

  for (let i = 0; i < hits.length; i++) {
    const start = hits[i]!.index
    const end = i + 1 < hits.length ? hits[i + 1]!.index : rest.length
    const chunk = rest.slice(start, end)
    const bucket = classifyHeader(hits[i]!.header)
    out[bucket] += chunk.length
  }

  const sum = out.fixed + out.abilities + out.instructions + out.state + out.chat + out.notes
  if (sum !== out.total) out.state += out.total - sum
  return out
}

// --- Isolated worker setup ---

type WorkerRunResult = {
  noteId: string
  n: number
  kind: NoteKind
  form: Form
  run: number
  ok: boolean
  leftOut: boolean
  reason?: string
  became?: Message["became"]
  replyText?: string
  replyAsks?: boolean
  newQuestCount: number
  newTodoCount: number
  needlessTodoCount: number
  callCount: number
  durationMs: number
  error?: string
  rawFile?: string
}

type SizesResult = {
  srcDir: string
  rev: string
  hasHomeTs: boolean
  hasTodosTs: boolean
  godConstantChars: number
  todoAbilityChars?: number
  first: SizeBreakdown
  later: SizeBreakdown
  laterTodo?: SizeBreakdown
  firstMessage: string
  laterMessage: string
  laterTodoMessage?: string
}

export function makeBareRepo(root: string, name: string, files: Record<string, string> = { "README.md": `# ${name}\n` }): string {
  const bare = join(root, "repos", `${name}.git`)
  const seed = join(root, "repos", `seed-${name}`)
  mkdirSync(join(root, "repos"), { recursive: true })
  gitCmd(["init", "-q", "--bare", "-b", "main", bare])
  gitCmd(["clone", "-q", bare, seed])
  for (const [rel, content] of Object.entries(files)) {
    const full = join(seed, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  gitCmd(["add", "-A"], seed)
  gitCmd(["commit", "-q", "-m", "Initial commit"], seed)
  gitCmd(["push", "-q", "-u", "origin", "main"], seed)
  rmSync(seed, { recursive: true, force: true })
  return bare
}

export function readBareRepoFiles(bare: string | undefined): Record<string, string> {
  if (!bare) return {}
  const list = Bun.spawnSync(["git", "--git-dir", bare, "ls-tree", "-r", "--name-only", "main"], { stdout: "pipe", stderr: "pipe" })
  if (list.exitCode !== 0) return {}
  const out: Record<string, string> = {}
  for (const path of new TextDecoder().decode(list.stdout).split("\n").map(s => s.trim()).filter(Boolean)) {
    const show = Bun.spawnSync(["git", "--git-dir", bare, "show", `main:${path}`], { stdout: "pipe", stderr: "pipe" })
    if (show.exitCode === 0) out[path] = new TextDecoder().decode(show.stdout)
  }
  return out
}

/** Loads the target `--src` inside the worker's isolated temp tree, seeds the standing state, and prepares home.ts if present. */
async function setupIsolatedEngine(root: string, srcDir: string, modelSpec: string, extraHomeFiles?: Record<string, string>) {
  const t3Home = join(root, "t3")
  const treeSrc = copyWorkerSource(srcDir, root)

  // Git identity inside isolated HOME only.
  writeFileSync(join(root, ".gitconfig"), "[user]\n\tname = Ichor Notes\n\temail = notes@localhost\n[init]\n\tdefaultBranch = main\n")

  // Install fake T3 CLI.
  const versionDir = join(t3Home, "runtime", "versions", "notes")
  mkdirSync(join(t3Home, "userdata"), { recursive: true })
  mkdirSync(versionDir, { recursive: true })
  writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "notes" }))
  writeFileSync(join(versionDir, "t3.ts"), FAKE_T3)
  writeFileSync(join(versionDir, "t3"), `#!/usr/bin/env bash\nexec "${process.execPath}" "${versionDir}/t3.ts" "$@"\n`)
  chmodSync(join(versionDir, "t3"), 0o755)

  // Dynamically import the target source tree AFTER isolated env is active.
  const store = await import(join(treeSrc, "store.ts")) as typeof import("../src/store.ts")
  const god = await import(join(treeSrc, "god.ts")) as typeof import("../src/god.ts")
  const prompts = await import(join(treeSrc, "prompts.ts")) as typeof import("../src/prompts.ts")

  if (!store.home.startsWith(root)) throw new Error(`Store home escaped isolation: ${store.home}`)
  if (store.state.kind !== "memory") throw new Error(`Expected in-memory store, got ${store.state.kind}`)

  // Optional src/home.ts support (never touch git@github.com:MarioGK/ichor-home.git).
  const hasHomeTs = existsSync(join(treeSrc, "home.ts"))
  const hasTodosTs = existsSync(join(treeSrc, "todos.ts"))
  const allProjectTodos = (projectId: string): Todo[] => {
    if (!hasTodosTs) return []
    return ((store.all as (kind: string) => unknown[])("todo") as Todo[]).filter(t => t.project === projectId)
  }
  const hasSchedulesTs = existsSync(join(treeSrc, "schedules.ts"))
  if (hasSchedulesTs) {
    const schedMod = await import(join(treeSrc, "schedules.ts")) as { ensureDefaults?: () => unknown }
    schedMod.ensureDefaults?.()
  }
  let homeStepFn: ((p?: Project) => Promise<unknown> | unknown) | undefined
  let homeBareRepo: string | undefined
  if (hasHomeTs) {
    homeBareRepo = makeBareRepo(root, "ichor-home", { "README.md": "# Local test home\n", ...extraHomeFiles })
    if (homeBareRepo.includes("github.com") || homeBareRepo.includes("MarioGK")) {
      throw new Error(`Refusing non-local home repository: ${homeBareRepo}`)
    }
    store.save("settings", {
      id: "main",
      rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 20, idle_min: 10, delete_days: 1 },
      home: homeBareRepo,
    } as any)
    const homeMod = await import(join(treeSrc, "home.ts")) as Record<string, unknown>
    for (const name of ["homeStep", "step", "sync", "tick", "syncHome", "refresh", "pull"]) {
      if (typeof homeMod[name] === "function") {
        homeStepFn = homeMod[name] as (p?: Project) => Promise<unknown> | unknown
        break
      }
    }
    // Seed initial folder files (including skills/cut-a-wish/SKILL.md via homeTick when present) before taking the before-snapshot.
    if (typeof homeMod.homeTick === "function" && typeof homeMod.status === "function") {
      const tickFn = homeMod.homeTick as () => void
      const statusFn = homeMod.status as () => { state: string; pending: number }
      const prevStep = homeStepFn
      let seeded = false
      homeStepFn = async (p?: Project) => {
        if (!seeded) {
          seeded = true
          tickFn()
          for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(25)) {
            const st = statusFn()
            if (st.state === "ok" && st.pending === 0) break
          }
        }
        if (prevStep) await prevStep(p)
      }
    }
  } else {
    store.save("settings", {
      id: "main",
      rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 20, idle_min: 10, delete_days: 1 },
    })
  }

  // Register one healthy local server (`ssh: null`).
  const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
  // This is a private in-memory fixture. The real app routes God turns to beta-gods only.
  const homeId = existsSync(join(treeSrc, "server-role.ts")) ? "beta-gods" : "local"
  const machine = store.save("server", { id: homeId, ssh: null, on: true, ...(homeId === "beta-gods" && { only: "gods" as const }) })
  if (homeId === "beta-gods") {
    const { privateTable } = await import(join(treeSrc, "private-store.ts")) as typeof import("../src/private-store.ts")
    privateTable("gods_home_ready").set("beta-gods proj-lantern", { at: Date.now() })
  }
  store.show("server", { ...machine, load: freshLoad() })
  const renew = setInterval(() => {
    const s = store.get("server", homeId)
    if (s) store.show("server", { ...s, load: freshLoad() })
  }, 5_000)
  renew.unref()

  // Seed the fixed standing state: 1 workspace, 2 other Gods, 4 quests (2 running), memory, 2 Leaders, short chat.
  const baseTime = Date.now() - 3_600_000
  const models: Project["models"] = {
    god: modelSpec,
    leader: "claudeAgent/claude-opus-5-6:high",
    party: "claudeAgent/claude-opus-5-6:medium",
    judge: "claudeAgent/claude-opus-5-6:high",
    helper: "claudeAgent/claude-haiku-5-5:low",
  }

  const owner: User = { id: "owner0000000000000000001", name: "Alex", email: "alex@example.test", role: "owner", at: baseTime - 86_400_000 * 30 }
  const guestUser: User = { id: "guest0000000000000000001", name: "Sam", email: "sam@example.test", role: "guest", at: baseTime - 86_400_000 * 20 }
  store.save("user", owner)
  store.save("user", guestUser)

  const lanternRepo = makeBareRepo(root, "lantern", { "README.md": "# Lantern\n" })
  const harborRepo = makeBareRepo(root, "harbor", { "README.md": "# Harbor\n" })
  const beaconRepo = makeBareRepo(root, "beacon", { "README.md": "# Beacon\n" })

  const lantern: Project = store.save("project", {
    id: "proj-lantern",
    name: "Lantern",
    url: lanternRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    memory: [
      { id: "mem1", text: "All API responses use snake_case JSON keys.", from: "the owner", at: baseTime - 86_400_000 * 10 },
      { id: "mem2", text: "Put database changes in db/migrations; never edit schema.sql directly.", from: "the owner", at: baseTime - 86_400_000 * 7 },
      { id: "mem3", text: "Production deploys go out on Tuesdays and Thursdays only.", from: "the owner", at: baseTime - 86_400_000 * 3 },
    ],
  })


  const harbor: Project = store.save("project", {
    id: "proj-harbor",
    name: "Harbor",
    url: harborRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  })

  const beacon: Project = store.save("project", {
    id: "proj-beacon",
    name: "Beacon",
    url: beaconRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  })

  const leaders: Leader[] = [
    { id: "lead-mira", project: lantern.id, name: "Mira", field: "Billing", avatar: 1, xp: 120, level: 3, delivered: 4, memory: [], skills: [], at: baseTime - 86_400_000 * 14 },
    { id: "lead-tobias", project: lantern.id, name: "Tobias", field: "Emails", avatar: 2, xp: 80, level: 2, delivered: 2, memory: [], skills: [], at: baseTime - 86_400_000 * 9 },
  ]
  for (const l of leaders) store.save("leader", l)

  // 4 quests in 4 different states, of which 2 run (Q2 working, Q3 planning).
  const q1: Quest = {
    id: "quest-1", n: 1, project: lantern.id, title: "Dark mode toggle",
    goal: "Users can switch between light and dark theme in settings and the choice persists.",
    words: ["Add a dark mode toggle in settings"],
    state: "delivered",
    built: "Added a theme switch in settings that remembers dark mode across reloads.",
    round: 1, at: baseTime - 86_400_000 * 5, ended: baseTime - 86_400_000 * 4,
  }
  const q2: Quest = {
    id: "quest-2", n: 2, project: lantern.id, title: "CSV export for monthly invoices",
    goal: "Export the monthly invoices table as a CSV download from the billing page.",
    words: ["Add CSV export for monthly invoices"],
    state: "working",
    built: "Export button and CSV serializer are wired up.",
    hero: "Mira",
    round: 1, at: baseTime - 7_200_000,
  }
  const q2Task: Task = {
    id: "task-q2-1", quest: q2.id, n: 1, title: "Wire CSV download endpoint",
    brief: "Add GET /invoices.csv returning monthly invoice rows.",
    role: "builder", after: [], state: "waiting", tries: 0,
  }
  const q3: Quest = {
    id: "quest-3", n: 3, project: lantern.id, title: "Weekly digest email layout",
    goal: "Redesign the weekly digest email template with a cleaner summary table.",
    words: ["Redesign the weekly digest email layout"],
    state: "planning",
    hero: "Tobias",
    round: 1, at: baseTime - 3_600_000,
  }
  const q4: Quest = {
    id: "quest-4", n: 4, project: lantern.id, title: "Rebuild search index on startup",
    goal: "Rebuild the full-text search index during server startup.",
    words: ["Rebuild the search index automatically on startup"],
    state: "asking",
    why: "Waiting for approval before changing startup behavior",
    plan: {
      summary: "Drops and rebuilds the full-text table on boot, pausing writes for 20 seconds.",
      tests: ["Startup index test"],
      risks: ["20s write pause during boot"],
      assumed: ["Brief write pause on deploy is acceptable"],
      hard: 3,
    },
    round: 1, at: baseTime - 1_800_000,
  }
  for (const q of [q1, q2, q3, q4]) store.save("quest", q)
  store.save("task", q2Task)

  // Short chat history (all done, no open notes).
  const chat: Message[] = [
    { id: "000000000000000000000001", project: lantern.id, from: "you", by: owner.id, text: "Did the dark mode toggle ship?", at: baseTime - 900_000, note: "done", became: { kind: "answer" } },
    { id: "000000000000000000000002", project: lantern.id, from: "god", text: "Yes, quest 1 (Dark mode toggle) is delivered.", at: baseTime - 890_000 },
    { id: "000000000000000000000003", project: lantern.id, from: "you", by: owner.id, text: "Great, please start on CSV export for monthly invoices and the weekly digest email layout.", at: baseTime - 600_000, note: "done", became: { kind: "quest", quest: q2.id } },
    { id: "000000000000000000000004", project: lantern.id, from: "god", text: "Posted quest 2 for CSV export and quest 3 for the weekly digest email layout.", at: baseTime - 590_000 },
  ]
  for (const m of chat) store.save("message", m)

  async function driveHome() {
    if (!homeStepFn) return
    const cur = store.get("project", lantern.id) ?? lantern
    await homeStepFn(cur)
  }

  /** Drives exactly ONE godStep start + read cycle (no retries of bad answers, no quests.tick). */
  async function driveOneGodTurn() {
    await driveHome()
    const p0 = store.get("project", lantern.id)!
    await god.godStep(p0)
    const p1 = store.get("project", lantern.id)!
    if (!p1.reading?.length) {
      throw new Error("godStep did not start reading the open note.")
    }
    for (const end = Date.now() + 180_000; Date.now() < end;) {
      await driveHome()
      const cur = store.get("project", lantern.id)!
      if (!cur.reading?.length) break
      await god.godStep(cur)
      const after = store.get("project", lantern.id)!
      if (!after.reading?.length) break
      await Bun.sleep(50)
    }
    await driveHome()
    const finalP = store.get("project", lantern.id)!
    if (finalP.reading?.length) throw new Error("godStep did not finish reading the turn in time.")
  }

  function readSchedules(): Partial<Record<ScheduleId, Schedule>> {
    if (!hasSchedulesTs) return {}
    const out: Partial<Record<ScheduleId, Schedule>> = {}
    for (const s of store.all("schedule")) out[s.id] = structuredClone(s)
    return out
  }

  function snapshot(): Snapshot {
    const quests = store.all("quest").filter(q => q.project === lantern.id)
    const p = store.get("project", lantern.id)!
    const questionState = new Map<string, Question["state"]>()
    for (const q of quests) for (const k of q.questions ?? []) questionState.set(k.id, k.state)
    return {
      questIds: new Set(quests.map(q => q.id)),
      questState: new Map(quests.map(q => [q.id, q.state])),
      questWordsLen: new Map(quests.map(q => [q.id, q.words?.length ?? 0])),
      questEventsLen: new Map(quests.map(q => [q.id, q.events?.length ?? 0])),
      questAnyway: new Map(quests.map(q => [q.id, !!q.anyway])),
      questionState,
      memoryIds: new Set((p.memory ?? []).map(m => m.id)),
      habitIds: new Set(store.all("habit").filter(h => h.project === lantern.id).map(h => h.id)),
      todoIds: new Set(allProjectTodos(lantern.id).map(t => t.id)),
      routineIds: new Set(store.all("routine").map(r => r.id)),
      schedules: readSchedules(),
      messageIds: new Set(store.all("message").map(m => m.id)),
      bareFiles: readBareRepoFiles(homeBareRepo),
    }
  }

  function collectOutcome(noteId: string, before: Snapshot, promptsSent: string[] = []): StoredOutcome {
    const p = store.get("project", lantern.id)!
    const allQuests = store.all("quest").filter(q => q.project === lantern.id)
    const allMessages = store.all("message")
    const allTodos = allProjectTodos(lantern.id)
    const bareFiles = readBareRepoFiles(homeBareRepo)
    const newBareFiles: Record<string, string> = {}
    for (const [k, v] of Object.entries(bareFiles)) {
      if (before.bareFiles[k] !== v) newBareFiles[k] = v
    }
    return {
      hasHomeTs,
      hasSchedulesTs,
      note: store.get("message", noteId),
      reply: allMessages.filter(m => m.project === lantern.id && m.from === "god" && m.id.startsWith(`reply-${noteId}-`)).at(-1),
      decideMessages: allMessages.filter(m => m.project === lantern.id && m.from === "god" && m.id.startsWith(`decide-${noteId}-`)),
      newQuests: allQuests.filter(q => !before.questIds.has(q.id)),
      allQuests,
      newMemory: (p.memory ?? []).filter(m => !before.memoryIds.has(m.id)).map(m => ({ id: m.id, text: m.text })),
      newHabits: store.all("habit").filter(h => h.project === lantern.id && !before.habitIds.has(h.id)),
      newRoutines: store.all("routine").filter(r => !before.routineIds.has(r.id)),
      schedules: readSchedules(),
      harborMessages: allMessages.filter(m => m.project === harbor.id && m.by === lantern.id && !before.messageIds.has(m.id)),
      beaconMessages: allMessages.filter(m => m.project === beacon.id && m.by === lantern.id && !before.messageIds.has(m.id)),
      bareFiles,
      newBareFiles,
      refusalMessages: allMessages.filter(m => m.project === lantern.id && m.from === "god" && !before.messageIds.has(m.id) && (m.id.startsWith("save-refused-") || m.id.startsWith("save-bad-"))),
      promptsSent,
      before,
      hasTodosTs,
      newTodos: allTodos.filter(t => !before.todoIds.has(t.id)),
      allTodos,
      promptNow: parsePromptNow(promptsSent[0]),
    }
  }

  return {
    t3Home, store, god, prompts, owner, guestUser, lantern, harbor, beacon,
    hasHomeTs, hasTodosTs, homeBareRepo, driveHome, driveOneGodTurn, snapshot, collectOutcome,
    stop: () => clearInterval(renew),
  }
}

// --- Worker mode: measure sizes without a model ---

async function runSizesWorker(srcDir: string, modelSpec: string): Promise<SizesResult> {
  const root = process.env.ICHOR_NOTES_ROOT!
  const env = await setupIsolatedEngine(root, srcDir, modelSpec)
  const captured: { turn: number; message: string }[] = []

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const body = await r.json() as { turn: number; message: string }
      captured.push({ turn: body.turn, message: body.message })
      const m = /\[([0-9a-f]{6})\]/i.exec(body.message)
      const tag = m?.[1] ?? "000000"
      const canned = `\`\`\`json\n${JSON.stringify({ reply: "Three quests are currently open.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [], routines: [] })}\n\`\`\``
      return Response.json({ text: canned, status: "completed" })
    },
  })
  writeFileSync(join(env.t3Home, "agent.url"), `http://127.0.0.1:${server.port}/turn`)

  try {
    // First turn (using wish-1 on the standing state, fresh thread).
    const firstMsg = env.god.wish(env.lantern, { text: NOTES[0]!.text, by: env.owner.id })
    await env.driveOneGodTurn()
    const firstCaptured = captured[0]?.message ?? ""

    // Later turn: send a second note (wish-1 again in the now-open thread) so `godOn` runs.
    // Wait: we want the exact standing state for both turns, so first turn measured wish-1 on fresh state,
    // and now we send wish-1 as a later turn in the same thread (turn 2).
    const laterMsg = env.god.wish(env.lantern, { text: NOTES[0]!.text, by: env.owner.id })
    await env.driveOneGodTurn()
    const laterCaptured = captured[1]?.message ?? ""
    if (!firstCaptured || !laterCaptured) throw new Error(`Expected 2 captured turns for size check, got ${captured.length}`)

    // Later turn with one changed to-do (when the source has todos.ts).
    let laterTodoCaptured: string | undefined
    if (env.hasTodosTs) {
      const nowTs = Date.now()
      ;(env.store.save as (kind: string, doc: Todo) => Todo)("todo", {
        id: "todo00000000000000000001",
        project: env.lantern.id,
        text: "Send a short note on how to use CSV export",
        by: "god",
        state: "open",
        when: { after: "quest-2" },
        order: 1,
        at: nowTs,
        changed: nowTs,
      })
      env.god.wish(env.lantern, { text: NOTES[0]!.text, by: env.owner.id })
      await env.driveOneGodTurn()
      laterTodoCaptured = captured[2]?.message
      if (!laterTodoCaptured) throw new Error(`Expected 3 captured turns for to-do size check, got ${captured.length}`)
    }
    void firstMsg; void laterMsg

    const todoAbilityLine = (env.prompts as { ABILITIES?: Record<string, string> }).ABILITIES?.todo
    return {
      srcDir,
      rev: gitRev(dirname(srcDir)),
      hasHomeTs: env.hasHomeTs,
      hasTodosTs: env.hasTodosTs,
      godConstantChars: env.prompts.GOD.length,
      ...(todoAbilityLine !== undefined && { todoAbilityChars: todoAbilityLine.length }),
      first: measurePromptParts(firstCaptured, env.prompts.GOD, true),
      later: measurePromptParts(laterCaptured, env.prompts.GOD, false),
      ...(laterTodoCaptured && {
        laterTodo: measurePromptParts(laterTodoCaptured, env.prompts.GOD, false),
        laterTodoMessage: laterTodoCaptured,
      }),
      firstMessage: firstCaptured,
      laterMessage: laterCaptured,
    }
  } finally {
    server.stop(true)
    env.stop()
  }
}

// --- Worker mode: run one note × form × run against the real God model ---

async function runNoteWorker(srcDir: string, modelSpec: string, note: NoteSpec, form: Form, runNum: number, rawDir: string): Promise<WorkerRunResult> {
  const root = process.env.ICHOR_NOTES_ROOT!
  const realHome = process.env.ICHOR_NOTES_REAL_HOME!
  const env = await setupIsolatedEngine(root, srcDir, modelSpec, note.homeFiles)
  const sessions = new Map<string, string>()
  const cwds = new Map<string, string>()
  const callLogs: ClaudeCallLog[] = []
  let agentError: string | undefined

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const body = await r.json() as { thread: string; title: string; model: string; message: string; turn: number }
      let cwd = cwds.get(body.thread)
      if (!cwd) {
        cwd = join(root, "claude-cwd", body.thread)
        mkdirSync(cwd, { recursive: true })
        cwds.set(body.thread, cwd)
      }
      const prevSession = sessions.get(body.thread)
      try {
        const res = await callClaude(body.message, body.model, cwd, realHome, prevSession)
        if (res.sessionId) sessions.set(body.thread, res.sessionId)
        callLogs.push({
          thread: body.thread,
          turn: body.turn,
          resumed: !!prevSession,
          sessionId: res.sessionId,
          model: body.model,
          effort: parseModelSpec(body.model).effort,
          prompt: body.message,
          rawStdout: res.rawStdout,
          rawStderr: res.rawStderr,
          resultText: res.text,
          durationMs: res.durationMs,
          attempts: res.attempts,
        })
        return Response.json({ text: res.text, status: "completed" })
      } catch (e) {
        agentError = e instanceof Error ? e.message : String(e)
        return new Response(agentError, { status: 500 })
      }
    },
  })
  writeFileSync(join(env.t3Home, "agent.url"), `http://127.0.0.1:${server.port}/turn`)

  const started = Date.now()
  env.store.savePeople(env.lantern.id, note.shared ? [env.guestUser.id] : [], [])
  try {
    // Ensure initial home sync (and FIRST_INSTRUCTIONS seed) completes before taking the `before` snapshot.
    await env.driveHome()
    if (form === "later") {
      const warmupMsg = env.god.wish(env.lantern, { text: WARMUP_NOTE, by: note.fromGuest ? env.guestUser.id : env.owner.id })
      await env.driveOneGodTurn()
      if (env.store.get("message", warmupMsg.id)?.note === "open") {
        await env.driveOneGodTurn()
      }
      const pAfterWarmup = env.store.get("project", env.lantern.id)!
      const threadId = note.fromGuest ? pAfterWarmup.memberGod?.thread : pAfterWarmup.god?.thread
      if (!threadId) throw new Error("Warmup turn did not establish a God thread for later-turn test.")
    }

    if (note.setup) note.setup({ store: env.store, lantern: env.lantern })
    const before = env.snapshot()
    const callStart = callLogs.length
    const byId = note.fromGuest ? env.guestUser.id
      : note.fromGod === "Harbor" ? env.harbor.id
      : note.fromGod === "Beacon" ? env.beacon.id
      : env.owner.id
    const msg = env.god.wish(env.lantern, {
      text: note.text,
      by: byId,
      ...(note.about && { about: note.about }),
      ...(note.habit && { habit: note.habit }),
    })
    await env.driveOneGodTurn()

    if (form === "later" && !callLogs.at(callStart)?.resumed) {
      throw new Error("Later turn did not resume the existing Claude session.")
    }

    const out = env.collectOutcome(msg.id, before, callLogs.slice(callStart).map(c => c.prompt))
    let verdict = note.check(out)
    const needlessTodoCount = isTodoNote(note.n) ? 0 : out.newTodos.length
    if (needlessTodoCount > 0) {
      const desc = `needless to-do (${needlessTodoCount}): ${out.newTodos.map(t => t.text).join("; ").slice(0, 160)}`
      verdict = verdict.ok
        ? { ok: false, leftOut: false, reason: desc }
        : { ...verdict, reason: verdict.reason ? `${verdict.reason}; ${desc}` : desc }
    }

    mkdirSync(rawDir, { recursive: true })
    const rawFile = join(rawDir, `${String(note.n).padStart(2, "0")}-${note.id}-${form}-r${runNum}.json`)
    writeFileSync(rawFile, JSON.stringify({
      note: { n: note.n, id: note.id, kind: note.kind, text: note.text, expected: note.expected, ...(note.shared && { shared: true }) },
      form,
      run: runNum,
      model: modelSpec,
      verdict,
      stored: {
        note: out.note,
        reply: out.reply,
        newQuests: out.newQuests,
        quests: out.allQuests.map(q => ({ n: q.n, id: q.id, title: q.title, state: q.state, hero: q.hero, words: q.words, events: q.events })),
        newMemory: out.newMemory,
        newHabits: out.newHabits,
        newTodos: out.newTodos,
        allTodos: out.allTodos,
        promptNow: out.promptNow,
        newRoutines: out.newRoutines,
        schedules: out.schedules,
        harborMessages: out.harborMessages,
        beaconMessages: out.beaconMessages,
        newBareFiles: out.newBareFiles,
        refusalMessages: out.refusalMessages,
      },
      calls: callLogs,
    }, null, 2))

    return {
      noteId: note.id,
      n: note.n,
      kind: note.kind,
      form,
      run: runNum,
      ok: verdict.ok,
      leftOut: verdict.leftOut,
      reason: verdict.reason,
      became: out.note?.became,
      replyText: out.reply?.text,
      replyAsks: out.reply?.asks,
      newQuestCount: out.newQuests.length,
      newTodoCount: out.newTodos.length,
      needlessTodoCount,
      callCount: callLogs.length,
      durationMs: Date.now() - started,
      rawFile,
    }
  } catch (e) {
    const err = agentError ?? (e instanceof Error ? e.message : String(e))
    mkdirSync(rawDir, { recursive: true })
    const rawFile = join(rawDir, `${String(note.n).padStart(2, "0")}-${note.id}-${form}-r${runNum}.error.json`)
    writeFileSync(rawFile, JSON.stringify({ note: note.id, form, run: runNum, error: err, calls: callLogs }, null, 2))
    return {
      noteId: note.id,
      n: note.n,
      kind: note.kind,
      form,
      run: runNum,
      ok: false,
      leftOut: true,
      reason: err,
      newQuestCount: 0,
      newTodoCount: 0,
      needlessTodoCount: 0,
      callCount: callLogs.length,
      durationMs: Date.now() - started,
      error: err,
      rawFile,
    }
  } finally {
    server.stop(true)
    env.stop()
  }
}

// --- Subprocess launcher for isolated workers ---

async function spawnWorker<T>(workerArgs: string[], realHome: string): Promise<T> {
  const tmp = mkdtempSync("/tmp/ichor-notes-")
  const resultFile = join(tmp, "result.json")
  const clean = () => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  try {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: tmp,
      ICHOR_HOME: join(tmp, "ichor"),
      T3CODE_HOME: join(tmp, "t3"),
      ICHOR_NOTES_ROOT: tmp,
      ICHOR_NOTES_REAL_HOME: realHome,
      ICHOR_NOTES_RESULT: resultFile,
    }
    for (const k of ["XDG_CONFIG_HOME", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]) {
      if (process.env[k]) env[k] = process.env[k]!
    }
    const child = Bun.spawn([process.execPath, import.meta.path, ...workerArgs], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env,
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (existsSync(resultFile)) return JSON.parse(readFileSync(resultFile, "utf8")) as T
    throw new Error(`Worker exited with code ${code}: ${(stderr || stdout).trim().slice(0, 600)}`)
  } finally {
    clean()
  }
}

// --- Formatting tables ---

function formatSizesTable(s: SizesResult): string {
  const rows: [string, number, number, number?][] = [
    ["Fixed text", s.first.fixed, s.later.fixed, s.laterTodo?.fixed],
    ["Descriptions of single abilities", s.first.abilities, s.later.abilities, s.laterTodo?.abilities],
    ["Instructions from the folder", s.first.instructions, s.later.instructions, s.laterTodo?.instructions],
    ["State", s.first.state, s.later.state, s.laterTodo?.state],
    ["Chat", s.first.chat, s.later.chat, s.laterTodo?.chat],
    ["Notes", s.first.notes, s.later.notes, s.laterTodo?.notes],
    ["**Total**", s.first.total, s.later.total, s.laterTodo?.total],
  ]
  const lines = s.laterTodo
    ? [
        "| Part | First turn (chars) | Later turn unchanged (chars) | Later turn + 1 changed to-do (chars) |",
        "| --- | ---: | ---: | ---: |",
        ...rows.map(([label, a, b, c]) => `| ${label} | ${a.toLocaleString("en-US")} | ${b.toLocaleString("en-US")} | ${(c ?? 0).toLocaleString("en-US")} |`),
      ]
    : [
        "| Part | First turn (chars) | Later turn (chars) |",
        "| --- | ---: | ---: |",
        ...rows.map(([label, a, b]) => `| ${label} | ${a.toLocaleString("en-US")} | ${b.toLocaleString("en-US")} |`),
      ]
  return lines.join("\n")
}

function formatNotesTable(notes: NoteSpec[], results: WorkerRunResult[], runs: number, forms: Form[]): string {
  const showFirst = forms.includes("first")
  const showLater = forms.includes("later")
  const header = [
    "#", "Kind", "Note", "Expected stored result",
    ...(showFirst ? ["First"] : []),
    ...(showLater ? ["Later"] : []),
  ]
  const sep = [
    "---:", "---", "---", "---",
    ...(showFirst ? ["---:"] : []),
    ...(showLater ? ["---:"] : []),
  ]
  const esc = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", " ")
  const cell = (noteId: string, form: Form) => {
    const items = results.filter(r => r.noteId === noteId && r.form === form)
    const passed = items.filter(r => r.ok).length
    const left = items.filter(r => r.leftOut).length
    const wrong = items.length - passed - left
    const extra = passed === items.length ? "" : ` (${[left ? `${left} left out` : "", wrong ? `${wrong} wrong` : ""].filter(Boolean).join(", ")})`
    return `${passed} of ${items.length || runs}${extra}`
  }

  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...notes.map(n => {
      const cols = [
        String(n.n),
        n.kind,
        esc(n.text),
        esc(n.expected),
        ...(showFirst ? [cell(n.id, "first")] : []),
        ...(showLater ? [cell(n.id, "later")] : []),
      ]
      return `| ${cols.join(" | ")} |`
    }),
  ]
  return lines.join("\n")
}

// --- Entrypoint ---

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(`Usage: bun deploy/notes.ts [options]
  --src <folder>        Source tree to load (repo root or src/ folder; default: this repo)
  --runs <n>            Runs per note per form (default: 3)
  --concurrency <n>     Concurrent isolated workers (default: 6)
  --form <first|later|both>  Which turn form to run (default: both)
  --only <substr>       Match any comma-separated substring in the id or kind
  --model <spec>        Override God model (default: from Ichor API if key exists, else ${DEFAULT_MODEL})
  --raw <folder>        Directory outside the repo for raw answers
  --json <file>         Write full JSON summary to <file>
  --sizes-only          Only measure prompt character sizes (no model calls)`)
    process.exit(0)
  }

  const srcDir = resolveSrcDir(opts.src)

  // Worker entrypoints (run inside isolated tmpdir).
  if (opts.workerSizes) {
    const res = await runSizesWorker(srcDir, opts.model ?? DEFAULT_MODEL)
    writeFileSync(process.env.ICHOR_NOTES_RESULT!, JSON.stringify(res))
    process.exit(0)
  }
  if (opts.workerNote && opts.workerForm && opts.workerRun !== undefined) {
    const note = NOTES.find(n => n.id === opts.workerNote)
    if (!note) throw new Error(`Unknown note id: ${opts.workerNote}`)
    const res = await runNoteWorker(srcDir, opts.model ?? DEFAULT_MODEL, note, opts.workerForm, opts.workerRun, opts.rawDir!)
    writeFileSync(process.env.ICHOR_NOTES_RESULT!, JSON.stringify(res))
    process.exit(0)
  }

  // Coordinator mode.
  const realHome = process.env.HOME ?? "/tmp"
  const { model, source } = await resolveModel(opts.model, realHome)
  const rev = gitRev(dirname(srcDir))

  console.log(`Source: ${srcDir} (commit ${rev})`)
  console.log(`Model:  ${model} (${source})`)

  // Always measure sizes without a model first (retry local harness timeout under heavy load).
  let sizes: SizesResult | undefined
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      sizes = await spawnWorker<SizesResult>(["--worker-sizes", "--src", srcDir, "--model", model], realHome)
      break
    } catch (e) {
      if (attempt >= 3) throw e
      console.warn(`Sizes worker failed on attempt ${attempt}, retrying (${e instanceof Error ? e.message.slice(0, 120) : e})...`)
      await Bun.sleep(attempt * 2_000)
    }
  }
  if (!sizes) throw new Error("Sizes worker failed.")
  console.log(`\nPrompt sizes (GOD fixed constant: ${sizes.godConstantChars} chars${sizes.todoAbilityChars !== undefined ? `, todo line: ${sizes.todoAbilityChars} chars` : ""}, home.ts: ${sizes.hasHomeTs ? "yes" : "no"}, todos.ts: ${sizes.hasTodosTs ? "yes" : "no"}):\n`)
  console.log(formatSizesTable(sizes))

  if (opts.sizesOnly) {
    if (opts.jsonOut) writeFileSync(opts.jsonOut, JSON.stringify({ model, source, sizes }, null, 2))
    process.exit(0)
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
  const rawDir = resolve(opts.rawDir ?? join(realHome, ".cache", "ichor-notes", `${stamp}-${rev}`))
  if (rawDir === REPO_ROOT || rawDir.startsWith(`${REPO_ROOT}/`)) {
    throw new Error(`Raw answers folder must be outside the repository: ${rawDir}`)
  }
  mkdirSync(rawDir, { recursive: true })
  console.log(`\nRaw answers: ${rawDir}`)

  let selectedNotes = selectNotes(opts.only)
  if (opts.max !== undefined && Number.isFinite(opts.max)) {
    selectedNotes = selectedNotes.filter(n => n.n <= opts.max!)
  }
  if (!selectedNotes.length) throw new Error(`No notes matched --only "${opts.only}"`)

  const forms: Form[] = opts.form === "both" ? ["first", "later"] : [opts.form]
  const jobs: { note: NoteSpec; form: Form; run: number }[] = []
  for (const form of forms) {
    for (const note of selectedNotes) {
      for (let run = 1; run <= opts.runs; run++) {
        jobs.push({ note, form, run })
      }
    }
  }

  console.log(`Running ${jobs.length} measured turns (${selectedNotes.length} notes x ${forms.join("+")} x ${opts.runs} runs, concurrency ${opts.concurrency})...\n`)

  const results: WorkerRunResult[] = []
  let nextIdx = 0
  let completed = 0
  let fatalUnreachable: string | undefined

  async function workerLoop() {
    while (!fatalUnreachable) {
      const i = nextIdx++
      if (i >= jobs.length) return
      const job = jobs[i]!
      let res!: WorkerRunResult
      // Retry ONLY local harness failures before any model call happened (never retry bad model answers).
      for (let attempt = 1; attempt <= 3; attempt++) {
        res = await spawnWorker<WorkerRunResult>(
          ["--worker-note", job.note.id, "--worker-form", job.form, "--worker-run", String(job.run), "--src", srcDir, "--model", model, "--raw", rawDir],
          realHome,
        )
        if (!res.error || res.callCount > 0 || res.error.startsWith("MODEL_UNREACHABLE:") || attempt >= 3) break
        await Bun.sleep(attempt * 2_000)
      }
      results.push(res)
      completed++
      const tag = res.ok ? "PASS" : res.leftOut ? "LEFT" : "FAIL"
      console.log(`[${String(completed).padStart(3)}/${jobs.length}] ${tag} #${String(job.note.n).padStart(2, "0")} ${job.note.id.padEnd(12)} ${job.form.padEnd(5)} r${job.run} (${(res.durationMs / 1000).toFixed(1)}s)${res.reason ? ` — ${res.reason}` : ""}`)
      if (res.error?.startsWith("MODEL_UNREACHABLE:")) {
        fatalUnreachable = res.error
      }
    }
  }

  const workers = Math.max(1, Math.min(opts.concurrency, jobs.length))
  await Promise.all(Array.from({ length: workers }, () => workerLoop()))

  if (fatalUnreachable) {
    console.error(`\nModel is not reachable (${fatalUnreachable}). Stopped without substituting another model.`)
    process.exit(2)
  }

  // Sort results deterministically.
  results.sort((a, b) => a.n - b.n || a.form.localeCompare(b.form) || a.run - b.run)

  const summarize = (list: WorkerRunResult[]) => {
    const passed = list.filter(r => r.ok).length
    const leftOut = list.filter(r => !r.ok && r.leftOut).length
    const wrong = list.filter(r => !r.ok && !r.leftOut).length
    const todosMade = list.reduce((acc, r) => acc + r.newTodoCount, 0)
    const needlessTodos = list.reduce((acc, r) => acc + r.needlessTodoCount, 0)
    const needlessTodoRuns = list.filter(r => r.needlessTodoCount > 0).length
    return { total: list.length, passed, leftOut, wrong, todosMade, needlessTodos, needlessTodoRuns }
  }
  const allSum = summarize(results)
  const firstSum = summarize(results.filter(r => r.form === "first"))
  const laterSum = summarize(results.filter(r => r.form === "later"))
  const olderSum = summarize(results.filter(r => !isTodoNote(r.n)))
  const todoNotesSum = summarize(results.filter(r => isTodoNote(r.n)))

  console.log("\n--- Results table ---\n")
  console.log(formatNotesTable(selectedNotes, results, opts.runs, forms))
  console.log("\n--- Totals ---")
  if (forms.includes("first")) console.log(`First turn: ${firstSum.passed}/${firstSum.total} passed, ${firstSum.leftOut} left out, ${firstSum.wrong} wrongly understood`)
  if (forms.includes("later")) console.log(`Later turn: ${laterSum.passed}/${laterSum.total} passed, ${laterSum.leftOut} left out, ${laterSum.wrong} wrongly understood`)
  console.log(`Overall:    ${allSum.passed}/${allSum.total} passed, ${allSum.leftOut} left out, ${allSum.wrong} wrongly understood`)
  if (olderSum.total > 0) {
    console.log(`Other notes (#1-#46 and #50-#66) needless to-dos: ${olderSum.needlessTodos} across ${olderSum.needlessTodoRuns}/${olderSum.total} runs`)
  }
  if (todoNotesSum.total > 0) {
    console.log(`To-do notes #47-#49: ${todoNotesSum.passed}/${todoNotesSum.total} passed (${todoNotesSum.todosMade} to-dos stored)`)
  }

  const summary = {
    srcDir,
    rev,
    model,
    modelSource: source,
    runs: opts.runs,
    forms,
    rawDir,
    sizes,
    totals: { overall: allSum, first: firstSum, later: laterSum, older: olderSum, todoNotes: todoNotesSum },
    results,
  }
  const summaryPath = opts.jsonOut ?? join(rawDir, "summary.json")
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2))
  console.log(`\nSummary saved: ${summaryPath}`)
}

if (import.meta.main) await main()
