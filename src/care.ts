/**
 * The nightly care of a workspace. "tidy" joins doubles and drops what is outdated, "improve" reviews quest history
 * and proposes at most three changes: Leader skills/memory (applied with Undo) or setting/Ichor suggestions (cards in chat).
 * The agent only says what to change. Ichor checks everything, drops what cannot be checked, and never applies suggestions by itself.
 */
import { activityTask } from "./agents/delivered-activity.ts"
import { canRun, modelList } from "./catalog.ts"
import { checkCutChange, CUT_PATH, cutRows, formatCutSection } from "./cut.ts"
import { history, tell } from "./history.ts"
import * as home from "./home.ts"
import { block, line, looksSecret, NOTE, same, SKILL, SKILLS, tag } from "./leaders.ts"
import {
  addGodNote,
  buildLearnPrompt,
  collectSources,
  formatSourceLabels,
  hasNewSources,
  isGuestQuest,
  isProvedForSkill,
  type LessonContext,
  loadLearnContext,
  NOTHING_TO_LEARN,
  resolveSources,
} from "./lessons.ts"
import { FLASH_ANGEL as routineFlash } from "./model-list.ts"
import { LIMIT, limitHit, pick, spent } from "./models.ts"
import { memoryRoom } from "./level.ts"
import { threadEvidence } from "./thread-retention.ts"
import { interrupt, original, reportRestart, type Launch } from "./schedule-recovery.ts"
import { pickScheduleModel, preferredRoutineFlash } from "./schedule-model.ts"
import { positiveCatalogServers } from "./task-routing-match.ts"
import { allowed, crowd, place, room } from "./servers.ts"
import { recoverQuestThreads } from "./thread-pending.ts"
import { all, automationPaused, confirmWrite, get, manualOnly, newId, remove, save } from "./store.ts"
import {
  careLine,
  existingSuggestions,
  postSuggestion,
  prepare,
  promptLine,
  TIERS,
} from "./suggest.ts"
import * as t3 from "./t3.ts"
import {
  buildTidyPrompt,
  type FolderTidyContext,
  loadFolderForTidy,
  loadOwnerAddedLines,
  ownerMessagesFor,
  peekFolderForTidy,
  planTighten,
  type ProtectedItem,
  protectedInFile,
  protectedInMemory,
  tidyHash,
} from "./tighten.ts"
import type { Leader, Memory, Project, Routine, Run, Server, Skill, Suggest } from "./types.ts"

const LOOK_MS = 3_000
const LONGEST_MS = 10 * 60_000
const MAX_ROUTINES = 40

type Care = Routine["kind"]
type Owner = { kind: "project" | "leader"; id: string; name: string; level?: number; memory: Memory[]; skills: Skill[] }
type Part<T> = { before: T[]; after: T[] }
type Undo = { id: string; memory?: Part<Memory>; skills?: Part<Skill> }

const leaders = (p: string) => all("leader").filter(l => l.project === p && !l.archived).sort((a, b) => a.at - b.at)
const owners = (p: Project): Owner[] => [
  { kind: "project", id: p.id, name: p.name, memory: get("project", p.id)?.memory ?? [], skills: [] },
  ...leaders(p.id).map((l: Leader) => ({ kind: "leader" as const, id: l.id, name: l.name, level: l.level, memory: l.memory, skills: l.skills })),
]
function ofProject(p: string, kind: Care) {
  const list = all("routine").filter(r => r.project === p && r.kind === kind)
  // Multiple Run now requests can finish in one millisecond. Prefer the last insertion on ties.
  if (kind === "threads") list.reverse()
  return list.sort((a, b) => b.at - a.at)
}

/** Keep the newest 40 per kind and workspace, plus outstanding work and its evidence. */
export function pruneRoutines(project: string, kind: Care) {
  const list = ofProject(project, kind).filter(r => !r.lifecyclePending)
  if (list.length <= MAX_ROUTINES) return
  const protectedIds = kind === "threads" ? threadEvidence(list, MAX_ROUTINES) : undefined
  for (const r of list.slice(MAX_ROUTINES)) {
    if (r.state === "running" || r.pendingThread || r.routineLaunch || protectedIds?.has(r.id)) continue
    remove("routine", r.id)
  }
}

const QUEST_BUSY: Partial<Record<string, string>> = {
  posted: "is waiting to be planned",
  planning: "is being planned",
  working: "is being built",
  judging: "is with the Angel",
  pushing: "is being pushed",
  going: "is going live",
}

/** Returns a plain reason why the workspace is not quiet, or undefined when it is ready for care. */
export function idle(p: Project, opts?: { force?: boolean }): string | undefined {
  const cur = get("project", p.id) ?? p
  const turns = [cur.god, cur.memberGod]
  if (turns.some(r => r && !r.ended)) return "The God is in a turn"
  if (all("routine").some(r => r.project === p.id && r.state === "running")) return "Another routine is running here"
  if (opts?.force) return undefined
  const quests = all("quest").filter(q => q.project === p.id).sort((a, b) => a.n - b.n)
  const active = quests.find(q => QUEST_BUSY[q.state])
  if (active) return `Quest ${active.n} ${QUEST_BUSY[active.state]}`
  const byId = new Map(quests.map(q => [q.id, q]))
  const runningTask = all("task").find(t => t.state === "running" && byId.has(t.quest) && activityTask(byId.get(t.quest), t).state === "running")
  if (runningTask) {
    const q = byId.get(runningTask.quest)
    return q ? `Quest ${q.n} is being built` : "A task is running"
  }
  return undefined
}

/** Why there is nothing to do, or nothing. */
export function nothing(p: Project, kind: Care) {
  if (kind === "tidy") {
    const peek = peekFolderForTidy(p)
    // When the folder is configured but not yet synced into cache, defer to start() so it can refresh first.
    if (peek.state === "unloaded") return undefined
    const listOwners = owners(p)
    const hash = tidyHash(buildTidyPrompt(listOwners, peek.files))
    const lastDone = ofProject(p.id, "tidy").find(r => r.state === "done" && r.seen)
    if (lastDone && lastDone.seen === hash) return "Nothing has changed since the last time."
    if (!listOwners.some(o => o.memory.length > 1) && !peek.files.length) return "There is nothing to tidy yet."
    return undefined
  }
  return hasNewSources(p) ? undefined : NOTHING_TO_LEARN
}

// --- What the agent is asked ---

function clipSection(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 12)).trimEnd()}\n…(trimmed)`
}

function historyReport(p: Project, max: number): string {
  const quests = all("quest").filter(q => !isGuestQuest(q))
  const h = history(quests, all("task"), p.id)
  let out = tell(h)
  if (out.length <= max) return out
  // Keep Comparison, Legend and Reasons intact by showing fewer quest rows.
  for (let n = Math.min(h.quests.length, 40); n >= 0; n = n > 10 ? n - 5 : n - 1) {
    out = tell({ ...h, quests: h.quests.slice(0, n) })
    if (out.length <= max) return out
  }
  return clipSection(out, max)
}

function pastDecisions(p: Project, includeCut = false): string {
  const lines: string[] = []
  for (const m of existingSuggestions(p.id)) {
    if (m.suggest) lines.push(promptLine(m.suggest))
  }
  for (const r of ofProject(p.id, "improve").filter(r => r.state === "undone").slice(0, 10)) {
    for (const c of r.changes ?? []) {
      if (!c.startsWith("Suggested:")) lines.push(`- [taken back] ${c}`)
    }
  }
  if (includeCut) {
    for (const tb of home.takenBackCut()) {
      lines.push(`- [taken back] ${tb.why}`)
    }
  }
  for (const r of ofProject(p.id, "improve").filter(r => r.state === "done").slice(0, 5)) {
    for (const c of r.changes ?? []) {
      if (!c.startsWith("Suggested:")) lines.push(`- [done] ${c}`)
    }
  }
  return lines.length ? lines.join("\n") : "None yet."
}

const MODEL_KIND_LINE = `- {"kind":"model","tier":"god|leader|party|judge|helper","model":"provider/model:effort","why":"short reason","source":["ID"]} (tier "judge" is the Angel)`

function buildImproveMessage(p: Project, ctx: LessonContext, folderSkills?: readonly home.SkillSummary[]): string {
  const presentModels = TIERS.map(t => `${t}: ${p.models[t] || "(none)"}`).join("\n")
  const cutSkill = home.readCached(CUT_PATH)
  const rows = cutSkill !== undefined ? cutRows(all("quest").filter(q => !isGuestQuest(q)), all("task"), p.id) : []
  const cut = cutSkill !== undefined && rows.length ? formatCutSection(cutSkill, rows, 6_500) : undefined
  return buildLearnPrompt(p, ctx, {
    modelKindLine: MODEL_KIND_LINE,
    pastDecisions: pastDecisions(p, !!cut),
    cut,
    historyReport: max => historyReport(p, max),
    presentModels,
    folderSkills,
  })
}

export function ask(p: Project, kind: Care): string {
  if (kind === "tidy") {
    const peek = peekFolderForTidy(p)
    return buildTidyPrompt(owners(p), peek.files)
  }
  return buildImproveMessage(p, collectSources(p))
}

// --- What is taken from the answer ---

const list = (x: unknown) => (Array.isArray(x) ? x.slice(0, 100) : []) as any[]
const short = (text: string) => (text.length > 120 ? `${text.slice(0, 119)}…` : text)
const newest = <T extends { at: number; used?: number }>(items: T[], most: number) =>
  items.length <= most ? items : items.filter(x => new Set([...items].sort((a, b) => (b.used ?? b.at) - (a.used ?? a.at)).slice(0, most)).has(x))

function tidy(p: Project, r: Routine, a: any) {
  const beforeList = owners(p)
  const wsMsgs = ownerMessagesFor(p.id)
  const ownerProtected = new Map<string, ProtectedItem[]>(
    beforeList.map(o => [o.id, protectedInMemory(o.memory, wsMsgs)]),
  )
  const prefix = `suggest-${r.id}-`
  const prior = existingSuggestions(p.id).filter(m => !m.id.startsWith(prefix)).map(m => m.suggest!)
  const plan = planTighten({
    owners: beforeList,
    ownerProtected,
    files: [],
    answer: (a && typeof a === "object" ? a : {}) as Record<string, unknown>,
    priorSuggestions: prior,
  })
  const next: Owner[] = plan.nextOwners.map(no => {
    const orig = beforeList.find(x => x.id === no.id)!
    return { ...orig, memory: no.memory }
  })
  return { changes: plan.changes, next, suggestions: plan.rules, cut: undefined }
}

function improve(p: Project, r: Routine, a: any, ctx?: LessonContext) {
  const changes: string[] = []
  const next = new Map<string, Owner>()
  const suggestions: Suggest[] = []
  const allOwners = owners(p)
  const cutSkill = home.readCached(CUT_PATH)
  const cutTable = cutSkill !== undefined ? cutRows(all("quest").filter(q => !isGuestQuest(q)), all("task"), p.id) : []
  const cutNums = new Set(cutTable.map(row => row.n))
  const cutTakenBack = cutSkill !== undefined ? home.takenBackCut() : []
  let cut: { op: home.ChangeOp; why: string; changeLine: string } | undefined
  const lessonCtx = ctx ?? collectSources(p)
  const rawItems = Array.isArray(a?.changes)
    ? list(a.changes)
    : Array.isArray(a?.skills)
      ? list(a.skills).map(x => (x && typeof x === "object" ? { kind: "skill", ...x } : x))
      : []

  let taken = 0
  for (const x of rawItems) {
    if (taken >= 3) break
    if (!x || typeof x !== "object") continue
    if (typeof x.why === "string" && looksSecret(x.why)) continue
    const matched = resolveSources(x.source, lessonCtx.sources)
    if (!matched) continue
    const { labels: fromLabels, text: fromText } = formatSourceLabels(matched)
    if (!fromText || looksSecret(fromText)) continue
    const why = line(x.why, 160)
    const reason = why ? `${why}; from ${fromText}` : `from ${fromText}`

    if (x.kind === "skill") {
      const o = allOwners.find(o => o.kind === "leader" && (o.id === x.leader || tag(o.id) === x.leader))
      const name = line(x.name, 60), text = block(x.text, SKILL)
      if (!o || !name || !text) continue
      const now = next.get(o.id) ?? o
      const old = now.skills.find(s => same(s.name, name))
      if (old?.text === text || (!old && now.skills.length >= SKILLS)) continue
      // A changed skill has to be tried again.
      const skill: Skill = { id: old?.id ?? newId(), name, text, from: fromText, tried: 0, at: Date.now() }
      next.set(o.id, { ...now, skills: old ? now.skills.map(s => s === old ? skill : s) : [...now.skills, skill] })
      changes.push(`${o.name}: ${old ? "changed" : "new"} skill "${name}" (${reason})`)
      taken++
      continue
    }

    if (x.kind === "memory") {
      const o = allOwners.find(o => o.kind === "leader" && (o.id === x.leader || tag(o.id) === x.leader))
      const text = line(x.text, NOTE)
      if (!o || !text) continue
      const now = next.get(o.id) ?? o
      if (now.memory.some(m => same(m.text, text))) continue
      const note: Memory = { id: newId(), text, from: fromText, at: Date.now() }
      const memory = newest([...now.memory, note], memoryRoom(now.level ?? 1))
      if (!memory.includes(note)) continue
      next.set(o.id, { ...now, memory })
      changes.push(`${o.name}: remembered "${short(text)}" (${reason})`)
      taken++
      continue
    }

    if (x.kind === "god") {
      const o = allOwners.find(o => o.kind === "project" && o.id === p.id)
      const text = line(x.text, NOTE)
      if (!o || !text) continue
      const now = next.get(o.id) ?? o
      const note: Memory = { id: newId(), text, from: fromText, at: Date.now() }
      const memory = addGodNote(now.memory, note)
      if (!memory) continue
      next.set(o.id, { ...now, memory })
      changes.push(`${o.name} (God): remembered "${short(text)}" (${reason})`)
      taken++
      continue
    }

    if (x.kind === "folder-skill") {
      if (!isProvedForSkill(matched)) continue
      const s = prepare(p, { ...x, kind: "skill", from: fromLabels }, suggestions, r.id)
      if (!s) continue
      suggestions.push(s)
      changes.push(`${careLine(s)} [from ${fromText}]`)
      taken++
      continue
    }

    if (x.kind === "model" || x.kind === "servers" || x.kind === "wish") {
      const s = prepare(p, x, suggestions, r.id)
      if (!s) continue
      suggestions.push(s)
      changes.push(`${careLine(s)} [from ${fromText}]`)
      taken++
      continue
    }

    if (x.kind === "cut") {
      if (cut || cutSkill === undefined || !cutNums.size) continue
      const checked = checkCutChange(x, cutSkill, cutNums, cutTakenBack, home.parseSkill)
      if (!checked.ok) continue
      const op: home.ChangeOp = { op: "replace", path: CUT_PATH, old: checked.proposal.old, text: checked.proposal.next }
      const saveWhy = `Update cut-a-wish: ${checked.proposal.why}`
      if (!home.checkSave([op], saveWhy, "Ichor").ok) continue
      cut = { op, why: saveWhy, changeLine: checked.proposal.changeLine }
      changes.push(checked.proposal.changeLine)
      taken++
    }
  }

  return { changes, next: [...next.values()], suggestions, cut }
}

/** Memory and skills only: the rest of a document is never taken from the agent. */
function put(kind: "project" | "leader", id: string, parts: { memory?: Memory[]; skills?: Skill[] }) {
  const doc = get(kind, id)
  if (!doc) return
  if (kind === "project") save("project", { ...(doc as Project), ...(parts.memory && { memory: parts.memory }) })
  else save("leader", { ...(doc as Leader), ...(parts.memory && { memory: parts.memory }), ...(parts.skills && { skills: parts.skills }) })
}

export function apply(p: Project, r: Routine, a: object, learnCtx?: LessonContext) {
  const beforeList = owners(p)
  const { changes, next, suggestions, cut } = r.kind === "tidy" ? tidy(p, r, a) : improve(p, r, a, learnCtx)
  const undo: NonNullable<Routine["undo"]> = []
  for (const o of next) {
    const before = beforeList.find(x => x.id === o.id)!
    const part: Undo = { id: o.id }
    if (o.memory !== before.memory) part.memory = { before: before.memory, after: o.memory }
    if (o.skills !== before.skills) part.skills = { before: before.skills, after: o.skills }
    if (!part.memory && !part.skills) continue
    undo.push({ kind: o.kind, doc: part })
    put(o.kind, o.id, { memory: part.memory?.after, skills: part.skills?.after })
  }
  for (let i = 0; i < suggestions.length; i++) {
    postSuggestion(p, r.id, i + 1, suggestions[i]!)
  }
  if (cut) {
    const saved = home.queueSave([cut.op], cut.why, "Ichor", `cut-${r.id}`)
    if (!saved.ok || !saved.inserted) {
      const idx = changes.indexOf(cut.changeLine)
      if (idx >= 0) changes.splice(idx, 1)
    }
  }
  const clipped = changes.slice(0, 40)
  return {
    changes: clipped,
    undo: undo.length ? undo : undefined,
    ...(r.kind === "improve" && clipped.length === 0 ? { why: NOTHING_TO_LEARN } : {}),
  }
}

async function applyTidy(p: Project, r: Routine, a: object, ctx?: FolderTidyContext) {
  const cur = get("project", p.id) ?? p
  const folder = ctx ?? await loadFolderForTidy(cur)
  const beforeList = owners(cur)
  const wsMsgs = ownerMessagesFor(cur.id)
  const allMsgs = folder.files.some(f => f.shared) ? ownerMessagesFor(cur.id, true) : wsMsgs
  const ownerProtected = new Map<string, ProtectedItem[]>(
    beforeList.map(o => [o.id, protectedInMemory(o.memory, wsMsgs)]),
  )

  const filesWithProt = await Promise.all(
    folder.files.map(async f => {
      const added = await loadOwnerAddedLines(f.path)
      const msgs = f.shared ? allMsgs : wsMsgs
      return { ...f, protected: protectedInFile(f.text, msgs, added) }
    }),
  )

  if (!current(r)) throw new Error("Care no longer owns this run.")
  const prefix = `suggest-${r.id}-`
  const prior = existingSuggestions(cur.id).filter(m => !m.id.startsWith(prefix)).map(m => m.suggest!)
  const plan = planTighten({
    owners: beforeList,
    ownerProtected,
    files: filesWithProt,
    answer: (a && typeof a === "object" ? a : {}) as Record<string, unknown>,
    priorSuggestions: prior,
    folderNote: folder.note,
  })

  let savedFolder: Routine["folder"]
  let changes = [...plan.changes]
  const appliedFileMap = new Map(folder.files.map(f => [f.path, f.text]))

  if (plan.fileChanges.length > 0) {
    const saveId = `care-${r.id}`
    const ops: home.ChangeOp[] = plan.fileChanges.map(fc => ({
      op: "write",
      path: fc.path,
      text: fc.after,
      ...(folder.version !== undefined && { base: folder.version }),
    }))
    const saveRes = await home.save(ops, `Tighten instructions for ${cur.name}`, "Ichor's care", saveId, { strict: true })
    if (!current(r)) throw new Error("Care no longer owns this run.")
    if (saveRes.ok && saveRes.pushed) {
      savedFolder = { save: saveId }
      for (const fc of plan.fileChanges) appliedFileMap.set(fc.path, fc.after)
    } else {
      const editedPaths = new Set(plan.fileChanges.map(fc => fc.path))
      changes = changes.filter(c => ![...editedPaths].some(path => c.startsWith(`${path}: `)))
      const why = !saveRes.ok ? saveRes.error : (saveRes.offline || "did not answer")
      changes.push(`God's folder could not be saved (${why}); tightened memory only.`)
    }
  }

  const undo: NonNullable<Routine["undo"]> = []
  for (const no of plan.nextOwners) {
    const before = beforeList.find(x => x.id === no.id)!
    if (no.memory === before.memory) continue
    const part: Undo = { id: no.id, memory: { before: before.memory, after: no.memory } }
    undo.push({ kind: no.kind, doc: part })
    put(no.kind, no.id, { memory: no.memory })
  }
  for (let i = 0; i < plan.rules.length; i++) {
    postSuggestion(cur, r.id, i + 1, plan.rules[i]!)
  }

  const afterProj = get("project", cur.id) ?? cur
  const afterFiles = folder.files.map(f => ({ ...f, text: appliedFileMap.get(f.path) ?? f.text }))
  const seen = tidyHash(buildTidyPrompt(owners(afterProj), afterFiles))

  return {
    changes: changes.slice(0, 40),
    undo: undo.length ? undo : undefined,
    ...(savedFolder && { folder: savedFolder }),
    seen,
  }
}

/** The same content. That a note was used or a skill tried since does not count as a change. */
const content = (x: (Memory | Skill)[]) => JSON.stringify(x.map(i => [i.id, "name" in i ? i.name : "", i.text]))

function computeMemoryUndoParts(r: Routine) {
  return (r.undo ?? []).map(u => {
    const kind = u.kind as "project" | "leader", part = u.doc as Undo
    const now = get(kind, part.id) as { memory?: Memory[]; skills?: Skill[] } | undefined
    if (!now || (part.memory && content(now.memory ?? []) !== content(part.memory.after)) || (part.skills && content(now.skills ?? []) !== content(part.skills.after)))
      throw new Error("It cannot be taken back: the memory or the skills have changed since.")
    // What happened to a note or skill since, such as a use, stays.
    const backMem = (old: Memory[], cur: Memory[]) => old.map(o => {
      const c = cur.find(x => x.id === o.id && x.text === o.text)
      return c?.used !== undefined ? { ...o, used: c.used } : o
    })
    const backSkill = (old: Skill[], cur: Skill[]) => old.map(o => {
      const c = cur.find(x => x.id === o.id && x.text === o.text)
      return c ? { ...o, tried: c.tried } : o
    })
    return { kind, id: part.id, memory: part.memory && backMem(part.memory.before, now.memory ?? []), skills: part.skills && backSkill(part.skills.before, now.skills ?? []) }
  })
}

async function undoWithFolder(r: Routine): Promise<Routine> {
  // Pre-validate memory/skills before touching the folder so a memory conflict never leaves a half-reverted state.
  if (r.undo?.length) computeMemoryUndoParts(r)

  const st = home.status()
  if (st.state === "off") throw new Error("The God's folder is turned off.")
  if (st.pending > 0) throw new Error("Cannot take back a change while there are unsent saves or the folder is offline.")

  const entries = await home.history()
  const match = entries.find(e => e.saveId === r.folder!.save)
  if (!match) throw new Error("Could not find this care save in the God's folder history.")

  const tb = await home.takeBack(match.commit, "Ichor's care")
  if (!tb.ok) throw new Error(tb.error)

  const freshR = get("routine", r.id)
  if (!freshR || freshR.state !== "done") throw new Error("There is nothing to take back here.")
  const parts = freshR.undo?.length ? computeMemoryUndoParts(freshR) : []
  for (const x of parts) put(x.kind, x.id, x)
  return save("routine", { ...freshR, state: "undone", undoneAt: Date.now() })
}

/**
 * Takes back a done routine. Runs synchronously and returns `Routine` when there is no folder save
 * (matching legacy sync callers); returns `Promise<Routine>` when reverting a folder save first.
 */
export function undo(routine: Routine | string): Routine {
  const r = get("routine", typeof routine === "string" ? routine : routine.id)
  if (!r || r.state !== "done" || (!r.undo?.length && !r.folder?.save)) throw new Error("There is nothing to take back here.")
  if (r.kind === "fresh") {
    const parts = (r.undo ?? []).map(u => {
      const kind = u.kind as "project" | "leader", part = u.doc as Undo
      const now = get(kind, part.id) as { memory?: Memory[] } | undefined
      if (!now) throw new Error("There is nothing to take back here.")
      if (!part.memory) return { kind, id: part.id }
      const merged: Memory[] = []
      const addUnique = (m: Memory) => {
        if (!merged.some(x => x.id === m.id || same(x.text, m.text))) merged.push(m)
      }
      for (const m of part.memory.before) addUnique(m)
      for (const m of now.memory ?? []) addUnique(m)
      return { kind, id: part.id, memory: merged }
    })
    for (const x of parts) put(x.kind, x.id, x)
    return save("routine", { ...r, state: "undone", undoneAt: Date.now() })
  }
  if (r.folder?.save) {
    return undoWithFolder(r) as unknown as Routine
  }
  const parts = computeMemoryUndoParts(r)
  for (const x of parts) put(x.kind, x.id, x)
  return save("routine", { ...r, state: "undone", undoneAt: Date.now() })
}

// --- The run ---

const update = (r: Routine, change: Partial<Routine>) => save("routine", { ...(get("routine", r.id) ?? r), ...change })

/** Own servers only: care is never worth renting a machine. */
export function ownServer(p: Project) {
  const own = all("server").filter(s => !s.rented && allowed(p, s) && room(s) > 0)
  if (!own.length) return
  const s = place({ ...p, rule: "only", servers: own.map(s => s.id) })
  return "full" in s ? undefined : s
}

// Keep the real scheduler, storage barriers and model selection in transport tests.
export const careTransport = {
  start: t3.start, find: t3.findRoutineLaunch, look: t3.look, settle: t3.settle,
  delay: () => Bun.sleep(LOOK_MS),
}

const active = new Set<string>()
const current = (r: Routine) => r.state === "running" && get("routine", r.id) === r
  && !!get("project", r.project) && !get("project", r.project)?.archived

function eligibleOwn(p: Project, model: string, pool = all("server")) {
  return positiveCatalogServers(model, pool.filter(s => s.on && !s.rented && allowed(p, s)),
    { list: modelList(), canRun }, Date.now())
}

// Only the scheduler opts in. A retry without a request predates selection and keeps ordinary care.
type Dispatch = { previous?: Routine }

function flashOn(p: Project, server: Server) {
  return preferredRoutineFlash(p, "helper", m => eligibleOwn(p, m, [server]).length > 0, server)
}

function placement(p: Project, model?: string, dispatch?: Dispatch): { server: Server; preferred?: string } | { wait: string } {
  if (!model) {
    if (dispatch && (!dispatch.previous || dispatch.previous.routineRequestedModel === routineFlash)) {
      const own = eligibleOwn(p, routineFlash).filter(s => flashOn(p, s) === routineFlash)
      if (own.length) {
        const server = place({ ...p, rule: "only", servers: own.map(s => s.id) }, undefined, routineFlash, undefined, true)
        if (!("full" in server)) return { server, preferred: routineFlash }
      }
    }
    const server = ownServer(p)
    return server ? { server } : { wait: "No own server has room" }
  }
  const own = eligibleOwn(p, model)
  const choice = pickScheduleModel(p, "helper", model, m => m === model && own.length > 0)
  if ("wait" in choice) return { wait: `${model}: ${choice.wait}` }
  const server = place({ ...p, rule: "only", servers: own.map(s => s.id) }, undefined, model,
    s => !("wait" in pickScheduleModel(p, "helper", model, () => true, s)), true)
  return "full" in server ? { wait: `${model}: ${server.full}` } : { server }
}

export function placementWait(p: Project, model?: string, dispatch?: Dispatch) {
  const at = placement(p, model, dispatch)
  if ("wait" in at) return at.wait
}

// T3 holds a reservation while it calls the guard. Do not charge that slot twice.
function permitted(p: Project, server: Server, model?: string, preferred?: string) {
  const s = get("server", server.id), live = get("project", p.id)
  if (!live || live.archived || live.url !== p.url || live.branch !== p.branch || !s?.on || s.rented ||
      s.ssh !== server.ssh || s.proxied !== server.proxied || !allowed(live, s)) return false
  const load = crowd(s.id)
  if (!room(s, undefined, { ...load, memoryPending: Math.max(0, load.memoryPending - 1) })) return false
  if (preferred) return flashOn(live, s) === preferred
  return !model || !("wait" in pickScheduleModel(live, "helper", model,
    m => m === model && eligibleOwn(live, model, [s]).length > 0, s))
}

/** Waits for the answer of the run, then changes what it said. Also used to go on after a restart. */
async function finish(r: Routine, run: Run, tidyCtx?: FolderTidyContext, learnCtx?: LessonContext) {
  let link = run.link, silent = 0, stopped = false
  try {
    for (;;) {
      await careTransport.delay()
      if (!current(r)) { stopped = true; return }
      const l = await careTransport.look(run).catch(e => ({ state: "unknown" as const, text: "", link, why: String(e) }))
      link = l.link || link
      const p = get("project", r.project)
      if (!current(r)) { stopped = true; return }
      silent = l.state === "unknown" ? silent || Date.now() : 0
      if ((r.routineModel || r.routineRequestedModel) && silent) {
        // Losing contact with an accepted thread does not authorize another submission.
        stopped = true
        return waitingForLaunch(r, `Waiting for ${run.model} on ${run.server}. Restore server access to resume this thread.`)
      }
      if (silent && Date.now() - silent > 180_000) throw new Error(`${run.server} did not answer for three minutes.`)
      // A thread that has just been started can look finished before it began.
      const busy = l.state === "busy" || l.state === "unknown" || (l.state === "done" && !l.text && Date.now() - run.started < 20_000)
      if (busy) {
        if (Date.now() - run.started < LONGEST_MS) continue
        await t3.stop(run).catch(() => {})
        throw new Error("The agent took longer than ten minutes.")
      }
      if (limitHit(l, run.model)) {
        spent(run.model, l.why)
        throw new Error(`${run.model} reached its limit.`)
      }
      if (l.state === "asks") {
        await t3.stop(run).catch(() => {})
        throw new Error(l.why ?? "The agent waited for an answer that Ichor cannot give.")
      }
      if (l.state === "failed") throw new Error(l.why ?? "The agent failed.")
      const a = t3.answer<object>(l.text)
      if (!p) throw new Error("The workspace is gone.")
      if (p.archived || get("routine", r.id)?.state !== "running") { stopped = true; return }
      if (!a || !(r.kind === "tidy" ? "join" in a || "drop" in a || "edits" in a : "changes" in a || "skills" in a))
        throw new Error("The agent did not answer in the form that was asked.")
      if (r.kind !== "tidy" && !learnCtx) learnCtx = (await loadLearnContext(p)).ctx
      if (!current(r)) { stopped = true; return }
      const done = r.kind === "tidy"
        ? await applyTidy(p, r, a, tidyCtx)
        : apply(p, r, a, learnCtx)
      if (!current(r)) { stopped = true; return }
      const ended = Math.max(Date.now(), r.at)
      const saved = update(r, { state: "done", ended, why: undefined, retryAt: undefined, run: { ...run, link, ended }, ...done })
      pruneRoutines(r.project, r.kind)
      return saved
    }
  } catch (e) {
    if (!current(r)) { stopped = true; return }
    const ended = Math.max(Date.now(), r.at)
    const saved = update(r, { state: "failed", ended, run: { ...run, link, ended }, why: String(e instanceof Error ? e.message : e).slice(0, 300) })
    pruneRoutines(r.project, r.kind)
    return saved
  } finally {
    if (!stopped) {
      // A restart must see the result before the thread disappears from launch lookup.
      await confirmWrite("routine", r.id)
      await careTransport.settle({ ...run, link })
    }
  }
}

async function start(r: Routine, p: Project, server: Server, dispatch?: Dispatch) {
  let message = ""
  let tidyCtx: FolderTidyContext | undefined
  let learnCtx: LessonContext | undefined
  if (r.kind === "tidy") {
    const curP = get("project", p.id) ?? p
    if (curP.archived || get("routine", r.id)?.state !== "running") return
    tidyCtx = await loadFolderForTidy(curP)
    const freshP = get("project", p.id) ?? curP
    if (!current(r)) return
    const listOwners = owners(freshP)
    message = buildTidyPrompt(listOwners, tidyCtx.files)
    const hash = tidyHash(message)
    const lastDone = ofProject(freshP.id, "tidy").find(x => x.id !== r.id && x.state === "done" && x.seen)
    if (lastDone && lastDone.seen === hash) {
      const saved = update(r, { state: "done", ended: Math.max(Date.now(), r.at), changes: [], why: "Nothing has changed since the last time.", seen: hash })
      pruneRoutines(r.project, r.kind)
      return saved
    }
    if (!listOwners.some(o => o.memory.length > 1) && !tidyCtx.files.length) {
      const saved = update(r, { state: "done", ended: Math.max(Date.now(), r.at), changes: tidyCtx.note ? [tidyCtx.note] : [], why: "There is nothing to tidy yet." })
      pruneRoutines(r.project, r.kind)
      return saved
    }
  } else {
    const curP = get("project", p.id) ?? p
    if (curP.archived || get("routine", r.id)?.state !== "running") return
    const loaded = await loadLearnContext(curP)
    const freshP = get("project", p.id) ?? curP
    if (!current(r)) return
    learnCtx = loaded.ctx
    if (!learnCtx.hasFresh) {
      const saved = update(r, { state: "done", ended: Math.max(Date.now(), r.at), changes: [], why: NOTHING_TO_LEARN })
      pruneRoutines(r.project, r.kind)
      return saved
    }
    message = buildImproveMessage(freshP, learnCtx, loaded.folderSkills)
  }
  if (!current(r)) return
  const live = get("project", p.id)!
  // Loading the folder can outlast a listing, a capacity change or a policy edit.
  const target = dispatch && !r.routineModel ? placement(live, undefined, dispatch) : { server, preferred: undefined }
  if ("wait" in target) return update(r, { state: "failed", ended: Math.max(Date.now(), r.at), why: target.wait })
  return submit(r, p, target.server, message, tidyCtx, learnCtx, dispatch, target.preferred)
}

async function submit(r: Routine, p: Project, server: Server, message: string, tidyCtx?: FolderTidyContext,
  learnCtx?: LessonContext, dispatch?: Dispatch, preferred?: string): Promise<Routine | undefined> {
  const live = get("project", p.id)!
  const prior = dispatch?.previous?.routineRequestedModel
  const choice = r.routineModel ? pickScheduleModel(live, "helper", r.routineModel,
    m => m === r.routineModel && eligibleOwn(live, m, [server]).length > 0, server)
    : preferred ? { model: preferred } : pick(live, "helper", { wanted: prior === routineFlash ? undefined : prior })
  let submitted = false
  let run: Run
  try {
    if ("wait" in choice) throw new Error(choice.wait)
    const title = `[CARE] ${p.name}: ${r.kind === "tidy" ? "Tidy up" : "Improve"}`
    const launch = { server: server.id, title: `${title.slice(0, 74)} · ${r.id}`,
      model: choice.model, branch: `ichor/care-${r.id}` }
    const guard = () => current(r) && permitted(p, server, r.routineModel, preferred)
    r = update(r, { ...(dispatch && { routineRequestedModel: choice.model }), routineLaunch: { ...launch, submitted: false } })
    await confirmWrite("routine", r.id)
    if (!guard()) throw new t3.SendCancelled("Workspace permissions or server availability changed. Check the selected model and server.")
    const beforeSubmit = async () => {
      if (!guard()) throw new t3.SendCancelled()
      r = update(r, { routineLaunch: { ...launch, submitted: true } })
      await confirmWrite("routine", r.id)
      if (!guard()) throw new t3.SendCancelled()
      submitted = true
    }
    run = await careTransport.start(server, p, { ...launch, message, base: `origin/${p.branch}`,
      exactRoutine: !!(r.routineModel || preferred), guard, beforeSubmit })
  } catch (e) {
    if (!current(r)) return
    if (e instanceof t3.WorkerStartUnknown || (submitted && !(e instanceof t3.WorkerStartRefused || e instanceof t3.SendCancelled))) {
      return waitingForLaunch(r)
    }
    if ("model" in choice && e instanceof Error && LIMIT.test(e.message, choice.model)) spent(choice.model, e.message)
    // A definite refusal before submission can still take the ordinary path once.
    if (preferred && !submitted && (e instanceof t3.WorkerStartRefused || e instanceof t3.SendCancelled)) {
      const workspace = get("project", p.id)!
      const ordinary = ownServer(workspace)
      if (ordinary && workspace.url === p.url && workspace.branch === p.branch) {
        r = update(r, { routineLaunch: undefined, routineRequestedModel: undefined })
        return submit(r, p, ordinary, message, tidyCtx, learnCtx, dispatch)
      }
    }
    const why = String(e instanceof Error ? e.message : e)
    const saved = update(r, { state: "failed", routineLaunch: undefined, ended: Math.max(Date.now(), r.at),
      why: (r.routineModel ? `${r.routineModel}: ${why}` : why).slice(0, 300) })
    pruneRoutines(r.project, r.kind)
    return saved
  }
  if (!current(r)) {
    if (get("project", p.id)?.archived) await t3.stop(run).catch(() => {})
    return
  }
  return attach(r, run, tidyCtx, learnCtx)
}

function waitingForLaunch(r: Routine, reason?: string) {
  const launch = r.routineLaunch ?? r.run!
  const why = reason ?? `Checking whether ${launch.model} started on ${launch.server}. Restore server access to continue.`
  const saved = update(r, { why, retryAt: Date.now() + 60_000 })
  const id = r.kind === "tidy" ? "memory" : "learn"
  const schedule = get("schedule", id)
  if (schedule) save("schedule", { ...schedule, said: why })
  return saved
}

function exactRequest(r: Routine) {
  return r.routineModel ?? (r.routineRequestedModel === routineFlash ? routineFlash : undefined)
}

async function attach(r: Routine, run: Run, tidyCtx?: FolderTidyContext, learnCtx?: LessonContext) {
  const launch = r.routineLaunch!
  const exact = exactRequest(r)
  if ((exact && run.model !== exact) || run.server !== launch.server ||
      (run.branch && run.branch !== launch.branch)) {
    return waitingForLaunch(r, `Check the thread on ${launch.server}. Its identity did not match ${launch.model} on ${launch.branch}.`)
  }
  const saved = update(r, { run, routineLaunch: undefined, why: undefined, retryAt: undefined })
  return finish(saved, run, tidyCtx, learnCtx)
}

// The original document owns both the remote thread and any effects (including folder save IDs).
async function resume(r: Routine) {
  if (!current(r) || active.has(r.id)) return
  active.add(r.id)
  try {
    if (r.run) {
      const expected = exactRequest(r)
      if (expected && r.run.model !== expected) {
        return update(r, { why: `Check the saved thread. Expected ${expected}, received ${r.run.model}.` })
      }
      return await finish(r, r.run)
    }
    const launch = r.routineLaunch!
    const server = get("server", launch.server), p = get("project", r.project)!
    const run = server?.on && !server.rented && allowed(p, server)
      ? await careTransport.find(server, p, launch).catch(() => undefined) : undefined
    if (!current(r)) return
    if (run === undefined || (run === null && launch.submitted !== false)) return waitingForLaunch(r)
    if (run === null) {
      interrupt(update(r, { routineLaunch: undefined, retryAt: undefined }), Date.now(), r.pausedForDeploy)
      return
    }
    return await attach(r, run)
  } finally {
    active.delete(r.id)
  }
}

export async function resumeInterrupted(source: Routine) {
  if (get("routine", source.id) !== source || active.has(source.id) ||
      all("routine").some(r => r.project === source.project && r.state === "running")) return
  const saved = await resume(update(source, { state: "running", ended: undefined, retryAt: undefined }))
  if (saved) reportRestart(saved)
}

export function checkPending(now: number) {
  for (const r of all("routine")) {
    if (r.state !== "running" || (manualOnly && !r.manual) || (r.retryAt ?? 0) > now) continue
    if (!r.routineLaunch && !(r.run && (r.routineModel || r.routineRequestedModel) && r.retryAt)) continue
    void resume(r).then(saved => { if (saved) reportRestart(saved) }).catch(e => console.error("Care lookup failed", e))
  }
}

/** Starts a routine now. It throws when that cannot be, and `done` ends when the routine does. */
export function begin(p: Project, kind: Care, opts?: { at?: number } & Partial<Launch>, dispatch?: Dispatch) {
  if (get("project", p.id)?.archived ?? p.archived) throw new Error("This workspace is archived. Bring it back first.")
  if (kind !== "tidy" && kind !== "improve") throw new Error("There is no such routine.")
  if (all("routine").some(r => r.project === p.id && r.state === "running")) throw new Error("A routine of this workspace runs already.")
  const why = nothing(p, kind)
  if (why) throw new Error(why)
  const atServer = placement(p, opts?.routineModel, dispatch)
  if ("wait" in atServer) throw new Error(opts?.routineModel ? atServer.wait : "No own server has room now. Care never uses a rented one.")
  const at = opts?.at ?? Date.now()
  const routine = save("routine", { id: newId(), project: p.id, kind, state: "running", ...original(at, true), ...opts, at })
  pruneRoutines(p.id, kind)
  active.add(routine.id)
  return { routine, done: start(routine, p, atServer.server, dispatch).finally(() => active.delete(routine.id)) }
}

export function careNow(p: Project, kind: Care): Routine {
  const { routine, done } = begin(p, kind)
  done.catch(e => console.error("A routine failed", e))
  return routine
}

/** Picks up routines that were still running when Ichor stopped. Scheduling itself lives in src/schedules.ts. */
export function care(): void {
  const recoveryEnabled = () => !automationPaused && !manualOnly && !!get("schedule", "threads")?.on
  if (recoveryEnabled()) void recoverQuestThreads(undefined, recoveryEnabled).catch(e => console.error("Quest thread recovery failed", e))
  for (const r of all("routine").filter(r => r.state === "running")) {
    if (manualOnly && !r.manual && r.kind !== "fresh") continue
    if (r.project && get("project", r.project)?.archived) {
      if (r.run && !r.run.ended) void t3.stop(r.run).catch(() => {})
      update(r, { state: "failed", ended: Math.max(Date.now(), r.at), run: r.run ? { ...r.run, ended: r.run.ended ?? Date.now() } : undefined, why: "The workspace was archived." })
    } else if (r.run || r.routineLaunch) {
      void resume(r).then(saved => {
        if (saved) reportRestart(saved)
      }).catch(e => console.error("A routine failed", e))
    } else if (r.kind !== "fresh") {
      interrupt(r, Date.now())
    } else {
      update(r, { state: "failed", ended: Math.max(Date.now(), r.at), why: "Ichor was restarted before the agent began." })
    }
    pruneRoutines(r.project, r.kind)
  }
}
