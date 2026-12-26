
/**
 * The God of a workspace and its board. Every message of a person is an open note the moment it arrives, and only
 * a turn of the God that says what became of it closes it. Ichor keeps the board, not the model.
 */
import { applyAnswers, applyOwnerDecision, applySettledCorrection, decidePromptData, hideSecretReply, isOwnerDecision, isOwnerNote, isOwnerTurn, OWNER_ONLY, parseAnswers } from "./decide.ts"
import { bindOwnerNote } from "./owner-action.ts"

import { canRun, modelList } from "./catalog.ts"
import { noteGodEnd } from "./agents.ts"
import { canMarkFirst, directDeps, isOpenDep } from "./first.ts"
import { questFormatter } from "./quest-text.ts"
import { citePreview, formatCites } from "./cite.ts"
import { freshNote } from "./fresh-notes.ts"
import { defaultZone, MAX_HABITS, setHabit } from "./habits.ts"
import { directStatus } from "./direct-status.ts"
import { canCopyQuest, memberCite, onlyOf, ownerOnlyMessage, publicQuest, replyTitle, safeQuestTitle } from "./member.ts"
import { moves } from "./rights.ts"
import * as home from "./home.ts"
import { alike } from "./leaders.ts"
import { allowedFor, godModelLine, LIMIT, limitHit, limitSaid, noServer, pick, spent } from "./models.ts"
import { scrubEngineText } from "./owner-view.ts"
import * as prompts from "./prompts.ts"
import { proofLine } from "./proven.ts"
import { quickAnswers } from "./quick-answer.ts"
import { act, bringWithSound, clean, list, patient, post, tellChat, tellRun, type KeptRun, buildsOnNumbers } from "./quests.ts"
import { exact, snippet } from "./reply.ts"
import { HOPS } from "./engine/requesters.ts"
import { clearGodWait, recordGodWait } from "./god-waits.ts"
import { alsoFor, improve, nearLines, naming, pendingHeld, postHeld, postNear, stage, twin, joinCampaign } from "./same.ts"
import { hide, looksSecret } from "./secret.ts"
import { line as statusLine, openWait, say, stateWord } from "./status.ts"
import { all, get, newId, remove, save } from "./store.ts"
import { applyWakeAnswer, dropQuestCase, fallbackAsk, formatWakeNote, isWakeActive, writeWakeFiles } from "./stuck.ts"
import * as t3 from "./t3.ts"
import { applyGodTodos, buildTodoState, clearHeardTodoNews, emitTodoLine, settleClosedTodoWake, todoClock } from "./todos.ts"
import { formatNowWithZone } from "./todowords.ts"
import type { AbilityKey, Cite, FollowUp, Fresh, Held, Message, PendingFollow, Project, Quest, RefusedSave, ReplyRef, Run, RunTold, RunTurn, SavedFile, ScheduleId, TeachRule, Todo, TodoLine, TurnDone, Went, When } from "./types.ts"
import { checkWhen, readWhen, sayWhen } from "./when.ts"
import { blockWake, wakeReason, wakeStarted } from "./wake-block.ts"
import { overAt } from "./clock.ts"
import { ensureDefaults, runNow, SCHEDULE_IDS, setSchedule } from "./schedules.ts"
import { placeGod, soonHome, staysAt } from "./gods-home.ts"
import { limitModelOf } from "./small.ts"
import { takes } from "./servers.ts"
import { rulesOf } from "./taught.ts"
import { fitting, teachText } from "./teach.ts"

if (process.env.ICHOR_DEV && prompts.GOD.length > prompts.GOD_LIMIT) {
  throw new Error(`The fixed part of the God's prompt has ${prompts.GOD.length} characters, more than ${prompts.GOD_LIMIT}.`)
}
if (process.env.ICHOR_DEV && prompts.abilitiesText(prompts.ABILITIES_ORDER).length > prompts.ABILITIES_LIMIT) {
  throw new Error(`The ability lines have ${prompts.abilitiesText(prompts.ABILITIES_ORDER).length} characters, more than ${prompts.ABILITIES_LIMIT}.`)
}
if (process.env.ICHOR_DEV && (prompts.ABILITIES.todo.includes("\n") || prompts.ABILITIES.todo.length > prompts.TODO_ABILITY_LIMIT)) {
  throw new Error(`The todo ability line has ${prompts.ABILITIES.todo.length} characters, more than ${prompts.TODO_ABILITY_LIMIT}.`)
}
if (process.env.ICHOR_DEV && (prompts.FIX.includes("\n") || prompts.FIX.length > prompts.FIX_LIMIT)) {
  throw new Error(`FIX must be one line within ${prompts.FIX_LIMIT} characters.`)
}
if (process.env.ICHOR_DEV && (prompts.DECIDE.includes("\n") || prompts.DECIDE.length > prompts.DECIDE_LIMIT)) {
  throw new Error(`DECIDE must be one line within ${prompts.DECIDE_LIMIT} characters.`)
}
if (process.env.ICHOR_DEV && prompts.QUEST_PROOF_RULE.length > prompts.QUEST_PROOF_RULE_LIMIT) {
  throw new Error(`The quest proof rule has ${prompts.QUEST_PROOF_RULE.length} characters, more than ${prompts.QUEST_PROOF_RULE_LIMIT}.`)
}

const MISSES = 3
const MAX_READ_TURNS = 2
const MAX_SAVE_RETRIES = 1
/** A turn of the God is short. One that hangs would hold up every later message. */
const TURN_MS = 20 * 60_000
const NOTES_CHARS = 50_000

const STRAY_SKILL_PATH = /^god\/(?:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\/)?skills\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/SKILL\.md$/i
const SKILL_CASE_PATH = /^skills\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/SKILL\.md$/i

/** Maps common model mistakes like god/<ws>/skills/<k>/SKILL.md to skills/<k>/SKILL.md while leaving bad paths (e.g. ../) untouched. */
export function normalizeSavePath(raw: string): string {
  const trimmed = raw.trim().replace(/^(?:\.\/|\/)+/, "")
  const stray = STRAY_SKILL_PATH.exec(trimmed)
  if (stray) return `skills/${stray[1]!.toLowerCase()}/SKILL.md`
  const sc = SKILL_CASE_PATH.exec(trimmed)
  if (sc) return `skills/${sc[1]!.toLowerCase()}/SKILL.md`
  return trimmed
}

type Kept = Project
/** `back` is the answer of another God, which is not answered to it again. */
type Note = Message & { back?: boolean; soundFailed?: boolean }

function saveNotesWent(p: Project, notes: readonly Note[], went: readonly Went[]) {
  if (!went.length) return
  for (const m of notes) {
    const cur = get("message", m.id) as Note | undefined
    if (!cur) continue
    const ids = new Set([...(cur.media ?? []), ...(cur.re ? replyOrigin(p, cur.re).mediaIds : [])])
    const mine = went.filter(w => ids.has(w.media))
    if (mine.length) save("message", { ...cur, went: mine } as Note)
  }
}

function markSoundFailed(notes: readonly Note[]) {
  for (const m of notes) {
    const cur = get("message", m.id) as Note | undefined
    if (cur && cur.note === "open" && !cur.soundFailed) save("message", { ...cur, soundFailed: true } as Note)
  }
}

const project = (id: string) => get("project", id) as Kept | undefined
/** The short name of a note, which the God says back. */
const tag = (id: string) => id.slice(-6)
const guest = (m: Message) => !!m.by && get("user", m.by)?.role === "guest"
const otherGodNote = (m: Note) => !!(m.by && project(m.by)) || !!m.back
/** Notes of members, of the owner, of another God, of a routine and wake notes get turns of their own, and never share one. */
const noteLane = (m: Note) => m.wake ? `wake:${m.id}` : m.todo ? `todo:${m.id}` : guest(m) ? "member" : otherGodNote(m) ? "god" : m.habit ? "habit" : m.ownerOnly ? "owner-private" : isOwnerNote(m) ? "owner" : "member"
const privateNote = (m: Note) => !!m.ownerOnly || ownerOnlyMessage(m)
const privateTurn = (notes: readonly Note[]) => notes.some(privateNote)
const missedId = (m: Note) => (m.retrySeq ?? 0) > 0 ? `missed-${m.id}-${m.retrySeq}` : `missed-${m.id}`
const missedLine = (m: Note, why: string, tries?: number) => {
  const label = privateNote(m) ? "your private message" : `"${oneLine(m.text || citePreview(m.cites)).slice(0, 200)}"`
  const head = tries ? `I could not deal with this message in ${tries} tries` : "I could not deal with this message"
  return `${head} (${oneLine(why).slice(0, 200)}): ${label}. It stays open on my board. Use Try again or say it again in other words.`
}
function affectedWaitNotes(p: Kept, extra: readonly Note[] = []): Note[] {
  const byId = new Map<string, Note>()
  for (const m of extra) byId.set(m.id, m)
  for (const m of openNotes(p)) byId.set(m.id, m)
  for (const turn of Object.values(p.turns ?? {})) {
    for (const id of turn.notes) {
      const m = get("message", id) as Note | undefined
      if (m?.note === "open") byId.set(m.id, m)
    }
  }
  return [...byId.values()]
}
/** Preserves the stored lane key for a carried turn until it finishes. */
function turnLane(p: Kept, turn: RunTurn | undefined, fallback: Note): string {
  if (turn && p.turns) {
    for (const [k, t] of Object.entries(p.turns)) {
      if (t.started === turn.started && t.notes[0] === turn.notes[0]) return k
    }
  }
  return noteLane(fallback)
}
/** Whether a turn holds the words of a member. Such a turn has a thread of its own, so that nothing of the folder or of other Gods can be asked out of it. */
const ofMembers = (notes: readonly Note[]) => notes.some(guest)
const runOf = (p: Kept, theirs: boolean) => (theirs ? p.memberGod : p.god) as KeptRun | undefined
/** Whether somebody besides the owner reads this chat. */
const isShared = (p: Project) => !!project(p.id)?.members?.length
const inOrder = (a: Message, b: Message) => a.at - b.at || a.id.localeCompare(b.id)
const shortHash = (s: string) => Bun.hash(s).toString(36)

/** Timings for settling old God threads after a fresh start; replaceable in trials. */
export const freshTiming = { retryMs: 10 * 60_000, giveUpMs: 24 * 60 * 60_000 }
/** How long an addition note (`Message.about`) may stay open before Ichor falls back to add(); replaceable in trials. */
export const aboutTiming = { waitMs: 10 * 60_000 }
const leavingBusy = new Set<string>()
const leavingRetry = new Map<string, number>()
const runKey = (r: Pick<Run, "server" | "thread">) => `${r.server}:${r.thread}`
const freshLine = (p: Project): Fresh | undefined => (project(p.id) ?? p).fresh?.at(-1)
const freshId = (p: Project): string => freshLine(p)?.id ?? ""
const freshAt = (p: Project): number => freshLine(p)?.at ?? 0
const slimRun = (r: Run, ended = Date.now()): Run => ({
  server: r.server,
  thread: r.thread,
  link: r.link,
  model: r.model,
  ...(r.branch && { branch: r.branch }),
  started: r.started,
  ended,
})

function addLeaving(projectId: string, run: Run) {
  const cur = project(projectId)
  if (!cur) return
  const key = runKey(run)
  if ((cur.leaving ?? []).some(r => runKey(r) === key)) return
  save("project", { ...cur, leaving: [...(cur.leaving ?? []), slimRun(run)] })
}

function removeLeaving(projectId: string, run: Pick<Run, "server" | "thread">) {
  const cur = project(projectId)
  if (!cur?.leaving?.length) return
  const key = runKey(run)
  const next = cur.leaving.filter(r => runKey(r) !== key)
  if (next.length === cur.leaving.length) return
  save("project", { ...cur, leaving: next.length ? next : undefined })
}

function drainLeaving(p: Kept) {
  let cur = project(p.id)
  if (!cur?.leaving?.length || cur.archived) return
  const now = Date.now()
  const expired = cur.leaving.filter(r => now - (r.ended ?? r.started) >= freshTiming.giveUpMs)
  if (expired.length) {
    for (const r of expired) leavingRetry.delete(runKey(r))
    const keep = cur.leaving.filter(r => now - (r.ended ?? r.started) < freshTiming.giveUpMs)
    cur = save("project", { ...cur, leaving: keep.length ? keep : undefined }) as Kept
    if (!cur.leaving?.length) return
  }
  for (const r of cur.leaving) {
    const key = runKey(r)
    if (leavingBusy.has(key) || (leavingRetry.get(key) ?? 0) > now) continue
    leavingBusy.add(key)
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      leavingBusy.delete(key)
      if (ok) {
        leavingRetry.delete(key)
        removeLeaving(cur!.id, r)
      } else {
        leavingRetry.set(key, Date.now() + freshTiming.retryMs)
      }
    }
    void t3.stop(r, res => finish(res.ok)).catch(() => finish(false))
  }
}

/** Starts a fresh conversation with the God, for everybody in this chat. All synchronous. */
export function startFresh(x: { project: string; after: string; drop?: string[]; forget?: boolean }): Fresh | undefined {
  const dropSet = new Set(x.drop ?? [])
  const p = project(x.project)
  if (!p) throw new Error("There is no such workspace.")
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  const current = p.fresh?.at(-1)?.id ?? ""
  if (x.after !== current) return undefined

  const placeMsgs = all("message").filter(m => m.project === p.id)
  const newestAt = placeMsgs.reduce((max, m) => Math.max(max, m.at), 0)
  const prevAt = p.fresh?.at(-1)?.at ?? 0
  const at = Math.max(Date.now(), newestAt + 1, prevAt + 1)

  let kept = 0
  for (const m of placeMsgs) {
    if (!freshNote(m)) continue
    if (dropSet.has(m.id)) close(m as Note, "dropped", undefined, "Fresh start")
    else {
      kept++
      save("message", { ...(get("message", m.id) ?? m), missed: 0, state: undefined } as Note)
    }
  }

  for (const t of [p.god?.turn, ...Object.entries(p.turns ?? {}).map(([, t]) => t)]) postHeld(p, t)

  let routineId: string | undefined
  let nextMemory = p.memory
  if (x.forget && p.memory?.length) {
    const before = [...p.memory]
    const nowTs = Date.now()
    const routine = save("routine", {
      id: newId(),
      project: p.id,
      kind: "fresh",
      state: "done",
      at: nowTs,
      ended: nowTs,
      changes: [`Forgot ${before.length} ${before.length === 1 ? "fact" : "facts"}`],
      undo: [{ kind: "project", doc: { id: p.id, memory: { before, after: [] } } }],
    })
    routineId = routine.id
    nextMemory = []
  }

  const leaving = [...(p.leaving ?? [])]
  for (const run of [p.god, p.memberGod]) if (run && !leaving.some(lr => runKey(lr) === runKey(run))) leaving.push(slimRun(run))

  const line: Fresh = { id: newId(), at, ...(kept > 0 && { kept }), ...(routineId && { routine: routineId }) }
  save("project", {
    ...p,
    fresh: [...(p.fresh ?? []), line],
    god: undefined,
    memberGod: undefined,
    reading: undefined,
    turns: undefined,
    leaving: leaving.length ? leaving : undefined,
    memory: nextMemory,
  } as Kept)
  return line
}

const SCHEDULE_NAMES: Record<ScheduleId, string> = {
  memory: "Tighten the memory",
  learn: "Learn",
  threads: "Clear away threads",
}

function canChangeSchedules(notes: Note[]): boolean {
  return !notes.some(guest)
    && !notes.some(otherGodNote)
    && !notes.some(m => !!m.habit || !!m.todo)
    && !notes.some(m => !!m.wake)
}

function addSchedulesToRoutines(routineMap: Record<string, string>) {
  for (const s of ensureDefaults()) {
    routineMap[`schedule:${s.id}`] = `Schedule ${s.id} (${SCHEDULE_NAMES[s.id]}): ${sayWhen(s.when)} (${s.tz}, ${s.on ? "on" : "off"})`
  }
}

function applySchedules(p: Project, first: Note, raw: unknown, turn: RunTurn): boolean {
  let idx = 0
  let noticed = false
  let addedDone = false
  for (const x of list(raw, 10)) {
    idx++
    if (!x || typeof x !== "object" || Array.isArray(x)) {
      tellChat(`schedule-bad-${first.id}-${idx}`, p.id, "I could not read that schedule change. Use memory, learn or threads.")
      noticed = true
      continue
    }
    const rawName = clean(x.name, 60)
    const id = rawName.toLowerCase() as ScheduleId
    if (!rawName || !(SCHEDULE_IDS as readonly string[]).includes(id)) {
      const label = rawName ? `"${rawName}"` : "(missing)"
      tellChat(`schedule-bad-${first.id}-${idx}`, p.id, `There is no schedule named ${label}. Use memory, learn or threads.`)
      noticed = true
      continue
    }
    const hasWhen = x.when !== undefined && x.when !== null && !(typeof x.when === "string" && !x.when.trim())
    let when: When | undefined
    if (hasWhen) {
      const rawWhen = typeof x.when === "string" ? clean(x.when, 200) : String(x.when).slice(0, 200)
      const parsed = typeof x.when === "string" ? readWhen(rawWhen) : undefined
      if (!parsed) {
        tellChat(`schedule-when-${first.id}-${idx}`, p.id, `I could not read when to run ${SCHEDULE_NAMES[id]} ("${rawWhen}"). Change it on the Schedules page.`)
        noticed = true
        continue
      }
      const err = checkWhen(parsed.when)
      if (err) {
        tellChat(`schedule-when-${first.id}-${idx}`, p.id, `I did not change ${SCHEDULE_NAMES[id]}: ${err}`)
        noticed = true
        continue
      }
      when = parsed.when
    }
    const on = typeof x.on === "boolean" ? x.on : undefined
    const run = x.run === true
    if (when !== undefined || on !== undefined) {
      const parts = [...(when ? [sayWhen(when)] : []), ...(on !== undefined ? [on ? "on" : "off"] : [])]
      const setKey = `${id}: ${parts.join(", ")}`
      if (!(turn.done.schedules ?? []).includes(setKey)) {
        try {
          setSchedule({ id, ...(on !== undefined && { on }), ...(when && { when }) })
          turn.done.schedules = [...(turn.done.schedules ?? []), setKey]
          addedDone = true
        } catch (e) {
          const why = clean(e instanceof Error ? e.message : String(e), 240) || "could not update schedule"
          tellChat(`schedule-err-${first.id}-${idx}`, p.id, `I did not change ${SCHEDULE_NAMES[id]}: ${why}`)
          noticed = true
          continue
        }
      }
    }
    if (run) {
      const runKey = `${id}: run now`
      if (!(turn.done.schedules ?? []).includes(runKey)) {
        try {
          runNow(id)
          turn.done.schedules = [...(turn.done.schedules ?? []), runKey]
          addedDone = true
        } catch (e) {
          const why = clean(e instanceof Error ? e.message : String(e), 240) || "could not start right now"
          tellChat(`schedule-run-${first.id}-${idx}`, p.id, `Could not run ${SCHEDULE_NAMES[id]} now: ${why}`)
          noticed = true
        }
      }
    }
  }
  if (addedDone) {
    const cur = get("message", first.id) as Note | undefined
    if (cur) save("message", { ...cur, done: mergeTurnDone(cur.done, { schedules: turn.done.schedules }) } as Note)
  }
  return noticed || addedDone
}

function saveForbiddenWhy(notes: Note[], folderOn?: boolean): string | undefined {
  if (ofMembers(notes)) return "only the owner can save there"
  if (notes.some(otherGodNote)) return "notes from another God cannot save"
  if (notes.some(m => !!m.habit)) return "routine notes cannot save"
  if (notes.some(m => !!m.todo)) return "to-do wake notes cannot save"
  if (folderOn === false) return "the folder is turned off"
  return undefined
}

function readForbiddenWhy(notes: Note[], folderOn?: boolean): string | undefined {
  if (ofMembers(notes)) return "only the owner can have it read"
  if (notes.some(otherGodNote)) return "notes from another God cannot read the folder"
  if (folderOn === false) return "the folder is turned off"
  return undefined
}

function noSavePromptLine(notes: Note[], folderOn?: boolean): string | undefined {
  const why = saveForbiddenWhy(notes, folderOn)
  if (!why) return undefined
  const canRead = !readForbiddenWhy(notes, folderOn)
  const canRemember = !ofMembers(notes)
  const action = canRead ? "save files in the folder" : "read or save files in the folder"
  const rememberHint = canRemember ? ' Plain lasting facts still go into "remember".' : ""
  const questHint = folderOn === false
    ? " If asked to save a file or skill to the folder, answer that the folder is turned off, not by posting a quest."
    : " If asked to save a file or skill to the folder, answer that the owner must ask for it, not by posting a quest."
  return `Folder files only: this turn may not ${action} (${why}).${rememberHint}${questHint}`
}

/** In a chat with several people the folder shows only what is general or belongs to this God. */
const folderOf = (p: Project) => isShared(p) ? home.workspaceFolder(p) : undefined

/** Another God hears from here only when the owner names it: in a shared chat the God has read words of members too. */
const mayTell = (p: Project, notes: Note[], other: Project) =>
  !ofMembers(notes) && (!isShared(p) || notes.some(m => m.text.toLowerCase().includes(other.name.trim().toLowerCase())))

export function wish(p: Project, m: { id?: string; text: string; by?: string; media?: string[]; re?: ReplyRef; cites?: Cite[]; about?: string; hops?: number; back?: boolean; habit?: string; todo?: Message["todo"]; at?: number }): Message {
  const old = m.id ? get("message", m.id) : undefined
  if (old) return old
  if (project(p.id)?.archived ?? p.archived) throw new Error("This workspace is archived. Bring it back first.")
  const hidden = hideSecretReply(p.id, m.text, m.re?.message)
    || m.cites?.some(c => c.message && hideSecretReply(p.id, m.text, c.message))
  const cites = m.cites?.map(c => c.note && hideSecretReply(p.id, c.note, c.message)
    ? { ...c, note: "(hidden)" } : c)
  const text = hidden
    ? "(hidden)"
    : hide(m.text).trim().slice(0, 20_000)
  const id = m.id ?? newId()
  const ownerAction = hidden ? undefined : bindOwnerNote(id, p.id, text, m.re?.message)
  const note = { id, from: "you", text, by: m.by, media: m.media?.length ? m.media : undefined, ...(m.re && { re: m.re }), ...(m.about && { about: m.about }), hops: m.hops, back: m.back, habit: m.habit, ...(m.by && m.by !== p.id && project(m.by) && { other: m.by }), note: "open", project: p.id, ...(cites?.length && { cites }), ...(m.todo && { todo: m.todo }), ...(ownerAction && { ownerAction }), at: Math.max(m.at ?? Date.now(), freshAt(p)), missed: 0 } as Note
  const saved = directStatus(p, note) ?? save("message", note)
  if (saved.note === "open" && saved.re?.message?.startsWith("settled-")) {
    applySettledCorrection(p, [saved], close)
    return get("message", saved.id) ?? saved
  }
  return saved
}

const openNotes = (p: Project) => all("message").filter(m => m.project === p.id && m.note === "open").sort(inOrder) as Note[]

const close = (m: Note, kind: NonNullable<Message["became"]>["kind"], quest?: Quest, why?: string, linkQuest?: string) =>
  save("message", { ...(get("message", m.id) ?? m), note: "done", state: undefined, soundFailed: undefined, became: { kind, quest: quest?.id, why }, quest: quest?.id ?? linkQuest } as Note)

function aboutQuestOf(p: Project, m: Note): Quest | undefined {
  if (!m.about || m.wake) return undefined
  const q = get("quest", m.about)
  return q && q.project === p.id ? q : undefined
}

/** Fallback for an addition note (`Message.about`) when the God gave up or 10 minutes passed: put words into the quest via add() and close as steer, once. */
function fallbackAbout(p: Project, m: Note): boolean {
  const cur = get("message", m.id) as Note | undefined
  if (!cur || cur.note !== "open" || !cur.about || cur.wake) return false
  if (project(p.id)?.archived) return false
  const existing = all("quest").find(q => (q as Quest & { notes?: string[] }).notes?.includes(cur.id))
  if (existing) {
    close(cur, "quest", existing)
    return true
  }
  const q = aboutQuestOf(p, cur)
  if (!q) return false
  // Written when nothing was asked, so it is never the answer to a question that the God has asked the owner since.
  const privateSource = !cur.wake && ownerOnlyMessage(cur)
  const target = improve(q, { text: cur.text, media: cur.media, by: cur.by, note: !guest(cur), notes: [cur.id], ...(privateSource && { privateSource: true }) })
  close(cur, "steer", target)
  return true
}

/** A note that already made a quest or already travels with one is closed, also when a crash came in between. Timed-out or given-up addition notes fall back to add(). */
function settleNotes(p: Project) {
  const now = Date.now()
  const currentOpen = openNotes(p)
  // Unrelated pending guest messages are not part of an authenticated correction.
  for (const m of currentOpen) if (m.re?.message?.startsWith("settled-")) applySettledCorrection(p, [m], close)
  for (const m of openNotes(p)) {
    if (m.wake) {
      if (!isWakeActive(m)) {
        const q = get("quest", m.wake.quest)
        const why = q && q.state !== "stuck" && q.help?.case ? "The step already moved on" : "Quest is no longer stuck"
        close(m, "dropped", q, why)
        if (q && q.state !== "stuck" && q.help?.case && q.help.n === m.wake.n) dropQuestCase(q, why)
      }
      continue
    }
    if (m.todo) {
      const td = get("todo", m.todo.id)
      if (!td || td.state !== "open" || td.due?.note !== m.id) {
        close(m, "dropped", undefined, "To-do is no longer due")
        continue
      }
    }
    const q = all("quest").find(q => (q as Quest & { notes?: string[] }).notes?.includes(m.id))
    if (q) { close(m, "quest", q); continue }
    if (m.about && ((m.missed ?? 0) >= MISSES || now - m.at >= aboutTiming.waitMs)) {
      fallbackAbout(p, m)
    }
  }
}

type TurnUpdate = { lane: string; turn: RunTurn | undefined }

const setTurn = (p: Project, theirs: boolean, run: Run | undefined, reading: string[] | undefined, carry?: TurnUpdate) => {
  const now = project(p.id)
  if (!now) return
  let turns = now.turns
  if (carry) {
    const next = { ...now.turns }
    if (carry.turn) next[carry.lane] = carry.turn
    else delete next[carry.lane]
    turns = Object.keys(next).length ? next : undefined
  }
  save("project", { ...now, ...(theirs ? { memberGod: run } : { god: run }), reading, turns })
}

// --- What the God is told ---

/** Who wrote it. Where several people write, also whether that is the owner. */
function who(m: Message): string {
  if (m.wake || m.todo) return "Ichor"
  if (m.from === "god") return "You"
  const user = get("user", m.by ?? ""), other = m.by ? project(m.by) : undefined
  if (other) return `The God of ${other.name}`
  const name = user?.name || "Person"
  return project(m.project)?.members?.length ? `${name} (${user?.role === "guest" ? "member" : "the owner"})` : name
}
const stamp = (at?: number) => at ? `${new Date(at).toISOString().replace("T", " ").slice(0, 16)} UTC` : undefined

function replyOrigin(p: Project, re: ReplyRef, memberVisible = false) {
  const rawMsg = re.message ? get("message", re.message) : undefined
  const origMsg = rawMsg && !rawMsg.wake && rawMsg.project === p.id ? rawMsg : undefined
  const rawQuest = re.quest ? get("quest", re.quest) : undefined
  const origQuest = rawQuest && rawQuest.project === p.id ? rawQuest : undefined

  let whoLabel: string
  let shortWho: string
  if (re.quest) {
    if (origQuest) {
      const tasks = all("task").filter(t => t.quest === origQuest.id)
      const peers = all("quest").filter(o => o.project === origQuest.project)
      const byN = new Map(peers.map(o => [o.n, memberVisible ? safeQuestTitle(o) : o.title]))
      const qp = project(origQuest.project) ?? p
      const st = statusLine(say(memberVisible ? publicQuest(origQuest) : origQuest, tasks, {
        ask: qp.push === "ask",
        live: !!qp.live,
        archived: !!qp.archived,
        title: n => byN.get(n),
      }))
      shortWho = `quest ${origQuest.n} "${memberVisible ? safeQuestTitle(origQuest) : origQuest.title}"`
      whoLabel = `${shortWho} (${origQuest.state}: ${st})`
    } else {
      shortWho = !memberVisible && re.text ? `quest "${re.text}"` : "a quest"
      whoLabel = shortWho
    }
  } else if (re.from === "god") {
    const other = re.project && re.project !== p.id ? project(re.project) : undefined
    whoLabel = other ? `The God of ${other.name}` : "God"
    shortWho = whoLabel
  } else {
    whoLabel = get("user", re.by ?? "")?.name || (re.by && project(re.by) ? `The God of ${project(re.by)!.name}` : "Person")
    shortWho = whoLabel
  }

  const when = stamp(origMsg?.at ?? origQuest?.at)
  const shownQuest = origQuest && memberVisible ? publicQuest(origQuest) : origQuest
  const rawText = origMsg
    ? origMsg.text
    : shownQuest
      ? [shownQuest.title, shownQuest.goal].filter(Boolean).join("\n")
      : memberVisible && re.quest ? "" : re.text

  const rawMedia = origMsg?.media ?? origQuest?.media ?? []
  const mediaIds = [...new Set(rawMedia)]
  const fileNames = mediaIds.length
    ? mediaIds.map(id => get("media", id)?.name ?? id)
    : !origMsg && !origQuest && re.files
      ? [`${re.files} file${re.files > 1 ? "s" : ""}`]
      : []

  return { origMsg, origQuest, who: whoLabel, shortWho, when, rawText, mediaIds, fileNames }
}

function todoOrigin(p: Project, m: Note): { todo?: Todo; orig?: Message } {
  if (!m.todo) return {}
  const todo = get("todo", m.todo.id)
  const raw = todo?.from ? get("message", todo.from) : undefined
  const orig = raw && !raw.wake && raw.project === p.id ? raw : undefined
  return { todo, orig }
}

function noteMedia(p: Project, notes: Note[]): string[] {
  const own = notes.flatMap(m => {
    if (m.todo) {
      const { orig } = todoOrigin(p, m)
      return [...(m.media ?? []), ...(orig?.media ?? []), ...(orig?.re ? replyOrigin(p, orig.re).mediaIds : [])]
    }
    return m.media ?? []
  })
  const quoted = notes.flatMap(m => m.re ? replyOrigin(p, m.re).mediaIds : [])
  return [...new Set([...own, ...quoted])]
}

function formatNote(p: Project, m: Note, wakeDir?: string): string {
  const aq = m.wake ? undefined : aboutQuestOf(p, m)
  const rule = aq && stage(aq) === "open"
    ? "; same topic: steer add; a topic of its own: new quest in quests[]"
    : ""
  const aboutLabel = aq ? ` (addition to quest ${aq.n}, "${guest(m) ? safeQuestTitle(aq) : aq.title}"${rule})` : ""
  const body = m.wake ? formatWakeNote(m, wakeDir) : m.text.slice(0, 8_000)
  const head = `[${tag(m.id)}] ${who(m)}${aboutLabel}:${body ? ` ${body.replaceAll("\n", "\n    ")}` : ""}${m.media ? ` (with ${m.media.length} file${m.media.length > 1 ? "s" : ""})` : ""}${m.missed ? " (you left this one out before: deal with it now)" : ""}`
  if (m.wake || (!m.re && !m.cites?.length)) return head
  const lines = [head]
  if (m.re) {
    const o = replyOrigin(p, m.re, guest(m))
    lines.push(`    Replying to (quoted, not a new wish) — ${o.who}${o.when ? `, ${o.when}` : ""}:`)
    const quoted = exact(o.rawText)
    if (quoted) lines.push(`    > ${quoted.replaceAll("\n", "\n    > ")}`)
    if (o.fileNames.length) lines.push(`    Quoted files: ${o.fileNames.join(", ")}`)
    if (m.re.quest && (!o.origQuest || o.origQuest.project === p.id)) lines.push("    Steer that quest or answer; a new quest only when they clearly ask for something separate.")
  }
  if (m.cites?.length) {
    lines.push(formatCites(guest(m) ? m.cites.map(memberCite) : m.cites, { indent: "    " }))
  }
  // Their own words stay as they are; what they reply to or cite may name what they do not see.
  return guest(m) ? [head, ...onlyOf(p, lines.slice(1))].join("\n") : lines.join("\n")
}

export function formatNotes(p: Project, notes: Note[], wakeDir?: string): string[] {
  return notes.map(m => formatNote(p, m, wakeDir))
}

function questEntries(p: Project, member: boolean) {
  const mine = all("quest").filter(q => q.project === p.id).sort((a, b) => b.n - a.n)
  const ended = (q: Quest) => q.state === "delivered" || q.state === "stopped"
  const oneLine = (s?: string) => s?.replace(/\s+/g, " ").trim().slice(0, 200) ?? ""
  const open = mine.filter(q => !ended(q))
  const hasOpen = open.length > 0
  const byN = new Map(mine.map(q => [q.n, member ? safeQuestTitle(q) : q.title]))
  const campaignTotals = new Map<string, number>()
  if (!member) {
    for (const q of mine) {
      if (q.campaign?.id) campaignTotals.set(q.campaign.id, (campaignTotals.get(q.campaign.id) ?? 0) + 1)
    }
  }
  const tasks = all("task")
  const list = [...open.slice(0, 40), ...mine.filter(ended).slice(0, 6)]
    .map(q => {
      const status = statusLine(say(member ? publicQuest(q) : q, tasks, {
        ask: p.push === "ask",
        live: !!p.live,
        archived: !!p.archived,
        title: n => byN.get(n),
      }))
      const detail = q.state === "asking" ? oneLine(q.plan?.summary)
        : ["push?", "going", "delivered"].includes(q.state) ? oneLine(q.built) : ""
      const proof = ["delivered", "going", "push?", "judging"].includes(q.state)
        ? proofLine(q, tasks.filter(t => t.quest === q.id))
        : ""
      const suggests = q.report?.suggests.map((s, i) => `${i + 1}. ${s.title.slice(0, 60)}${s.quest ? ` (quest ${s.quest})` : ""}`).join("; ")
      const camp = !member && q.campaign?.id
        ? ` [${q.campaign.name} ${q.campaign.order} of ${Math.max(q.campaign.order, campaignTotals.get(q.campaign.id) ?? 1)}]`
        : ""
      return { n: String(q.n), line: `${q.n}. ${byN.get(q.n)}${camp}: ${stateWord(q.state)} (${status})${detail ? ` — ${detail}` : ""}${suggests ? ` — suggests: ${suggests}` : proof ? ` — ${proof}` : ""}` }
    })
  return { hasOpen, open, list }
}

function reHint(p: Project, m: Message, member: boolean): string {
  if (!m.re) return ""
  let target: string
  if (m.re.quest) {
    const q = get("quest", m.re.quest)
    target = q && q.project === p.id ? `quest ${q.n}` : "a quest"
  } else if (m.re.from === "god") {
    target = m.re.project && m.re.project !== p.id ? `The God of ${project(m.re.project)?.name ?? "another workspace"}` : "You"
  } else {
    target = get("user", m.re.by ?? "")?.name || (m.re.by && project(m.re.by) ? `The God of ${project(m.re.by)!.name}` : "Person")
  }
  const bit = snippet(member && m.re.quest ? replyTitle(m.re.quest, m.re.text) : m.re.text, 60)
  return ` (re ${target}${bit ? `: "${bit}"` : m.re.files ? ` [${m.re.files} file${m.re.files > 1 ? "s" : ""}]` : ""})`
}

function citeHint(m: Message, member: boolean): string {
  if (!m.cites?.length) return ""
  const first = member ? memberCite(m.cites[0]!) : m.cites[0]!
  const bit = snippet(first.text, 50)
  const extra = m.cites.length > 1 ? ` +${m.cites.length - 1} more` : ""
  return ` (cited ${first.where}${bit ? `: "${bit}"` : ""}${extra})`
}

/** Whether the God's own answer was made in its thread for members. */
function answeredMembers(m: Message): boolean {
  const note = /^reply-(.+)-\d+$/.exec(m.id)?.[1]
  const first = note ? get("message", note) : undefined
  return !!first && guest(first)
}
/** The last lines of the chat. In a turn for members without what only the owner may read. With `after`, only what others wrote since, not what this thread knows already. */
function chatOf(p: Project, theirs: boolean, notes: Note[], after?: number) {
  const from = freshAt(p), shared = isShared(p)
  const list = all("message")
    .filter(m => !m.wake && !m.todos && m.project === p.id && m.at >= from && !notes.some(n => n.id === m.id)
      && !m.id.startsWith("status-") && !(m.from === "you" && get("message", "status-" + m.id)?.from === "god")
      && (m.note !== "open" || (shared && guest(m) !== theirs))
      && (!theirs || (!m.other && !m.suggest && !ownerOnlyMessage(m)))
      && (after === undefined || (m.at > after && !m.quest && (m.from === "god" ? answeredMembers(m) !== theirs : guest(m) !== theirs))))
    .sort(inOrder).slice(-30)
  return { lines: list.map(m => `${who(m)}${reHint(p, m, theirs)}${citeHint(m, theirs)}: ${m.text.slice(0, 1_000)}`).map(l => theirs ? onlyOf(p, l) : l), last: Math.max(after ?? 0, list.at(-1)?.at ?? 0, ...notes.map(m => m.at)) }
}

export type BuiltTurn = {
  full: boolean
  message: string
  told: RunTold
  heardNews?: Record<string, string>
  heardMissed?: string[]
}

const CUT_SKILL_PATH = "skills/cut-a-wish/SKILL.md"
const normReadTarget = (raw: string) => raw.trim().replace(/^\/+/, "").replace(/\/+$/, "")

function readHasCutSkill(targets: readonly string[], contents: string): boolean {
  const wantsCut = targets.some(raw => {
    const t = normReadTarget(raw)
    return t === CUT_SKILL_PATH || t === "skills/cut-a-wish" || t === "skills"
  })
  if (!wantsCut) return false
  return /^=== skills\/cut-a-wish\/SKILL\.md ===\n(?!\(not found\)(?:\n|$))/m.test(contents)
    || /^--- skills\/cut-a-wish\/SKILL\.md ---\n/m.test(contents)
}

export type TurnCarry = {
  toolAsks?: number
  done?: string
  refused?: { path: string; error: string }[]
  readContents?: string
  readLast?: boolean
  cutForm?: boolean
  readStopped?: string
  saveStopped?: boolean
  fixableSave?: boolean
  allClosed?: boolean
  /** What Ichor held back and still wants an answer to. */
  near?: string[]
}

function formatTurnCarry(carry: TurnCarry | undefined): string {
  if (!carry) return ""
  const parts: string[] = []
  if (carry.toolAsks) parts.push('Your question tool cannot reach the owner. Use the God JSON reply with asks:true and answers for the Inbox. Do not use any question or approval tool.')
  if (carry.done) parts.push(`Already done (do not repeat these):\n${carry.done}`)
  if (carry.refused?.length) {
    parts.push(`Not saved:\n${carry.refused.map(r => `- ${r.path || "(missing path)"}: ${r.error}`).join("\n")}`)
  }
  if (carry.readContents !== undefined) {
    const head = carry.readLast
      ? "Requested files from the folder (last read for these notes; now answer and close every open note):"
      : "Requested files from the folder:"
    parts.push(`${head}\n${carry.readContents}`)
  }
  if (carry.cutForm) {
    parts.push(prompts.CUT_FORM)
  }
  if (carry.readStopped) {
    parts.push(`No more folder reads are left for these notes (${carry.readStopped}). Answer from what you already have.`)
  }
  if (carry.saveStopped) {
    parts.push('No more folder saves are allowed for these notes. Do not include "save".')
  } else if (carry.fixableSave) {
    parts.push('Fix only what was not saved (add "replaces":"<old path>" when moving a refused path) or reply without claiming it was saved.')
  }
  if (carry.near?.length) parts.push(`Not done yet:\n${carry.near.map(w => `- ${w}`).join("\n")}`)
  else if (carry.allClosed) {
    parts.push("The quest or steer for these notes is already done. Answer any remaining question without repeating it.")
  }
  return parts.length ? `\n${parts.join("\n\n")}\n` : ""
}

/** At most three of the owner's examples that share words with the open notes, each with the name of its rule. */
function fittingExamples(rules: TeachRule[], text: string): string | undefined {
  const lines: string[] = []
  for (const r of fitting(rules, text)) {
    for (const example of r.examples) {
      // The same matching as for rules, on this one example alone.
      if (lines.length < 3 && fitting([{ ...r, name: "", for: "", examples: [example] }], text).length)
        lines.push(`${JSON.stringify(example.replace(/\s+/g, " ").trim())} -> ${r.name}`)
    }
  }
  return lines.join("\n") || undefined
}

/** Builds either a full prompt (new thread, legacy thread, or after miss) or a delta prompt for a later turn. */
export function buildTurn(
  p: Project,
  notes: Note[],
  files: string,
  folder: home.FolderSnapshot,
  prevTold: RunTold | undefined,
  carry?: TurnCarry,
  wakeDir?: string,
  now = todoClock.now(),
): BuiltTurn {
  const wakeTurn = notes.length === 1 && !!notes[0]!.wake
  const theirs = !wakeTurn && ofMembers(notes)
  // A member may read out of the God whatever it knows.
  const safe = <T>(v: T): T => theirs ? onlyOf(p, v) : v
  const qInfo = safe(questEntries(p, theirs))
  const questMap: Record<string, string> = {}
  for (const e of qInfo.list) questMap[e.n] = shortHash(e.line)

  // What is about another God is left out as a whole, and so are the owner's own words about models.
  const others = all("project").filter(x => x.id !== p.id && !x.archived)
  const namesOther = (text: string) => { const low = text.toLowerCase(); return others.some(o => low.includes(o.name.trim().toLowerCase())) }
  const memMap: Record<string, string> = {}
  for (const m of p.memory ?? []) if (!theirs || !namesOther(m.text)) memMap[m.id] = safe(m.text)

  const routineMap: Record<string, string> = {}
  if (!theirs) addSchedulesToRoutines(routineMap)
  for (const h of all("habit").filter(h => h.project === p.id)) {
    if (!theirs || !namesOther(h.text)) routineMap[h.id] = safe(`${sayWhen(h.when)} (${h.tz}${h.on ? "" : ", off"}): ${h.text.slice(0, 200)}`)
  }

  const routing = theirs ? "" : (p.routing ?? "").trim()
  const routingHash = routing ? shortHash(routing) : ""
  // The owner's rules for models, told like the owner's words: once, and again when they change.
  const modelRules = theirs ? [] : rulesOf(p)
  const models = theirs ? [] : modelList().models, party = allowedFor(p, "party")
  const teach = theirs ? "" : teachText(modelRules, models, party)
  const teachHash = teach ? shortHash(teach) : ""

  const activeLeaders = all("leader").filter(l => l.project === p.id && !l.archived)
  const leaderMap: Record<string, string> = {}
  for (const l of activeLeaders) {
    leaderMap[l.id] = `${l.name} (${l.field})`
  }

  const godMap: Record<string, string> = {}
  if (!theirs) for (const o of others) godMap[o.id] = o.name

  const folderOn = !wakeTurn && folder.on
  const instructions = folderOn ? prompts.formatFolder(folder) : ""
  const folderHash = instructions ? shortHash(instructions) : ""

  // Decide abilities strictly from state, never by guessing at words of the note (sent at most once per thread).
  const showTodos = !wakeTurn && !theirs
  const ownerId = notes.find(m => m.by && !project(m.by))?.by ?? all("user").find(u => u.role === "owner")?.id
  const tz = defaultZone(ownerId)
  const todoState = showTodos ? buildTodoState(p, tz) : undefined
  const todoMap = todoState?.map ?? {}
  const nowText = showTodos ? formatNowWithZone(now, tz) : undefined
  const heardNews = todoState && Object.keys(todoState.heardNews).length ? todoState.heardNews : undefined
  const heardMissed = todoState?.heardMissed.length ? todoState.heardMissed : undefined

  const noSave = wakeTurn ? undefined : noSavePromptLine(notes, folder.on)
  const maySave = !noSave
  const mayRead = !wakeTurn && folderOn && !readForbiddenWhy(notes, folder.on)
  const hasCutSkill = mayRead && folder.skills.some(s => s.name === "cut-a-wish")
  const possible: AbilityKey[] = []
  if (!wakeTurn) {
    if (qInfo.hasOpen) possible.push("steer")
    if (activeLeaders.length > 0) possible.push("leader")
    possible.push("small")
    if (Object.keys(godMap).length > 0) possible.push("tell")
    if (canChangeSchedules(notes)) possible.push("routines")
    if (!theirs) possible.push("remember")
    if (maySave) possible.push("folder")
    if (hasCutSkill) possible.push("cut")
    if (showTodos) possible.push("todo")
    if (isShared(p)) possible.push("shared")
  }

  const dec = wakeTurn ? {} : decidePromptData(p, notes, qInfo.hasOpen)
  const noteLines = formatNotes(p, notes, wakeDir)
  const examples = theirs || wakeTurn ? undefined : fittingExamples(modelRules, notes.map(m => m.text).join("\n"))
  const near = safe(wakeTurn ? [] : nearLines(p, notes))
  const rules = shortHash(prompts.GOD), lines = shortHash(prompts.abilitiesText(prompts.ABILITIES_ORDER))

  if (!prevTold) {
    const chat = chatOf(p, theirs, notes)
    const told: RunTold = {
      rules, lines,
      abilities: wakeTurn ? [] : [...possible],
      quests: questMap,
      memory: memMap,
      routines: routineMap,
      leaders: leaderMap,
      gods: godMap,
      todos: todoMap,
      routing: routingHash,
      teach: teachHash,
      folder: wakeTurn ? "" : folderHash,
      chat: chat.last,
    }
    const message = prompts.god({
      name: p.name, url: p.url, branch: p.branch,
      folder: folderOn ? folder.folder : undefined,
      abilities: wakeTurn ? undefined : possible,
      decide: dec.decide,
      waiting: dec.waiting,
      noDecide: dec.noDecide,
      fix: wakeTurn ? prompts.FIX : undefined,
      instructions: instructions || undefined,
      notes: noteLines,
      near,
      quests: qInfo.list.map(e => e.line),
      todos: todoState?.lines.length ? todoState.lines : undefined,
      todoNews: todoState?.news.length ? todoState.news : undefined,
      now: nowText,
      memory: Object.values(memMap),
      routines: Object.values(routineMap),
      routing: routing || undefined,
      teach: teach || undefined,
      examples,
      leaders: Object.values(leaderMap),
      gods: Object.values(godMap),
      noSave,
      files: files || undefined,
    }, chat.lines) + formatTurnCarry(carry)
    return { full: true, message, told, ...(heardNews && { heardNews }), ...(heardMissed && { heardMissed }) }
  }

  // A thread keeps the words it began with. When they are other ones now, it gets the new ones once, with its next message.
  const newRules = !wakeTurn && prevTold.rules !== rules, newLines = !wakeTurn && prevTold.lines !== lines
  const prevAbilities = new Set(newLines ? [] : prevTold.abilities)
  const newAbilities = wakeTurn ? [] : possible.filter(k => !prevAbilities.has(k))
  const nextAbilities: AbilityKey[] = [...new Set([...prevTold.abilities, ...newAbilities])]

  const changedQuests: string[] = []
  for (const e of qInfo.list) {
    if (prevTold.quests[e.n] !== questMap[e.n]) changedQuests.push(e.line)
  }
  for (const n of Object.keys(prevTold.quests)) {
    if (!(n in questMap)) changedQuests.push(`${n}. (no longer on the board)`)
  }

  const changedTodos: string[] = []
  if (showTodos) {
    const prevTodos = prevTold.todos ?? {}
    for (const [id, line] of Object.entries(todoMap)) {
      if (prevTodos[id] !== line) changedTodos.push(line)
    }
    for (const [id, oldLine] of Object.entries(prevTodos)) {
      if (!(id in todoMap)) {
        const cur = get("todo", id)
        if (cur?.state === "done") changedTodos.push(`Done: ${oldLine}${cur.closed ? ` (${cur.closed})` : ""}`)
        else if (cur?.state === "dropped") changedTodos.push(`Dropped: ${oldLine}${cur.closed ? ` (${cur.closed})` : ""}`)
        else changedTodos.push(`Closed: ${oldLine}`)
      }
    }
  }

  const changedMemory: string[] = []
  for (const [id, text] of Object.entries(memMap)) {
    if (prevTold.memory[id] !== text) changedMemory.push(text)
  }
  for (const [id, oldText] of Object.entries(prevTold.memory)) {
    if (!(id in memMap)) changedMemory.push(`Forgotten: ${oldText}`)
  }

  const changedRoutines: string[] = []
  for (const [id, line] of Object.entries(routineMap)) {
    if (prevTold.routines[id] !== line) changedRoutines.push(line)
  }
  for (const [id, oldLine] of Object.entries(prevTold.routines)) {
    if (!(id in routineMap)) changedRoutines.push(`Removed: ${oldLine}`)
  }

  const changedRouting = routingHash !== prevTold.routing ? (routing || "(cleared)") : undefined
  // A thread from before the rules has no mark, so it gets them once.
  const changedTeach = teachHash !== (prevTold.teach ?? "") ? (teach || "(cleared)") : undefined

  const changedLeaders: string[] = []
  for (const [id, label] of Object.entries(leaderMap)) {
    if (prevTold.leaders[id] !== label) changedLeaders.push(label)
  }
  for (const [id, oldLabel] of Object.entries(prevTold.leaders)) {
    if (!(id in leaderMap)) changedLeaders.push(`Removed: ${oldLabel}`)
  }

  const changedGods: string[] = []
  for (const [id, name] of Object.entries(godMap)) {
    if (prevTold.gods[id] !== name) changedGods.push(name)
  }
  for (const [id, oldName] of Object.entries(prevTold.gods)) {
    if (!(id in godMap)) changedGods.push(`Removed: ${oldName}`)
  }

  const changedInstructions = !wakeTurn && folderHash !== prevTold.folder
    ? (instructions || "(none — instructions cleared or folder turned off)")
    : undefined

  // What others wrote in the meantime, and what the God answered them in its other thread.
  const since = isShared(p) ? chatOf(p, theirs, notes, prevTold.chat ?? 0) : undefined

  const told: RunTold = {
    rules: newRules ? rules : prevTold.rules,
    lines: newLines ? lines : prevTold.lines,
    abilities: nextAbilities,
    quests: questMap,
    memory: memMap,
    routines: routineMap,
    leaders: leaderMap,
    gods: godMap,
    todos: showTodos ? todoMap : (prevTold.todos ?? {}),
    routing: routingHash,
    teach: teachHash,
    folder: wakeTurn ? prevTold.folder : folderHash,
    chat: Math.max(since?.last ?? 0, prevTold.chat ?? 0, ...notes.map(m => m.at)),
  }

  const message = prompts.godOn({
    rules: newRules ? prompts.GOD : undefined,
    near,
    abilities: newAbilities.length ? newAbilities : undefined,
    fix: wakeTurn ? prompts.FIX : undefined,
    decide: dec.decide,
    waiting: dec.waiting,
    instructions: changedInstructions,
    quests: changedQuests.length ? changedQuests : undefined,
    todos: changedTodos.length ? changedTodos : undefined,
    todoNews: todoState?.news.length ? todoState.news : undefined,
    now: nowText,
    memory: changedMemory.length ? changedMemory : undefined,
    routines: changedRoutines.length ? changedRoutines : undefined,
    routing: changedRouting,
    teach: changedTeach,
    examples,
    leaders: changedLeaders.length ? changedLeaders : undefined,
    gods: changedGods.length ? changedGods : undefined,
    chat: since?.lines.length ? since.lines : undefined,
    noSave,
    noDecide: dec.noDecide,
    notes: noteLines,
    files: files || undefined,
  }) + formatTurnCarry(carry)
  return { full: false, message, told, ...(heardNews && { heardNews }), ...(heardMissed && { heardMissed }) }
}

// --- A turn ---

export async function godStep(project_: Project) {
  const p = project(project_.id)
  if (!p || p.archived) return
  drainLeaving(p)
  const cur = project(project_.id)
  if (!cur || cur.archived) return
  settleNotes(cur)
  const after = project(project_.id)
  if (!after || after.archived) return
  return after.reading?.length ? reading(after) : starting(after, project_)
}

/** Timings for retrying temporary send failures on an existing God run; replaceable in trials. */
export const retryTiming = { baseMs: 1_500, maxMs: 15_000, timeoutMs: TURN_MS }
const godSendRetry = new Map<string, { first: number; tries: number; retryAt: number }>()
const sendRetryKey = (projectId: string, theirs: boolean, r: Pick<Run, "thread" | "started">) => `${projectId}:${theirs ? "m" : "o"}:${r.thread}:${r.started}`

/** Records a durable wait episode across all affected open notes. */
function waits(p: Kept, notes: readonly Note[], key: string, why: string, owner = false) {
  const all = affectedWaitNotes(p, notes)
  const wake = notes.length === 1 && notes[0]!.wake ? notes[0]! : undefined
  if (wake) blockWake(p.id, wake, wakeReason.start, owner)
  if (all.some(m => !m.wake && (m.missed ?? 0) < MISSES)) recordGodWait(p.id, all, key, scrubEngineText(why), owner)
}

// Model, placement and T3 start failures block every wake queued for this attempt and record one durable wait episode.
function projectWait(p: Kept, first: Note, reason: string, owner = false, key = "start:failed", chat?: string, queued = openNotes(p)) {
  if (chat !== undefined) recordGodWait(p.id, affectedWaitNotes(p, [first, ...queued]), key, chat, owner)
  for (const m of queued) if (m.wake) blockWake(p.id, m, reason, owner)
}

// once() passes the same project snapshot to godStep and its failure callback.
// Keep the original queue so a replacement wake cannot inherit a late failure.
const failedStarts = new WeakMap<Project, { first: Note; queued: Note[]; carried: Note[]; model: string }>()

export function godFailed(p: Project, why: string) {
  const attempted = failedStarts.get(p)
  failedStarts.delete(p)
  const cur = project(p.id)
  if (!cur || cur.archived) return
  const queued = attempted?.queued ?? openNotes(cur)
  const carriedNotes = attempted?.carried ?? Object.values(cur.turns ?? {}).flatMap(t => t.notes.map(id => get("message", id)).filter((m): m is Note => !!m))
  const m = attempted?.first ?? queued.find(m => (m.missed ?? 0) < MISSES)
    ?? nextCarried(cur)?.notes[0]
  if (!m) { clearGodWait(cur.id); return }
  const stillOpen = affectedWaitNotes(cur, [...queued, ...carriedNotes]).some(n => !n.wake && (n.missed ?? 0) < MISSES)
  const chat = attempted && get("message", m.id)?.note !== "open" && !stillOpen ? undefined : scrubEngineText(why)
  const isLimit = !!attempted && LIMIT.test(why, attempted.model)
  const reason = isLimit ? wakeReason.model : wakeReason.start
  projectWait(cur, m, reason, false, isLimit ? "model:limit" : "start:failed", chat, queued)
}

/** Notes one line in the chat when the God's model changes; keeps only the last before the next message. */
export function godModelChanged(p: Project, prev: string | undefined, next: string | undefined) {
  if (!next || prev === next || p.archived) return
  const lastYou = all("message").filter(m => m.project === p.id && m.from === "you").sort(inOrder).at(-1)
  const prefix = `model-${p.id}-${lastYou?.id ?? "0"}-`
  for (const m of all("message")) if (m.project === p.id && m.id.startsWith(prefix)) remove("message", m.id)
  tellChat(`${prefix}${newId().slice(-8)}`, p.id, godModelLine(next))
}

class Archived extends Error {}
class FreshChanged extends Error {}

const emptyFolder = (): home.FolderSnapshot => ({ on: false, skills: [] })
/** What the God has of its folder in front of it. With a member's words only what was written for this one God. */
async function folderFor(p: Project, theirs: boolean, wake: boolean): Promise<home.FolderSnapshot> {
  if (wake) return emptyFolder()
  const { on, folder, workspace, offline, ...rest } = await home.snapshotFor(p)
  return { on, folder, workspace, offline, ...(theirs ? { skills: [] } : rest) }
}
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

function nextCarried(p: Kept): { lane: string; turn: RunTurn; notes: Note[]; allNotes: Note[]; allClosed: boolean } | undefined {
  const entries = Object.entries(p.turns ?? {}).sort((a, b) => a[1].started - b[1].started)
  for (const [lane, turn] of entries) {
    const allNotes = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
    if (!allNotes.length) continue
    if ((turn.missed ?? 0) >= MISSES) continue
    const open = allNotes.filter(m => m.note === "open")
    if (open.length > 0 && !open.some(m => (m.missed ?? 0) < MISSES)) continue
    return { lane, turn, notes: open.length ? open : allNotes, allNotes, allClosed: open.length === 0 }
  }
  return undefined
}

async function buildCarry(
  p: Project,
  allNotes: Note[],
  folder: home.FolderSnapshot,
  carriedTurn: RunTurn | undefined,
  allClosed: boolean,
  noteGuard: TurnDone | undefined,
): Promise<TurnCarry | undefined> {
  if (carriedTurn) {
    const doneText = formatTurnDone(carriedTurn.done)
    const refusedList = carriedTurn.refused.map(r => ({ path: r.path, error: r.error }))
    const readFollow = carriedTurn.follow?.kind === "read" && !readForbiddenWhy(allNotes, folder.on) ? carriedTurn.follow : undefined
    const readContents = readFollow ? await home.readForGod(readFollow.targets, prompts.READ_LIMIT, undefined, folderOf(p)) : undefined
    const cutForm = !!readFollow && readContents !== undefined && readHasCutSkill(readFollow.targets, readContents)
    const fixableSave = !carriedTurn.saveStopped && carriedTurn.follow?.kind === "save-refused" && carriedTurn.follow.fixable
    return {
      ...(doneText && { done: doneText }),
      ...(carriedTurn.toolAsks && { toolAsks: carriedTurn.toolAsks }),
      ...(refusedList.length && { refused: refusedList }),
      ...(readContents !== undefined && { readContents, readLast: readFollow?.last }),
      ...(cutForm && { cutForm: true }),
      ...(carriedTurn.readStopped && { readStopped: carriedTurn.readStopped }),
      ...(carriedTurn.saveStopped && { saveStopped: true }),
      ...(fixableSave && { fixableSave: true }),
      ...(allClosed && { allClosed: true }),
      ...(carriedTurn.follow?.kind === "near" && { near: carriedTurn.follow.what }),
    }
  }
  if (noteGuard) {
    const doneText = formatTurnDone(noteGuard)
    if (doneText) return { done: doneText }
  }
  return undefined
}

async function starting(p: Kept, snapshot: Project) {
  if (project(p.id)?.archived) return
  settleNotes(p)
  const carried = nextCarried(project(p.id) ?? p)
  const open = openNotes(p)
  let lane: string
  let notes: Note[]
  let allNotes: Note[]
  let first: Note
  let carriedTurn: RunTurn | undefined
  let allClosed = false
  let noteGuard: TurnDone | undefined

  if (carried) {
    lane = carried.lane
    notes = carried.notes
    allNotes = carried.allNotes
    first = notes[0]!
    allClosed = carried.allClosed
    carriedTurn = { ...carried.turn, pending: undefined }
  } else {
    const candidate = open.find(m => (m.missed ?? 0) < MISSES)
    if (!candidate) { clearGodWait(p.id); return }
    first = candidate
    lane = noteLane(first)
    // All open notes of one lane (a wake note is always alone), the ones given up too.
    let size = 0
    if (first.wake || first.todo) {
      notes = [first]
    } else {
      notes = []
      for (const m of [first, ...open.filter(m => m !== first && noteLane(m) === lane)]) {
        const len = formatNote(p, m).length + 1
        if (notes.length && size + len >= NOTES_CHARS) continue
        size += len
        notes.push(m)
      }
      notes.sort(inOrder)
    }
    allNotes = notes
    for (const m of notes) if (m.done) noteGuard = mergeTurnDone(noteGuard, m.done)
  }

  const theirs = ofMembers(allNotes)
  const ids = notes.map(m => m.id), media = noteMedia(p, notes)
  const noteText = notes.map(m => m.text.slice(0, 8_000)).filter(Boolean).join("\n")
  const forceWords = notes.some(m => !!(get("message", m.id) as Note | undefined)?.soundFailed || !!m.soundFailed)
  const wakeNote = notes.length === 1 && notes[0]!.wake ? notes[0]! : undefined
  const lineAtStart = freshId(p)
  const changed = () => freshId(p) !== lineAtStart
  function acceptStart() {
    if (project(p.id)?.archived || (wakeNote && !wakeStarted(p.id, wakeNote))) return false
    // A successful turn in any lane ends the outage for wakes queued at its start.
    for (const m of open) if (m.wake && m.id !== wakeNote?.id) wakeStarted(p.id, m)
    clearGodWait(p.id)
    return true
  }
  const chosen = pick(p, "god")
  if ("wait" in chosen) {
    const owner = chosen.cause === "owner" && (!chosen.wants || chosen.wants.models.some(m => m.until === undefined))
    const key = chosen.wants ? (owner ? `model:choice:${chosen.wants.model}` : `model:limit:${chosen.wants.model}`) : owner ? "model:missing" : "model:limit"
    return projectWait(p, first, owner && !chosen.wants ? wakeReason.missing : wakeReason.model, owner, key, chosen.wait)
  }

  const old = runOf(p, theirs)
  const server = old && get("server", old.server)
  const can = (sv: { id: string }) => canRun(sv, chosen.model)
  // The home of the Gods has only just gone, such as after a start of Ichor: a moment later it is there again.
  if (soonHome(p, can, old?.server)) return projectWait(p, first, wakeReason.server, false, "server:soon-home", "The home for the Gods is starting back up.")
  const canStay = !!old && !!server && staysAt(p, server, can)
  // It goes on in its old thread when that server still answers, else a new one gets the chat.
  if (canStay && old.model === chosen.model) {
    const retryKey = sendRetryKey(p.id, theirs, old)
    const priorRetry = godSendRetry.get(retryKey)
    if (priorRetry && Date.now() < priorRetry.retryAt && Date.now() - priorRetry.first <= retryTiming.timeoutMs) return
    let stopped: Run | undefined
    let leftRun: Run | undefined
    try {
      let nextTold: RunTold | undefined
      let turnWent: Went[] = []
      let nextHeardNews: Record<string, string> | undefined
      let nextHeardMissed: string[] | undefined
      await tellRun(old, async () => {
        if (changed()) throw new FreshChanged()
        const cur = project(p.id)
        if (!cur || cur.archived) throw new Archived()
        const [brought, folder, wakeDir] = await Promise.all([
          media.length ? bringWithSound(server, media, { model: old.model, noteText, forceWords }) : Promise.resolve(undefined),
          folderFor(cur, theirs, !!wakeNote),
          wakeNote ? writeWakeFiles(server, cur, wakeNote) : Promise.resolve(undefined),
        ])
        if (changed()) throw new FreshChanged()
        const carry = await buildCarry(p, allNotes, folder, carriedTurn, allClosed, noteGuard)
        if (changed()) throw new FreshChanged()
        const after = project(p.id)
        if (!after || after.archived) throw new Archived()
        const current = await t3.refresh(server, after, old.branch)
        if (changed()) throw new FreshChanged()
        const suffix = current ? "" : t3.OLD_COPY
        const built = buildTurn(after, notes, brought?.text ?? "", folder, old.told, carry, wakeDir)
        nextTold = built.told
        turnWent = brought?.went ?? []
        nextHeardNews = built.heardNews
        nextHeardMissed = built.heardMissed
        return {
          text: built.message + suffix,
          went: turnWent,
          ...(brought?.attachments.length ? {
            sound: {
              attachments: brought.attachments,
              buildFallback: async () => {
                const fbFiles = await brought.buildFallbackText()
                const fbBuilt = buildTurn(after, notes, fbFiles, folder, old.told, carry, wakeDir)
                nextTold = fbBuilt.told
                nextHeardNews = fbBuilt.heardNews
                nextHeardMissed = fbBuilt.heardMissed
                return fbBuilt.message + suffix
              },
            },
          } : {}),
        }
      }, r => {
        if (changed()) { leftRun = r; return }
        if (!acceptStart()) { stopped = r; return }
        godSendRetry.delete(retryKey)
        saveNotesWent(p, notes, turnWent)
        setTurn(p, theirs, { ...r, told: nextTold, heardNews: nextHeardNews, heardMissed: nextHeardMissed, turn: carriedTurn, ...(turnWent.length ? { went: [...turnWent] } : {}) }, ids, carriedTurn ? { lane, turn: carriedTurn } : undefined)
      })
      if (leftRun) { godSendRetry.delete(retryKey); addLeaving(p.id, leftRun); return }
      if (stopped) { godSendRetry.delete(retryKey); await t3.stop(stopped).catch(() => {}) }
      return
    } catch (e) {
      if (e instanceof FreshChanged || changed()) {
        godSendRetry.delete(retryKey)
        if (leftRun) addLeaving(p.id, leftRun)
        else if (changed()) addLeaving(p.id, old)
        return
      }
      if (e instanceof Archived || project(p.id)?.archived) {
        godSendRetry.delete(retryKey)
        return
      }
      if (e instanceof t3.Asking) {
        godSendRetry.delete(retryKey)
        void t3.stop(old).catch(() => {})
        setTurn(p, theirs, undefined, undefined, carriedTurn ? { lane, turn: carriedTurn } : undefined)
      } else {
        const rawErr = e instanceof Error ? e.message : String(e)
        const plainErr = e instanceof t3.AgentFailure ? e.message : scrubEngineText(rawErr)
        const serverGone = !get("server", old.server) || (e instanceof t3.AgentFailure && e.gone === "server")
        const agentGone = e instanceof t3.AgentFailure && e.gone === "agent"
        console.error(`The God of ${p.name} did not get its old thread:`, plainErr)
        if (LIMIT.test(rawErr, chosen.model)) {
          godSendRetry.delete(retryKey)
          spent(chosen.model, rawErr)
          return projectWait(p, first, wakeReason.model, false, "model:limit", "The selected model has reached its limit.")
        }
        if (serverGone || agentGone) {
          godSendRetry.delete(retryKey)
          if (serverGone) waits(p, [first], "send:server-gone", e instanceof t3.AgentFailure ? e.message : `The server ${old.server} is gone.`)
          setTurn(p, theirs, undefined, undefined, carriedTurn ? { lane, turn: carriedTurn } : undefined)
        } else {
          const nowTs = Date.now()
          const firstAt = priorRetry?.first ?? nowTs
          const tries = (priorRetry?.tries ?? 0) + 1
          if (nowTs - firstAt > retryTiming.timeoutMs) {
            godSendRetry.delete(retryKey)
            waits(p, [first], "send:timeout", `The server ${old.server} did not answer for three minutes.`)
            setTurn(p, theirs, undefined, undefined, carriedTurn ? { lane, turn: carriedTurn } : undefined)
          } else {
            godSendRetry.set(retryKey, { first: firstAt, tries, retryAt: nowTs + Math.min(retryTiming.maxMs, tries * retryTiming.baseMs) })
            if (tries >= MISSES) waits(p, [first], "send:failed", plainErr)
          }
          return
        }
      }
    }
  }
  const s = canStay && old.model !== chosen.model ? server! : placeGod(p, chosen.model, can)
  if ("full" in s) {
    if (s.full === "The servers are being measured.") return projectWait(p, first, wakeReason.measuring, false, "server:measuring", s.full)
    const owner = s.cause === "owner"
    const key = owner ? (s.none ? "server:missing" : "server:owner") : "server:room"
    return projectWait(p, first, owner ? wakeReason.server : wakeReason.room, owner, key,
      s.none ? noServer(chosen.model) : s.full)
  }
  const [brought, folder, wakeDir] = await Promise.all([
    media.length ? bringWithSound(s, media, { model: chosen.model, noteText, forceWords }) : Promise.resolve(undefined),
    folderFor(p, theirs, !!wakeNote),
    wakeNote ? writeWakeFiles(s, p, wakeNote) : Promise.resolve(undefined),
  ])
  if (changed()) return
  const carry = await buildCarry(p, allNotes, folder, carriedTurn, allClosed, noteGuard)
  if (changed()) return
  const now = project(p.id)
  if (!now || now.archived) return
  let built = buildTurn(now, notes, brought?.text ?? "", folder, undefined, carry, wakeDir)
  const title = theirs
    ? `${t3.titles.god(now).slice(0, 100).trimEnd()} · members${lineAtStart && ` #${lineAtStart.slice(-6)}`}`
    : lineAtStart ? t3.titles.god(now, lineAtStart) : t3.titles.god(now)
  const soundOpt: t3.SoundSendOptions | undefined = brought?.attachments.length
    ? {
        attachments: brought.attachments,
        buildFallback: async () => {
          const fbFiles = await brought.buildFallbackText()
          built = buildTurn(now, notes, fbFiles, folder, undefined, carry, wakeDir)
          return built.message
        },
      }
    : undefined
  try {
    const run = await t3.start(s, now, { title, model: chosen.model, base: `origin/${now.branch}`, branch: `ichor/god-${newId().slice(-6)}`, message: built.message, sound: soundOpt })
    if (changed()) {
      addLeaving(p.id, run)
      return
    }
    if (!acceptStart()) {
      await t3.stop(run).catch(() => {})
      return
    }
    const turnWent = brought?.went ?? []
    saveNotesWent(now, notes, turnWent)
    setTurn(p, theirs, { ...run, told: built.told, heardNews: built.heardNews, heardMissed: built.heardMissed, turn: carriedTurn, ...(turnWent.length ? { went: [...turnWent] } : {}) }, ids, carriedTurn ? { lane, turn: carriedTurn } : undefined)
    if (old && old.server !== run.server) void t3.settle(old).catch(() => {})
  } catch (e) {
    if (changed() || project(p.id)?.archived) return
    failedStarts.set(snapshot, { first, queued: open, carried: allNotes, model: chosen.model })
    if (e instanceof Error && LIMIT.test(e.message, chosen.model)) spent(chosen.model, e.message)
    throw e
  }
}

type Answer = {
  reply?: unknown
  asks?: unknown
  answers?: unknown
  notes?: unknown
  quests?: unknown
  steer?: unknown
  answer?: unknown
  remember?: unknown
  tell?: unknown
  routines?: unknown
  todo?: unknown
  schedule?: unknown
  save?: unknown
  read?: unknown
  fix?: unknown
}

function parseReadTargets(raw: unknown): string[] {
  return list(raw, 12)
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map(x => x.trim().slice(0, 240))
}

type ParsedSave = {
  rawFile: string
  filePath: string
  why: string
  replaces?: string
  rawReplaces?: string
  op?: home.ChangeOp
  opErr?: string
}

function hasSaveAttempt(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === false || raw === "") return false
  if (Array.isArray(raw)) return raw.length > 0
  return true
}

function parseGodSaves(raw: unknown): ParsedSave[] {
  if (!hasSaveAttempt(raw)) return []
  if (!Array.isArray(raw)) {
    return [{ rawFile: "", filePath: "", why: "Update God's folder", opErr: "Save must be a list of file changes." }]
  }
  const out: ParsedSave[] = []
  for (const x of raw.slice(0, 10)) {
    if (!x || typeof x !== "object" || Array.isArray(x)) {
      out.push({ rawFile: "", filePath: "", why: "Update God's folder", opErr: "Save entry could not be read." })
      continue
    }
    const rawFile = typeof x.file === "string" ? x.file.trim() : typeof x.path === "string" ? x.path.trim() : ""
    const filePath = normalizeSavePath(rawFile)
    const rawWhy = typeof x.why === "string" ? x.why.trim() : ""
    const why = rawWhy || (filePath ? `Update ${filePath}` : "Update God's folder")
    const rawReplaces = typeof x.replaces === "string" ? x.replaces.trim() : ""
    const replaces = rawReplaces ? normalizeSavePath(rawReplaces) : undefined

    let op: home.ChangeOp | undefined
    let opErr: string | undefined
    if (typeof x.old === "string" && x.old.length > 0 && (typeof x.new === "string" || typeof x.text === "string")) {
      const replacement = typeof x.new === "string" ? x.new : (x.text as string)
      op = { op: "replace", path: filePath, old: x.old, text: replacement }
    } else if (typeof x.add === "string" && x.add.length > 0) {
      op = { op: "append", path: filePath, text: x.add }
    } else if (typeof x.text === "string") {
      op = { op: "write", path: filePath, text: x.text }
    } else {
      opErr = "Save needs add, text, or old and new."
    }
    out.push({ rawFile, filePath, why, ...(replaces && { replaces }), ...(rawReplaces && { rawReplaces }), op, opErr })
  }
  if (raw.length > 10) {
    out.push({ rawFile: "", filePath: "", why: "Update God's folder", opErr: "At most 10 files can be saved in one turn." })
  }
  return out
}

function stripFrontMatter(text: string): string {
  const norm = text.replace(/\r\n/g, "\n")
  if (!norm.startsWith("---\n")) return norm
  const rest = norm.slice(4)
  const endIdx = rest.search(/^---[ \t]*(?:\n|$)/m)
  if (endIdx < 0) return norm
  return rest.slice(endIdx).replace(/^---[ \t]*\n?/, "")
}

function bodyHashes(op: home.ChangeOp): { textHash?: string; lineHashes?: string[] } {
  if (!("text" in op)) return {}
  const body = stripFrontMatter(op.text)
  const norm = body.replace(/\s+/g, " ").trim().toLowerCase()
  if (!norm) return {}
  const lines = [...new Set(
    body.split("\n")
      .map(l => l.replace(/\s+/g, " ").trim().toLowerCase())
      .filter(l => l.length > 0)
  )].slice(0, 20)
  return {
    textHash: shortHash(norm),
    ...(lines.length && { lineHashes: lines.map(shortHash) }),
  }
}

function pathKey(p: string): string {
  const cleaned = p.trim().replace(/^\/+|\/+$/g, "").toLowerCase()
  if (!cleaned) return ""
  const skill = /^skills\/([^/]+)\/skill\.md$/.exec(cleaned)
  if (skill) return skill[1]!
  if (cleaned === "god/instructions.md") return "instructions"
  const wsInst = /^god\/([^/]+)\/instructions\.md$/.exec(cleaned)
  if (wsInst) return `instructions:${wsInst[1]!}`
  const parts = cleaned.split("/")
  const base = (parts.at(-1) ?? "").replace(/\.[^.]+$/, "")
  if (base === "instructions") {
    return parts.length >= 3 ? `instructions:${parts[parts.length - 2]!}` : "instructions"
  }
  if (!base || base === "skill" || base === "readme" || base === "index") {
    return parts.length >= 2 ? parts[parts.length - 2]! : base
  }
  return base
}

function formatRefusedLine(r: RefusedSave): string {
  if (r.forbidden) return `Not saved to the folder: ${r.error}.`
  return r.path ? `Not saved (${r.path}): ${r.error}` : `Not saved to the folder: ${r.error}`
}

function formatTurnDone(done: TurnDone): string {
  const lines: string[] = []
  for (const q of done.quests ?? []) lines.push(`- Quest ${q.n}: ${q.title}`)
  for (const a of done.answers ?? []) lines.push(`- Answered question on quest ${a.quest}`)
  for (const s of done.steers ?? []) lines.push(`- Steered quest ${s.quest} (${s.do})`)
  for (const f of done.saved ?? []) lines.push(`- Saved: ${f.path}`)
  for (const r of done.remember ?? []) lines.push(`- Remembered: ${r}`)
  for (const h of done.routines ?? []) lines.push(`- Routine: ${h}`)
  for (const sc of done.schedules ?? []) lines.push(`- Schedule: ${sc}`)
  for (const t of done.tell ?? []) lines.push(`- Told ${t.god}: ${t.text.slice(0, 120)}`)
  for (const td of done.todos ?? []) lines.push(`- To-do ${td.what}: ${td.text}`)
  return lines.join("\n")
}

function saveOpKey(op: home.ChangeOp): string {
  const norm = op.op === "replace"
    ? { op: op.op, path: op.path, old: op.old.trim(), text: op.text.trim() }
    : op.op === "remove"
      ? { op: op.op, path: op.path }
      : { op: op.op, path: op.path, text: op.text.trim() }
  return shortHash(JSON.stringify(norm))
}

function dedupGuard(done: TurnDone): TurnDone | undefined {
  const out: TurnDone = {
    ...(done.quests?.length && { quests: [...done.quests] }),
    ...(done.steers?.length && { steers: [...done.steers] }),
    ...(done.answers?.length && { answers: [...done.answers] }),
    ...(done.saveKeys?.length && { saveKeys: [...done.saveKeys] }),
    ...(done.remember?.length && { remember: [...done.remember] }),
    ...(done.routines?.length && { routines: [...done.routines] }),
    ...(done.schedules?.length && { schedules: [...done.schedules] }),
    ...(done.tell?.length && { tell: [...done.tell] }),
    ...(done.todos?.length && { todos: [...done.todos] }),
  }
  return Object.keys(out).length ? out : undefined
}

function mergeTurnDone(a: TurnDone | undefined, b: TurnDone | undefined): TurnDone {
  const out: TurnDone = {}
  const quests = [...(a?.quests ?? [])]
  for (const q of b?.quests ?? []) if (!quests.some(x => x.n === q.n)) quests.push(q)
  if (quests.length) out.quests = quests

  const steers = [...(a?.steers ?? [])]
  for (const s of b?.steers ?? []) if (!steers.some(x => x.quest === s.quest && x.do === s.do && x.text === s.text)) steers.push(s)
  if (steers.length) out.steers = steers

  const answers = [...(a?.answers ?? [])]
  for (const x of b?.answers ?? []) if (!answers.some(y => y.question === x.question && y.note === x.note)) answers.push(x)
  if (answers.length) out.answers = answers

  const saved = [...(a?.saved ?? [])]
  for (const s of b?.saved ?? []) if (!saved.some(x => x.id === s.id && x.path === s.path)) saved.push(s)
  if (saved.length) out.saved = saved

  const saveKeys = [...new Set([...(a?.saveKeys ?? []), ...(b?.saveKeys ?? [])])]
  if (saveKeys.length) out.saveKeys = saveKeys

  const remember = [...(a?.remember ?? [])]
  for (const r of b?.remember ?? []) if (!remember.some(x => alike(x, r))) remember.push(r)
  if (remember.length) out.remember = remember

  const routines = [...new Set([...(a?.routines ?? []), ...(b?.routines ?? [])])]
  if (routines.length) out.routines = routines

  const schedules = [...new Set([...(a?.schedules ?? []), ...(b?.schedules ?? [])])]
  if (schedules.length) out.schedules = schedules

  const tell = [...(a?.tell ?? [])]
  for (const t of b?.tell ?? []) {
    if (!tell.some(x => x.god.toLowerCase() === t.god.toLowerCase() && (x.text === t.text || alike(x.text, t.text)))) tell.push(t)
  }
  if (tell.length) out.tell = tell

  const todos = [...(a?.todos ?? [])]
  for (const td of b?.todos ?? []) {
    if (!todos.some(x => x.id === td.id && x.what === td.what && x.text === td.text)) todos.push(td)
  }
  if (todos.length) out.todos = todos

  return out
}

function saveNoteGuards(notes: Note[], done: TurnDone) {
  const guard = dedupGuard(done)
  if (!guard) return
  for (const m of notes) {
    const cur = get("message", m.id) as Note | undefined
    if (!cur || cur.note !== "open") continue
    save("message", { ...cur, done: mergeTurnDone(cur.done, guard) } as Note)
  }
}

function cloneTurn(run: Run, notes: Note[]): RunTurn {
  const base: RunTurn = !run.turn
    ? { notes: notes.map(m => m.id), started: run.started, reads: 0, saveRetries: 0, done: {}, refused: [] }
    : {
        notes: [...run.turn.notes],
        started: run.turn.started,
        reads: run.turn.reads ?? 0,
        ...(run.turn.readStopped && { readStopped: run.turn.readStopped }),
        saveRetries: run.turn.saveRetries ?? 0,
        ...(run.turn.saveStopped && { saveStopped: run.turn.saveStopped }),
        done: mergeTurnDone(undefined, run.turn.done),
        refused: [...(run.turn.refused ?? [])],
        ...(run.turn.follow && { follow: run.turn.follow }),
        ...(run.turn.held && { held: run.turn.held }),
        ...(run.turn.asked && { asked: true }),
        ...(run.turn.missed !== undefined && { missed: run.turn.missed }),
        ...(run.turn.toolAsks !== undefined && { toolAsks: run.turn.toolAsks }),
      }
  for (const id of base.notes) {
    const m = get("message", id) as Note | undefined
    if (m?.done) base.done = mergeTurnDone(base.done, dedupGuard(m.done))
  }
  return base
}

function flushTurnNotices(p: Project, turn: RunTurn, notes: Note[]) {
  const first = get("message", turn.notes[0]!) ?? notes[0]!
  const todoTurn = !!first.todo || notes.some(m => !!m.todo)
  const isPrivate = privateTurn(notes)
  const saved = (turn.done.saved ?? []).map(s => ({ ...s, ...home.saveState(s.id) }))
  if (saved.length) {
    const id = `reply-${first.id}-${turn.started}`
    if (!get("message", id)) {
      save("message", { id, project: p.id, from: "god", text: `Saved in ${saved.map(s => s.path).join(", ")}.`, turn: turn.started, saved, ...(todoTurn && { todoOnly: true }), ...(isPrivate && { ownerOnly: true }), at: Math.max(Date.now(), freshAt(p)) })
    }
  }
  for (let i = 0; i < turn.refused.length; i++) {
    const r = turn.refused[i]!
    const prefix = r.malformed ? "save-bad" : "save-refused"
    tellChat(`${prefix}-${first.id}-${turn.started}-${i + 1}`, p.id, formatRefusedLine(r), (todoTurn || isPrivate) ? { ...(todoTurn && { todoOnly: true }), ...(isPrivate && { ownerOnly: true }) } : undefined)
  }
  if (turn.readStopped) {
    tellChat(`read-failed-${first.id}-${turn.started}`, p.id, `Could not read from the folder (${turn.readStopped}).`, (todoTurn || isPrivate) ? { ...(todoTurn && { todoOnly: true }), ...(isPrivate && { ownerOnly: true }) } : undefined)
  }
}

const GOD_ASKS = 2

/** The God has nobody to ask: stop and carry on without turn.missed + 1, at most twice per turn, then fail with a message. */
function handleGodAsking(
  p: Kept,
  lane: string,
  run: KeptRun,
  notes: Note[],
  why: string,
  follow?: FollowUp,
) {
  void t3.stop(run).catch(() => {})
  const theirs = ofMembers(notes)
  const base: RunTurn = run.turn
    ? { ...run.turn, ...(follow && { follow }), pending: undefined }
    : cloneTurn(run, notes)
  const asked = base.toolAsks ?? 0
  if (asked < GOD_ASKS) {
    setTurn(p, theirs, undefined, undefined, { lane, turn: { ...base, toolAsks: asked + 1 } })
    return
  }
  const openLeft = notes.filter(m => (get("message", m.id) ?? m).note === "open")
  if (openLeft.length) {
    flushTurnNotices(p, base, notes)
    saveNoteGuards(openLeft, base.done)
    for (const m of openLeft) {
      const nowM = get("message", m.id) as Note | undefined
      if (nowM?.note !== "open") continue
      save("message", { ...nowM, missed: MISSES, state: "failed" })
      tellChat(missedId(nowM), p.id, missedLine(nowM, scrubEngineText(why)), (nowM.todo || privateNote(nowM)) ? { ...(nowM.todo && { todoOnly: true }), ...(privateNote(nowM) && { ownerOnly: true }) } : undefined)
    }
    setTurn(p, theirs, undefined, undefined, { lane, turn: undefined })
    return
  }
  failTurn(p, lane, { ...base, missed: MISSES }, notes, why, undefined)
}

function failTurn(
  p: Kept,
  lane: string,
  turn: RunTurn,
  notes: Note[],
  why: string,
  nextRun: Run | undefined,
) {
  const cleanWhy = scrubEngineText(why)
  const theirs = ofMembers(notes)
  const openLeft = notes.filter(m => (get("message", m.id) ?? m).note === "open")
  if (openLeft.length) miss(p, openLeft, cleanWhy)
  const nextMissed = (turn.missed ?? 0) + 1
  const openStillActive = openLeft.some(m => ((get("message", m.id) as Note | undefined)?.missed ?? 0) < MISSES)
  const givenUp = nextMissed >= MISSES || (openLeft.length > 0 && !openStillActive)
  const cleanTurn: RunTurn = { ...turn, pending: undefined, missed: nextMissed }

  if (givenUp) {
    postHeld(p, turn)
    flushTurnNotices(p, cleanTurn, notes)
    if (openLeft.length) {
      saveNoteGuards(openLeft, cleanTurn.done)
    } else {
      const first = (get("message", cleanTurn.notes[0]!) as Note | undefined) ?? notes[0]
      if (first) {
        const priv = privateNote(first) || privateTurn(notes)
        tellChat(
          `unanswered-${first.id}-${cleanTurn.started}`,
          p.id,
          `I could not answer the question in ${priv ? "your private message" : `"${oneLine(first.text || citePreview(first.cites)).slice(0, 200)}"`} (${oneLine(cleanWhy).slice(0, 200)}). Ask it again.`,
          (first.todo || priv) ? { ...(first.todo && { todoOnly: true }), ...(priv && { ownerOnly: true }) } : undefined,
        )
      }
    }
    setTurn(p, theirs, nextRun, undefined, { lane, turn: undefined })
    return
  }

  // Keep the turn record with the open/waiting notes so the next try continues from it.
  setTurn(p, theirs, nextRun, undefined, { lane, turn: cleanTurn })
}

async function sendFollowUp(p: Kept, run: KeptRun, link: string, lineAtStart: string): Promise<void> {
  const changed = () => freshId(p) !== lineAtStart
  const turn = run.turn
  const pending = turn?.pending
  if (!turn || !pending) return
  const follow = pending.follow
  const allTurnNotes = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  const nextNotes = pending.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  const notesForPrompt = nextNotes.length ? nextNotes : allTurnNotes
  const lane = turnLane(p, turn, allTurnNotes[0] ?? notesForPrompt[0]!)
  const folderReady = home.status().state !== "off"
  const theirs = ofMembers(allTurnNotes)
  const noSaveNow = noSavePromptLine(allTurnNotes, folderReady)
  const doneText = formatTurnDone(turn.done)
  const contents = follow.kind === "read" ? await home.readForGod(follow.targets, prompts.READ_LIMIT, undefined, folderOf(p)) : ""
  const cutForm = follow.kind === "read" && readHasCutSkill(follow.targets, contents)
  if (changed()) { addLeaving(p.id, run); return }
  const afterRead = project(p.id)
  const stillSame = afterRead && runOf(afterRead, theirs)
  if (!afterRead || afterRead.archived || stillSame?.thread !== run.thread || stillSame.started !== run.started) return
  const refusedList = turn.refused.map(r => ({ path: r.path, error: r.error }))
  const canRemember = !theirs
  let stopped: Run | undefined
  let leftRun: Run | undefined
  try {
    await tellRun(run, () => {
      if (changed()) throw new FreshChanged()
      const promptNotes = formatNotes(afterRead, notesForPrompt)
      if (follow.kind === "read") {
        return prompts.godRead(contents, promptNotes, follow.last, noSaveNow, {
          ...(doneText && { done: doneText }),
          ...(refusedList.length && { refused: refusedList }),
          ...(cutForm && { cutForm: true }),
        })
      }
      if (follow.kind === "near") return prompts.godNear(follow.what, promptNotes, doneText || undefined)
      if (follow.kind === "read-refused") {
        return prompts.godReadRefused(follow.why, promptNotes, noSaveNow, {
          ...(doneText && { done: doneText }),
          ...(refusedList.length && { refused: refusedList }),
          usedUp: follow.usedUp,
        })
      }
      if (follow.kind === "answer-only") {
        return prompts.godAnswerOnly(refusedList, promptNotes, {
          ...(doneText && { done: doneText }),
        })
      }
      return prompts.godSaveRefused(refusedList, promptNotes, follow.forbidden ? undefined : home.workspaceFolder(afterRead), {
        forbidden: follow.forbidden,
        secret: follow.secret,
        fixable: follow.fixable,
        canRemember,
        ...(doneText && { done: doneText }),
      })
    }, r => {
      if (changed()) { leftRun = r; return }
      if (project(p.id)?.archived) { stopped = r; return }
      const clearedTurn: RunTurn = { ...turn, follow, pending: undefined }
      setTurn(afterRead, theirs, { ...r, link: link || r.link, told: run.told, heardNews: run.heardNews, heardMissed: run.heardMissed, turn: clearedTurn }, notesForPrompt.map(m => m.id), { lane, turn: clearedTurn })
    })
    if (leftRun) { addLeaving(p.id, leftRun); return }
    if (stopped) await t3.stop(stopped).catch(() => {})
  } catch (e) {
    if (e instanceof FreshChanged || changed()) {
      addLeaving(p.id, leftRun ?? run)
      return
    }
    if (project(p.id)?.archived) return
    const rawErr = e instanceof Error ? e.message : String(e)
    const plainErr = e instanceof t3.AgentFailure ? e.message : scrubEngineText(rawErr)
    console.error(`The God of ${p.name} could not send follow-up turn:`, plainErr)
    const cur = project(p.id)
    const curRun = cur && runOf(cur, theirs)
    if (!cur || cur.archived || curRun?.thread !== run.thread || curRun.started !== run.started) return
    if (e instanceof t3.Asking) {
      handleGodAsking(cur, lane, run, notesForPrompt, "I waited for an answer that Ichor cannot give", follow)
      return
    }
    const serverGone = !get("server", run.server) || (e instanceof t3.AgentFailure && e.gone === "server")
    if (serverGone) {
      if (notesForPrompt[0]) waits(cur, notesForPrompt, "follow:server-gone", plainErr)
      const carried: RunTurn = { ...turn, follow, pending: undefined }
      setTurn(cur, theirs, undefined, undefined, { lane, turn: carried })
      return
    }
    const gone = e instanceof t3.AgentFailure && e.gone === "agent"
    const timedOut = Date.now() - (pending.at ?? run.started) > retryTiming.timeoutMs
    if (gone || timedOut) {
      failTurn(cur, lane, { ...turn, follow }, notesForPrompt, plainErr, undefined)
      return
    }
    const tries = (pending.tries ?? 0) + 1
    const nextPending: PendingFollow = { ...pending, tries, retryAt: Date.now() + Math.min(retryTiming.maxMs, tries * retryTiming.baseMs) }
    const turnWithPending: RunTurn = { ...turn, follow, pending: nextPending }
    setTurn(cur, theirs, { ...run, link: link || run.link, turn: turnWithPending }, notesForPrompt.map(m => m.id), { lane, turn: turnWithPending })
    if (tries >= MISSES && notesForPrompt[0]) waits(cur, notesForPrompt, "follow:failed", plainErr)
  }
}

async function reading(p: Kept) {
  if (p.archived) return
  const rawNotes = (p.reading ?? []).map(id => get("message", id)).filter((m): m is Note => !!m)
  if (!rawNotes.length) return void save("project", { ...p, reading: undefined })
  const theirs = ofMembers(rawNotes)
  const lineAtStart = freshId(p)
  const changed = () => freshId(p) !== lineAtStart
  let run = runOf(p, theirs)
  if (!run || run.ended) return void save("project", { ...p, reading: undefined })
  // Fresh turns read only open notes; follow-up turns keep notes that closed as quest/steer while waiting for their answer.
  const notes = run.turn ? rawNotes : rawNotes.filter(m => m.note === "open")
  if (!notes.length) return void setTurn(p, theirs, { ...run, ended: Date.now() }, undefined)
  const lane = turnLane(p, run.turn, (run.turn?.notes[0] ? (get("message", run.turn.notes[0]) as Note | undefined) : undefined) ?? notes[0]!)

  let l: t3.Look & { lost?: boolean }
  if (run.turn?.pending) {
    const pending = run.turn.pending
    const pendingAt = pending.at ?? run.started
    if (pending.retryAt && Date.now() < pending.retryAt && Date.now() - pendingAt <= retryTiming.timeoutMs) return
    let look: t3.Look & { lost?: boolean }
    try {
      look = await t3.look(run)
    } catch (e) {
      if (e instanceof t3.AgentFailure && e.gone === "agent") {
        look = { state: "failed", text: "", link: run.link, gone: "agent", why: e.message }
      } else if (e instanceof t3.AgentFailure && e.gone === "server") {
        look = { state: "failed", text: "", link: run.link, gone: "server", lost: true, why: e.message }
      } else {
        const msg = e instanceof t3.AgentFailure ? e.message : scrubEngineText(e instanceof Error ? e.message : String(e))
        look = { state: "unknown", text: "", link: run.link, why: msg }
      }
    }
    if (changed()) { addLeaving(p.id, run); return }
    const now = project(p.id)
    const same = now && runOf(now, theirs)
    if (!now || now.archived || same?.thread !== run.thread || same.started !== run.started) return
    if (look.state === "unknown") {
      if (Date.now() - pendingAt > retryTiming.timeoutMs) {
        failTurn(now, lane, { ...run.turn, follow: pending.follow }, notes, look.why ?? "the turn took too long", undefined)
      }
      return
    }
    if (look.state === "busy") {
      // Follow-up already reached T3 before restart and is currently running; clear pending without sending again.
      const clearedTurn: RunTurn = { ...run.turn, follow: pending.follow, pending: undefined }
      setTurn(now, theirs, { ...run, link: look.link || run.link, started: Date.now(), ended: undefined, seen: pending.seen, seenCount: pending.runCount, turn: clearedTurn }, pending.notes, { lane, turn: clearedTurn })
      return
    }
    const sentAlready = (pending.runCount !== undefined && look.runCount !== undefined && look.runCount > pending.runCount)
      || (look.state === "done" && !!look.text && (!pending.seen || shortHash(look.text) !== pending.seen))
    if (look.state === "done" && !sentAlready) {
      // Previous answer is still the latest in T3: send the persisted follow-up without applying the first answer again.
      await sendFollowUp(now, run, look.link || run.link, lineAtStart)
      return
    }
    if (look.state === "asks") {
      handleGodAsking(now, lane, run, notes, look.why ?? "I waited for an answer that Ichor cannot give", pending.follow)
      return
    }
    if (look.state === "failed" && !sentAlready) {
      if (look.lost || look.gone === "server") {
        if (notes[0]) waits(now, notes, "read:lost", look.why ?? `The server ${run.server} is gone.`)
        const carried: RunTurn = { ...run.turn, follow: pending.follow, pending: undefined }
        setTurn(now, theirs, undefined, undefined, { lane, turn: carried })
        return
      }
      failTurn(now, lane, { ...run.turn, follow: pending.follow }, notes, look.why ?? (look.gone === "agent" ? "The agent is gone." : "The agent failed."), undefined)
      return
    }
    // Follow-up already ran and finished before restart: clear pending and process its answer directly.
    const clearedTurn: RunTurn = { ...run.turn, follow: pending.follow, pending: undefined }
    run = { ...run, link: look.link || run.link, turn: clearedTurn }
    setTurn(now, theirs, run, pending.notes, { lane, turn: clearedTurn })
    l = look
  } else {
    l = await patient(run)
  }

  if (changed()) { addLeaving(p.id, run); return }
  const now = project(p.id)
  const same = now && runOf(now, theirs)
  if (!now || now.archived || same?.thread !== run.thread || same.started !== run.started) return
  const done: Run = { ...run, link: l.link, ended: Date.now() }
  if (l.state === "busy") {
    if (Date.now() - run.started > TURN_MS) {
      void t3.stop(run).catch(() => {})
      noteGodEnd(now.id, run.started, "failed", "The turn took too long.")
      if (run.went?.some(w => w.way === "sound")) markSoundFailed(notes)
      if (run.turn) {
        failTurn(now, lane, run.turn, notes, "the turn took too long", undefined)
        return
      }
      setTurn(now, theirs, undefined, undefined)
      return miss(now, notes.filter(m => (get("message", m.id) ?? m).note === "open"), "the turn took too long")
    }
    if (l.link && l.link !== run.link) setTurn(now, theirs, { ...run, link: l.link }, now.reading)
    return
  }
  // A model with nothing left and a server that is gone are not the fault of the notes.
  if (limitHit(l, run.model)) {
    const lm = limitModelOf(run)
    spent(lm, limitSaid(l))
    noteGodEnd(now.id, run.started, "failed", `The model ${lm} has reached its limit.`)
    const carried = run.turn ? { ...run.turn, pending: undefined } : undefined
    return setTurn(now, theirs, { ...done, told: undefined, turn: undefined }, undefined, carried ? { lane, turn: carried } : undefined)
  }
  if (l.lost || l.gone === "server") {
    const why = l.why ?? `The server ${run.server} is gone.`
    waits(now, notes, "read:lost", why)
    noteGodEnd(now.id, run.started, "lost", why)
    const carried = run.turn ? { ...run.turn, pending: undefined } : undefined
    return setTurn(now, theirs, undefined, undefined, carried ? { lane, turn: carried } : undefined)
  }
  if (l.state === "asks") {
    handleGodAsking(now, lane, run, notes, l.why ?? "I waited for an answer that Ichor cannot give")
    return
  }
  const a = l.state === "done" ? t3.answer<Answer>(l.text) : undefined
  if (!a) {
    const why = scrubEngineText(l.why ?? "my answer could not be read")
    noteGodEnd(now.id, run.started, "failed", scrubEngineText(l.why ?? "The answer could not be read."))
    if (run.went?.some(w => w.way === "sound")) markSoundFailed(notes)
    const gone = l.state === "failed" && l.gone === "agent"
    const nextRun = gone ? undefined : { ...done, told: undefined, turn: undefined }
    if (run.turn) {
      failTurn(now, lane, run.turn, notes, why, nextRun)
      return
    }
    const openLeft = notes.filter(m => (get("message", m.id) ?? m).note === "open")
    setTurn(now, theirs, nextRun, undefined)
    if (openLeft.length) miss(now, openLeft, why)
    return
  }

  // Wake turns only consider "fix" and "reply"; every other field is ignored so agent text cannot steer the God.
  const wakeNote = notes.length === 1 && notes[0]!.wake ? notes[0]! : undefined
  if (wakeNote) {
    const res = applyWakeAnswer(now, wakeNote, a)
    if (res.ok) {
      setTurn(now, theirs, { ...done, turn: undefined }, undefined, { lane, turn: undefined })
    } else {
      setTurn(now, theirs, { ...done, told: undefined, turn: undefined }, undefined, { lane, turn: undefined })
      miss(now, [wakeNote], res.why)
    }
    return
  }

  const res = applyStep(now, notes, a, run, true)
  if (res.follow) {
    // Store the turn and pending follow-up synchronously with the applied actions before anything is awaited.
    const pending: PendingFollow = {
      follow: res.follow,
      notes: res.nextNotes.map(m => m.id),
      seen: l.text ? shortHash(l.text) : undefined,
      runCount: l.runCount,
      at: Date.now(),
    }
    const turnWithPending: RunTurn = { ...res.turn, follow: res.follow, pending }
    const runWithPending: KeptRun = { ...run, link: l.link || run.link, turn: turnWithPending }
    setTurn(now, theirs, runWithPending, pending.notes, { lane, turn: turnWithPending })
    if (res.newlySaved) home.homeTick()
    if (changed()) { addLeaving(p.id, runWithPending); return }
    const fresh = project(p.id)
    if (fresh && !fresh.archived) await sendFollowUp(fresh, runWithPending, l.link || run.link, lineAtStart)
    return
  }

  if (res.unhandled) {
    if (res.newlySaved) home.homeTick()
    const why = res.missWhy ?? "I did not deal with it"
    noteGodEnd(now.id, run.started, "done")
    if (run.turn) {
      failTurn(now, lane, res.turn, notes, why, { ...done, told: undefined, turn: undefined })
      return
    }
    setTurn(now, theirs, { ...done, told: undefined, turn: undefined }, undefined)
    if (res.left.length) miss(now, res.left, why)
    return
  }

  noteGodEnd(now.id, run.started, "done")
  // After a left-out note, keep dedup guards on open notes and clear `told` so the next turn sends everything in full again.
  if (res.left.length) saveNoteGuards(res.left, res.turn.done)
  const nextRun: Run = res.left.length
    ? { ...done, told: undefined, heardNews: undefined, heardMissed: undefined, turn: undefined }
    : { ...done, heardNews: undefined, heardMissed: undefined, turn: undefined }
  setTurn(now, theirs, nextRun, undefined, { lane, turn: undefined })
  if (res.left.length) miss(now, res.left, res.missWhy ?? "I did not deal with it")
}

function miss(p: Project, notes: Note[], why: string) {
  const cleanWhy = scrubEngineText(why)
  for (const m of notes) {
    const now = get("message", m.id) as Note | undefined
    if (now?.note !== "open") continue
    const missed = (now.missed ?? 0) + 1
    if (!now.wake && missed >= MISSES && now.about && fallbackAbout(p, now)) continue
    save("message", { ...now, missed, state: missed >= MISSES ? "failed" : undefined })
    if (now.wake) {
      if (missed >= MISSES) fallbackAsk(now.wake.quest, now.wake.n)
      continue
    }
    if (missed === MISSES) tellChat(missedId(now), p.id, missedLine(now, cleanWhy, MISSES), (now.todo || privateNote(now)) ? { ...(now.todo && { todoOnly: true }), ...(privateNote(now) && { ownerOnly: true }) } : undefined)
  }
}

const OWNER_ONLY_FIRST = "Only the owner can put a quest first."

function cannotFirstReason(p: Project, q: Quest): string {
  if (q.state === "pushing" || q.state === "going") return `Quest ${q.n} cannot be put first because it is already going live.`
  if (q.state === "delivered") return `Quest ${q.n} cannot be put first because it is already ${p.live ? "live" : "delivered"}.`
  if (q.state === "stopped") return `Quest ${q.n} cannot be put first because it was stopped.`
  return `Quest ${q.n} cannot be put first right now.`
}

function firstStatusSentence(p: Project, q: Quest): string {
  const cur = get("quest", q.id) ?? q
  const qTasks = all("task").filter(t => t.quest === cur.id)
  const peers = all("quest").filter(o => o.project === p.id)
  const byN = new Map(peers.map(o => [o.n, o.title]))
  let view: Quest = cur
  const unbegun = !cur.replanned
    && cur.round <= 1
    && !qTasks.some(t => t.state !== "waiting" || t.tries > 0 || !!t.run)
    && !(cur.events ?? []).some(e => e.what === "begun" || e.what === "done")
  if (cur.first && unbegun && (cur.state === "posted" || (cur.state === "planning" && !cur.leader) || cur.state === "working")) {
    if (!cur.anyway && !cur.behind?.length) {
      const openByN = new Map<number, Quest>()
      for (const o of peers) if (isOpenDep(o)) openByN.set(o.n, o)
      const deps = directDeps(cur, openByN)
      if (deps.length) {
        const behind = deps.map(o => o.n)
        const behindStuck = deps.filter(o => o.state === "stuck").map(o => o.n)
        view = { ...cur, behind, ...(behindStuck.length && { behindStuck }) }
      } else if (!openWait(cur).open) {
        view = { ...cur, events: [...(cur.events ?? []), { at: Date.now(), what: "waits" as const, cause: "room" as const }] }
      }
    }
  }
  const s = say(view, qTasks, {
    guest: false,
    ask: p.push === "ask",
    live: !!p.live,
    archived: !!p.archived,
    title: n => byN.get(n),
  })
  return s.now
}

/** Does what the God answered, and gives back the notes that it left out. Its answer is untrusted text. */
export function apply(p: Project, notes: Note[], a: Answer, run: Run, now?: number): Note[] {
  return applyStep(p, notes, a, run, false, now).left
}

function applyStep(
  p: Project,
  notes: Note[],
  a: Answer,
  run: Run,
  followCapable: boolean,
  now = todoClock.now(),
): { left: Note[]; turn: RunTurn; follow?: FollowUp; nextNotes: Note[]; newlySaved: boolean; missWhy?: string; unhandled?: boolean } {
  const turn = cloneTurn(run, notes)
  const allTurnNotes = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  const notePool = allTurnNotes.length ? allTurnNotes : notes
  // Match the whole reference. A foreign ID can end in a valid turn tag.
  // Only a unique tag printed beside a note can substitute for its full ID.
  const uniqueNote = (id: string, answer = false) => {
    const matches = notePool.filter(m => id === m.id || id === tag(m.id) || (answer && id === `[${tag(m.id)}]`))
    return matches.length === 1 ? matches[0] : undefined
  }
  const noteOf = (raw: unknown) => {
    if (typeof raw !== "string") return undefined
    const id = raw.trim().replace(/^\[([^\[\]]+)\]$/, "$1")
    if (!id) return undefined
    return uniqueNote(id)
  }
  const byNumber = (n: number) => all("quest").find(q => q.n === n && q.project === p.id)
  const reQuestOf = (m: Note) => {
    if (m.re?.quest) {
      const q = get("quest", m.re.quest)
      if (q && q.project === p.id) return q
    }
    return aboutQuestOf(p, m)
  }
  const citeQuestOf = (m: Note) => {
    if (!m.cites?.length) return undefined
    const ids = [...new Set(m.cites.map(c => c.quest).filter((id): id is string => !!id))]
    if (ids.length !== 1) return undefined
    const q = get("quest", ids[0]!)
    return q && q.project === p.id ? q : undefined
  }
  const { questWords, joinQuestWords } = questFormatter(
    m => replyOrigin(p, m.re!, guest(m) || (isShared(p) && !ownerOnlyMessage(m))),
    (m, maxTotal): string => {
      const { todo, orig } = todoOrigin(p, m)
      const origText = orig ? questWords(orig, maxTotal) : ""
      const todoText = todo?.text ?? ""
      if (origText && todoText) return `${origText}\n${todoText}`
      return origText || todoText
    },
  )
  const authorOf = (m: Note) => m.todo ? todoOrigin(p, m).orig?.by : m.by

  const fallbackQuests = new Set<number>()
  const said = list(a.notes, 100).flatMap(x => {
    if (typeof x?.id !== "string") return []
    const kind = typeof x.became === "string" ? x.became.split(":")[0]!.trim()
      : !Object.hasOwn(x, "became") && x.as === "answer" ? "answer" : ""
    const m = kind === "answer" ? uniqueNote(x.id, true) : noteOf(x.id)
    if (!m) return []
    let qn = Number(x.quest)
    if (kind === "steer" && !byNumber(qn)) {
      const rq = reQuestOf(m) ?? citeQuestOf(m)
      if (rq) { qn = rq.n; fallbackQuests.add(rq.n) }
    }
    return [{ m, kind, quest: qn, why: clean(x.why, 300) }]
  })
  const wanted = list(a.quests, 25)
  const answerEntries = parseAnswers(a.answer)
  const readTargets = parseReadTargets(a.read)
  const hasSave = hasSaveAttempt(a.save)
  const todoTurn = notePool.some(m => !!m.todo)
  const theirs = ofMembers(notePool)
  const trusted = !theirs
  const hasTodo = trusted && list(a.todo, 25).length > 0
  const reply = hide(clean(a.reply, 8_000))
  const hasOpenNow = notes.some(m => (get("message", m.id) ?? m).note === "open")
  const namesNote = said.length > 0
    || wanted.some(q => list(q?.notes, 100).some(noteOf))
    || answerEntries.some(x => !!noteOf(x.note))
    || list(a.steer, 20).some(s => !!noteOf(s?.note))
  // An answer with a save, read, or to-do (or a final reply for already-closed notes) is still applied.
  if (!namesNote && !hasSave && !readTargets.length && !hasTodo && (hasOpenNow || !reply)) {
    return { left: notes.filter(m => (get("message", m.id) ?? m).note === "open"), turn, nextNotes: notes, newlySaved: false, unhandled: true }
  }

  const first = notePool[0] ?? notes[0]!
  const preClosed = new Map<string, Message["became"]>(
    notePool
      .map(m => get("message", m.id) ?? m)
      .filter(m => m.note === "done")
      .map(m => [m.id, m.became]),
  )
  const closed = new Set<string>(preClosed.keys())
  const doneNote = (m: Note, kind: NonNullable<Message["became"]>["kind"], q?: Quest, why?: string, linkQuest?: string) => {
    closed.add(m.id)
    const cur = get("message", m.id) as Note | undefined
    if (cur?.note === "done") {
      // One message with several wishes: each one shows what became of it.
      const b = cur.became
      if (q && b && b.quest !== q.id && !b.also?.some(a => a.quest === q.id)) save("message", { ...cur, became: b.quest ? { ...b, also: [...(b.also ?? []), { kind, quest: q.id }] } : { ...b, kind, quest: q.id }, quest: cur.quest ?? q.id })
      return
    }
    close(m, kind, q, why, linkQuest)
  }

  const decideNotices: string[] = []
  const addDecideNotice = (line?: string) => { if (line && !decideNotices.includes(line)) decideNotices.push(line) }
  let decideRefused = false
  let otherAccepted = false
  // Members do not put quests first, teach the God about the owner, touch the folder, or send it to other Gods.
  const firstResults: { ok: boolean; text: string; quest?: number }[] = []

  // What the God is asked about once: a quest near to an open one, words for one that takes no more, and a promise that nobody keeps.
  const ask: string[] = [], held: Held[] = []
  const askable = followCapable && !turn.asked && !readTargets.length && !hasSave
  const several = (m: Note) => new Set(said.filter(s => s.m === m && s.kind !== "dropped" && s.kind !== "answer").map(s => `${s.kind} ${s.quest}`)).size > 1 || wanted.filter(x => list(x?.notes, 100).some(id => noteOf(id) === m)).length + new Set(list(a.steer, 20).map(x => Number(x?.quest))).size > 1
  // A continued read can finish a second explicit wish. Replayed answers from
  // other turns and already handled targets have no further authority.
  const continuing = (m: Note) => !!run.turn && (turn.reads > 0 || turn.asked || turn.saveRetries > 0)
    && (turn.done.quests?.some(d => d.notes.includes(m.id)) || turn.done.steers?.some(d => d.notes.includes(m.id)))
  const anotherWish = (m: Note, title: string) => continuing(m) && title.length >= 4
    && m.text.toLowerCase().includes(title.toLowerCase())
    && !turn.done.quests?.some(d => d.notes.includes(m.id) && d.title.toLowerCase() === title.toLowerCase())
  const since = run.started
  const over = (q: Quest) => (q.state === "delivered" || q.state === "stopped") && (overAt(q) ?? 0) >= since
  const replyQuestOf = (m: Note) => {
    if (!m.re?.quest) return undefined
    const q = get("quest", m.re.quest)
    return q && q.project === p.id ? q : undefined
  }
  const singleMentionedQuest = (text: string): Quest | undefined => {
    const nums = new Set<number>()
    for (const m of text.matchAll(/\bquests?\s*#?(\d+)\b/gi)) {
      const n = Number(m[1])
      if (Number.isInteger(n) && n > 0) nums.add(n)
    }
    return nums.size === 1 ? byNumber([...nums][0]!) : undefined
  }

  // 1. Apply quests at once and guard against duplicates across steps.
  let questFirstUsed = (turn.done.steers ?? []).some(ds => ds.do === "first")
  const newQuests: Quest[] = []
  const claimed = new Set(wanted.flatMap(x => list(x?.notes, 100).flatMap(id => noteOf(id)?.id ?? [])))
  type ParsedQuestEntry = {
    place: number
    title: string
    goal: string
    from: Note[]
    noteKey: string
    campaignName: string
    afterPlaces: number[]
    leader?: string
  }
  const parsedQuests: ParsedQuestEntry[] = []
  const unstarted = new Set<string>()
  for (let i = 0; i < wanted.length; i++) {
    const x = wanted[i]
    const place = i + 1
    const title = clean(x?.title, 120), goal = clean(x?.goal, 6_000)
    let from = [...new Set(list(x?.notes, 100).flatMap(id => noteOf(id) ?? []))]
    // It did not say which notes: then those that it calls a quest and that no other quest has.
    if (!from.length && list(x?.notes, 100).length) continue
    if (!from.length) from = notes.length === 1 ? notes : said.filter(s => s.kind === "quest" && !claimed.has(s.m.id)).map(s => s.m)
    const campaignName = clean(x?.campaign, 60).replace(/\s+/g, " ").trim()
    // An answer, decision or suggestion must not silently turn into background work.
    // Independent campaign parts share a source. Ordinary quests need their own wish.
    from = from.filter(m => {
      // A delayed answer cannot turn a settled note into a new campaign.
      // Only a still-pending clarification from this turn may use it again.
      if (preClosed.has(m.id) && !anotherWish(m, title)) return false
      const dispositions = said.filter(s => s.m === m)
      const wishes = dispositions.filter(s => s.kind === "quest").length
      if (dispositions.length && !wishes) return false
      const previous = parsedQuests.filter(entry => entry.from.includes(m))
      if (previous.length < Math.max(1, wishes)) return true
      if (campaignName && previous.some(entry => entry.campaignName === campaignName)) return true
      // A separate, explicitly named request can share the same message.
      if (title.length >= 4 && m.text.toLowerCase().includes(title.toLowerCase())) return true
      if (title && goal) unstarted.add(hide(title))
      return false
    })
    if (!title || !goal || !from.length) continue
    for (const m of from) claimed.add(m.id)
    const afterPlaces = [...new Set(
      list(x?.after, 25)
        .map(v => typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN)
        .filter(k => Number.isInteger(k) && k >= 1 && k < place),
    )].sort((a, b) => a - b)
    const leader = clean(x?.leader, 60).replace(/\s*\(.*$/, "") || undefined
    parsedQuests.push({
      place,
      title,
      goal,
      from,
      noteKey: from.map(m => m.id).sort().join(","),
      campaignName,
      afterPlaces,
      leader,
    })
  }

  // Match against already-existing quests 1-to-1: exact title first, then alike, so similar titles in one answer stay distinct.
  const doneNotesByN = new Map<number, string[]>()
  for (const dq of turn.done.quests ?? []) {
    const prev = doneNotesByN.get(dq.n) ?? []
    doneNotesByN.set(dq.n, [...new Set([...prev, ...dq.notes])])
  }
  const existingPool = all("quest")
    .filter(q => q.project === p.id)
    .map(q => ({
      quest: q,
      notes: new Set<string>([...((q as Quest & { notes?: string[] }).notes ?? []), ...(doneNotesByN.get(q.n) ?? [])]),
    }))
  const matchedExisting: (Quest | undefined)[] = new Array(parsedQuests.length)
  const usedExisting = new Set<number>()
  const sharesNote = (poolNotes: Set<string>, from: Note[]) => from.some(m => poolNotes.has(m.id))

  for (let i = 0; i < parsedQuests.length; i++) {
    const entry = parsedQuests[i]!
    const hit = existingPool.find(e =>
      !usedExisting.has(e.quest.n)
      && sharesNote(e.notes, entry.from)
      && e.quest.title.toLowerCase() === entry.title.toLowerCase(),
    )
    if (hit) {
      matchedExisting[i] = hit.quest
      usedExisting.add(hit.quest.n)
    }
  }
  for (let i = 0; i < parsedQuests.length; i++) {
    if (matchedExisting[i]) continue
    const entry = parsedQuests[i]!
    const hit = existingPool.find(e =>
      !usedExisting.has(e.quest.n)
      && sharesNote(e.notes, entry.from)
      && alike(e.quest.title, entry.title),
    )
    if (hit) {
      matchedExisting[i] = hit.quest
      usedExisting.add(hit.quest.n)
    }
  }

  // Group entries with the same campaign name from the same note(s); a campaign of one is a normal quest.
  const campGroups = new Map<string, number[]>()
  for (let i = 0; i < parsedQuests.length; i++) {
    const entry = parsedQuests[i]!
    if (!entry.campaignName) continue
    const key = `${entry.campaignName.toLowerCase()}\0${entry.noteKey}`
    const arr = campGroups.get(key)
    if (arr) arr.push(i)
    else campGroups.set(key, [i])
  }
  const campaignForIdx = new Map<number, { id: string; name: string; order: number }>()
  for (const idxs of campGroups.values()) {
    if (idxs.length < 2) continue
    const existingCampId = idxs.map(i => matchedExisting[i]?.campaign?.id).find((id): id is string => !!id)
    const id = existingCampId ?? newId()
    const name = parsedQuests[idxs[0]!]!.campaignName
    for (let order = 0; order < idxs.length; order++) {
      campaignForIdx.set(idxs[order]!, { id, name, order: order + 1 })
    }
  }

  const placeToQuestN = new Map<number, number>()
  for (let i = 0; i < parsedQuests.length; i++) {
    const entry = parsedQuests[i]!
    let existing = matchedExisting[i]
    const { title, goal, from } = entry
    const x = wanted[entry.place - 1]
    if (!existing && wanted.length === 1 && !from.some(m => anotherWish(m, title))) {
      const prevQuestId = from.map(m => preClosed.get(m.id)).find(b => b?.kind === "quest" && b.quest)?.quest
      if (prevQuestId) existing = get("quest", prevQuestId)
    }
    const campaign = campaignForIdx.get(i)
    const after = [...new Set(
      entry.afterPlaces
        .map(k => placeToQuestN.get(k))
        .filter((n): n is number => n !== undefined && n !== existing?.n),
    )].sort((a, b) => a - b)
    const aboutTarget = from.map(m => aboutQuestOf(p, m)).find((q): q is Quest => !!q)
    const replyTarget = from.map(m => replyQuestOf(m)).find((q): q is Quest => !!q)
    const saidQuestNum = said.find(s => s.kind === "quest" && from.includes(s.m) && s.quest > 0)?.quest
    const saidTarget = saidQuestNum ? byNumber(saidQuestNum) : undefined
    const builtNums = buildsOnNumbers({ n: Number.MAX_SAFE_INTEGER, title, goal })
    const builtTarget = builtNums.length === 1 ? byNumber(builtNums[0]!) : undefined
    const singleNote = from.length === 1 && !several(from[0]!) ? from[0]! : undefined
    const mentionedTarget = singleNote ? (singleMentionedQuest(goal) ?? singleMentionedQuest(singleNote.text)) : undefined
    const chainQuest = aboutTarget ?? replyTarget ?? saidTarget ?? builtTarget ?? mentionedTarget
    const by = from.map(authorOf).find(Boolean)
    const hero = entry.leader
    const small = x?.small === true && !hero && !campaign && !after.length
    const wished = Math.min(...from.map(m => m.at))
    const made: Held = {
      title, goal, words: from.map(m => questWords(m)).filter(Boolean),
      media: noteMedia(p, from), by,
      hero, ...(small && { small }), ...(Number.isFinite(wished) && { wished }),
      notes: from.map(m => m.id), near: 0,
      ...(chainQuest && { chain: chainQuest.id }),
    }
    const near = existing || campaign || after.length || turn.asked ? undefined : twin(p, made)
    if (near && askable) {
      const visible = theirs ? publicQuest(near) : near
      held.push({ ...made, near: near.n })
      ask.push(`Your quest "${title}" looks the same as quest ${near.n} "${visible.title}" (${visible.goal.replace(/\s+/g, " ").slice(0, 300)}). ${stage(near) === "late" ? `Quest ${near.n} is nearly live and takes no more: when it is about the same, send this quest again and say in its goal that it builds on quest ${near.n}.` : `When it is: "steer" quest ${near.n}, or "same" when it has all of it.`} When it is something else, send this quest again and say in "why" in one sentence what is different.`)
      continue
    }
    const before = turn.held?.find(h => h.notes.some(n => made.notes.includes(n)) && (wanted.length === 1 || alike(h.title, title)))
    if (before) turn.held = turn.held!.filter(h => h !== before)
    let q: Quest
    if (existing) {
      q = existing
    } else if (campaign || after.length) {
      q = post(p, { ...made, campaign, after, whole: campaign ? made.words.length : undefined })
    } else if (before) {
      q = postNear(p, { ...made, near: before.near, chain: made.chain ?? before.chain }, said.find(s => made.notes.includes(s.m.id))?.why)
    } else {
      const campaign = chainQuest ? joinCampaign(p, chainQuest) : undefined
      q = post(p, { ...made, goal: naming(p, made, saidQuestNum), ...(campaign && { campaign }) })
    }
    newQuests.push(q)
    placeToQuestN.set(entry.place, q.n)
    if (!(turn.done.quests ?? []).some(dq => dq.n === q.n)) {
      turn.done.quests = [...(turn.done.quests ?? []), { n: q.n, title: q.title, notes: entry.from.map(m => m.id) }]
      otherAccepted = true
    }
    if (x?.first === true && !questFirstUsed) {
      questFirstUsed = true
      if (!existing) {
        if (!trusted) {
          turn.done.steers = [...(turn.done.steers ?? []), { quest: q.n, do: "first", notes: from.map(m => m.id) }]
          firstResults.push({ ok: false, text: OWNER_ONLY_FIRST, quest: q.n })
        } else if (canMarkFirst(q)) {
          act(q, "first")
          turn.done.steers = [...(turn.done.steers ?? []), { quest: q.n, do: "first", notes: from.map(m => m.id) }]
          firstResults.push({ ok: true, text: firstStatusSentence(p, q), quest: q.n })
        } else {
          turn.done.steers = [...(turn.done.steers ?? []), { quest: q.n, do: "first", notes: from.map(m => m.id) }]
          firstResults.push({ ok: false, text: cannotFirstReason(p, q), quest: q.n })
        }
      }
    }
    for (const m of entry.from) doneNote(m, "quest", q)
  }

  // 1.4. Deterministically apply authenticated owner replies to `settled-*` repeat messages before model redirection.
  const corrRes = applySettledCorrection(p, notePool, doneNote)
  for (const line of corrRes.notices) addDecideNotice(line)

  // 1.5. Apply answers to open agent questions (owner-only, exact words, secret/unread guards, TurnDone dedup).
  const ansRes = applyAnswers({ p, notePool, noteOf, raw: a.answer, turnDone: turn.done, doneNote })
  for (const id of corrRes.handled) ansRes.touchedNotes.add(id)
  if (ansRes.accepted > 0) otherAccepted = true
  if (ansRes.refused) decideRefused = true
  for (const line of ansRes.notices) addDecideNotice(line)
  // 2. Apply steers at once and guard against duplicates across steps.
  const ownerTurn = isOwnerTurn(notePool)
  const replyQuests = new Set(notePool.flatMap(m => { const rq = reQuestOf(m); return rq ? [rq.n] : [] }))
  const singleFallback = fallbackQuests.size === 1
    ? [...fallbackQuests][0]
    : replyQuests.size === 1 ? [...replyQuests][0] : undefined
  const steers = list(a.steer, 20).map(x => {
    let n = Number(x?.quest)
    if (!byNumber(n) && singleFallback !== undefined) n = singleFallback
    const hasNote = typeof x?.note === "string" && x.note.trim().length > 0
    return { n, do: String(x?.do), text: clean(x?.text, 4_000), hasNote, note: hasNote ? String(x.note) : undefined }
  })
  for (const n of new Set([...steers.map(s => s.n), ...said.filter(s => s.kind === "steer").map(s => s.quest)])) {
    const q = byNumber(n)
    const todo = steers.filter(s => s.n === n)
    if (!q) {
      for (const s of todo) {
        if (!isOwnerDecision(s.do)) continue
        decideRefused = true
        addDecideNotice(!ownerTurn ? OWNER_ONLY : "There is no such quest.")
        const targetNotes = s.hasNote ? (noteOf(s.note) ? [noteOf(s.note)!] : []) : said.filter(x => x.kind === "steer" && x.quest === n).map(x => x.m)
        if (!ownerTurn) for (const m of targetNotes) doneNote(m, "answer")
      }
      continue
    }
    const saidForN = said.filter(s => s.kind === "steer" && s.quest === n && !ansRes.touchedNotes.has(s.m.id))
    const from = [...new Set(saidForN.filter(s => {
      if (preClosed.has(s.m.id)) {
        const prev = preClosed.get(s.m.id)
        if (!continuing(s.m) || prev?.quest === q.id || prev?.also?.some(a => a.quest === q.id)) return false
        if (!new RegExp(`\\b(?:quest\\s*#?|q)${q.n}\\b`, "i").test(s.m.text)) return false
      }
      return !closed.has(s.m.id) || get("message", s.m.id)?.became?.quest !== q.id
    }).map(s => s.m))]
    const steerNotesAll = [...new Set(saidForN.map(s => s.m))]
    if (saidForN.length > 0 && !from.length) continue
    if (!from.length && notePool.every(m => preClosed.has(m.id))) continue
    if (!todo.length) {
      if (!from.length) continue
      todo.push({ n, do: "add", text: "", hasNote: false, note: undefined })
    }
    let now: Quest = q
    let ranBasicSteer = false
    for (const s of todo) {
      if (isOwnerDecision(s.do)) {
        const explicitNote = s.hasNote ? noteOf(s.note) : undefined
        const mediaFrom = s.hasNote ? (explicitNote ? [explicitNote] : []) : steerNotesAll
        const res = applyOwnerDecision({
          q: now,
          action: s.do,
          ownerTurn,
          hasExplicitNote: s.hasNote,
          explicitNote,
          steerNotes: steerNotesAll,
          turnDone: turn.done,
          media: noteMedia(p, mediaFrom),
          doneNote,
        })
        if (res.ok && !res.skipped) {
          otherAccepted = true
          now = get("quest", now.id) ?? now
        } else if (res.refused) {
          decideRefused = true
          addDecideNotice(res.notice)
        }
        continue
      }
      // An addition to a closed quest creates a new one. Require the note that
      // actually requested this change, even when the model supplied its own text.
      if (s.do === "add" && !from.length) continue
      // Of a message with several wishes only the part that is meant goes in.
      const joined = joinQuestWords(from)
      const steerText = s.do === "add" ? (from.length && !(s.text && from.some(several)) ? joined || s.text : s.text || joined) : undefined
      if (s.do === "add" && steerText && askable && (over(q) || stage(q) !== "open")) {
        ask.push(over(q) ? `Quest ${n} went ${q.state === "delivered" ? "live" : "off"} while you were deciding: say so when it has this, else make a new quest that names quest ${n}.` : `Quest ${n} takes no more (${stage(q) === "late" ? "nearly live" : q.state}): make a new quest that says it builds on quest ${n}, and tell why.`)
        from.length = 0
        continue
      }
      const already = (turn.done.steers ?? []).some(ds =>
        ds.quest === n && ds.do === s.do && (
          s.do !== "add"
          || ds.text === steerText
          || (!!ds.text && !!steerText && alike(ds.text, steerText))
          || (from.length === 0 && ds.notes.some(id => notePool.some(m => m.id === id)))
        )
      )
      if (already) { ranBasicSteer = true; continue }
      if (s.do === "pause" || s.do === "resume") {
        // Whoever may not do it with a button may not have the God do it either.
        const what = s.do
        if ((from.length ? from : notePool).some(m => guest(m) && !moves(now, m.by!).includes(what))) {
          tellChat(`may-not-${first.id}-${n}-${what}`, p.id, `Quest ${n} goes on: only the owner, or whoever wished for it, can ${what} it.`)
          continue
        }
        act(now, s.do)
        turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: s.do, notes: from.map(m => m.id) }]
        ranBasicSteer = true
        otherAccepted = true
      } else if (s.do === "first") {
        if (!trusted) {
          turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: "first", notes: from.map(m => m.id) }]
          firstResults.push({ ok: false, text: OWNER_ONLY_FIRST, quest: n })
        } else if (!canMarkFirst(now)) {
          turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: "first", notes: from.map(m => m.id) }]
          firstResults.push({ ok: false, text: cannotFirstReason(p, now), quest: n })
        } else {
          ranBasicSteer = true
          act(now, "first")
          now = get("quest", now.id) ?? now
          turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: "first", notes: from.map(m => m.id) }]
          firstResults.push({ ok: true, text: firstStatusSentence(p, now), quest: n })
        }
      } else if (s.do === "add" && steerText) {
        // The person's exact words travel with the quest, and the God's only when there are none.
        const privateSource = (from.length ? from : notePool).some(m => !m.wake && ownerOnlyMessage(m))
        now = improve(now, { text: steerText, change: s.text, media: noteMedia(p, from), by: from.find(m => m.by)?.by, note: from.length > 0 && from.every(m => m.about === q.id && !guest(m)), ...(from.length && { notes: from.map(m => m.id) }), ...(privateSource && { privateSource: true }) })
        turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: "add", text: steerText, notes: from.map(m => m.id) }]
        ranBasicSteer = true
        otherAccepted = true
      }
    }
    if (ranBasicSteer) for (const m of from) doneNote(m, "steer", now)
    else if (firstResults.some(r => !r.ok && r.quest === n)) for (const m of from) doneNote(m, "answer")
  }

  // The same as a quest that is there. A quest that nobody does is no answer: then it is asked once more, and after that made.
  // Its reply says that somebody does it, and that is untrue: then Ichor says what is.
  let instead: string | undefined
  for (const s of said) if (s.kind === "same") {
    const q = byNumber(s.quest)
    if (q && q.state !== "stopped" && !(over(q) && askable)) {
      doneNote(s.m, "same", q)
      alsoFor(q, s.m.by, s.m.id)
    } else if (askable) {
      ask.push(!q ? `There is no quest ${s.quest}. Say which one has it, or make a new quest.` : q.state === "stopped" ? `Quest ${q.n} was stopped, so nobody does it. Make a new quest that names quest ${q.n}.` : `Quest ${q.n} went live while you were deciding. Say that it is live, or make a new quest when it lacks something.`)
    } else if (!closed.has(s.m.id)) {
      const reference = q && (canCopyQuest(q) ? `Quest ${q.n} ("${q.title}")` : `Quest ${q.n}`)
      const title = s.m.text.replace(/\s+/g, " ").slice(0, 80)
      const goal = `${s.m.text}${reference ? `\n\n${reference} wanted this and was stopped.` : ""}`
      const made = post(p, { title, goal, words: [questWords(s.m)], media: noteMedia(p, [s.m]), by: s.m.by, notes: [s.m.id] })
      doneNote(s.m, "quest", made)
      instead = `Nobody was doing this yet, so it is quest ${made.n} now.`
    }
  }
  if (turn.asked && turn.held?.length) {
    for (const h of turn.held) {
      if (!pendingHeld(p, turn, h) || h.notes.some(id => closed.has(id) || ansRes.touchedNotes.has(id))) continue
      if (said.some(s => h.notes.includes(s.m.id) && s.kind !== "quest") || steers.some(s => s.do === "add" && s.n === h.near)) continue
      const q = postNear(p, h)
      newQuests.push(q)
      turn.done.quests = [...(turn.done.quests ?? []), { n: q.n, title: q.title, notes: h.notes }]
      for (const m of notePool) if (h.notes.includes(m.id)) doneNote(m, "quest", q)
    }
    turn.held = undefined
  }

  // 3. Apply dropped notes at once.
  for (const s of said) {
    if (closed.has(s.m.id)) continue
    if (s.kind === "dropped" && s.why) doneNote(s.m, "dropped", undefined, s.why)
  }

  // 3b. Apply God's own to-dos after quests and steers (never for members).
  const stepTodoLines: TodoLine[] = []
  const explicitTodoIds = new Set<string>()
  let todoApplied = 0
  if (trusted && hasTodo) {
    const wakeTodoId = notePool.find(m => m.todo)?.todo?.id
    const res = applyGodTodos(p, a.todo, {
      notes: notePool,
      firstNote: first,
      turnStarted: turn.started,
      inWakeTurn: todoTurn,
      wakeTodoId,
      newQuests,
      doneTodos: turn.done.todos ?? [],
      now,
      noteOf,
    })
    stepTodoLines.push(...res.lines)
    for (const id of res.explicitIds) explicitTodoIds.add(id)
    if (res.doneTodos.length) turn.done.todos = res.doneTodos
    todoApplied = res.applied
  }
  const folderReady = home.status().state !== "off"
  const forbiddenWhy = saveForbiddenWhy(notePool)

  // 4. Apply good folder saves at once (one refused file never holds back the good files).
  type NewlySavedInfo = { file: SavedFile; replaces?: string; rawReplaces?: string; textHash?: string; lineHashes?: string[] }
  const newlySaved: SavedFile[] = []
  const newlySavedInfo: NewlySavedInfo[] = []
  const newlyRefused: RefusedSave[] = []
  const savedTexts: string[] = []
  let replyText = instead ?? reply
  if (unstarted.size) replyText += "\nNot started. Optional suggestions: " + [...unstarted].join(", ")
  if (hasSave) {
    if (forbiddenWhy) {
      newlyRefused.push({ path: "", error: forbiddenWhy, forbidden: true })
    } else {
      for (const entry of parseGodSaves(a.save)) {
        const whoName = `the God of ${p.name}`
        const safePath = looksSecret(entry.filePath) ? "(hidden)" : hide(entry.filePath).slice(0, 120)
        const badPath = !entry.filePath || !home.validWritePath(entry.filePath)

        if (entry.op && !entry.opErr && folderReady) {
          const key = saveOpKey(entry.op)
          if ((turn.done.saveKeys ?? []).includes(key)) {
            if (entry.rawFile && entry.rawFile !== entry.filePath && replyText.includes(entry.rawFile)) {
              replyText = replyText.replaceAll(entry.rawFile, entry.filePath)
            }
            if ("text" in entry.op) savedTexts.push(entry.op.text)
            continue
          }
        }
        if (turn.saveStopped) {
          newlyRefused.push({ path: safePath, error: "no more saves are allowed for this turn", forbidden: true })
          continue
        }
        if (entry.opErr || !entry.op) {
          newlyRefused.push({ path: safePath, error: entry.opErr ?? "Invalid save.", malformed: true, ...(badPath && { badPath: true }) })
          continue
        }
        if (!folderReady) {
          newlyRefused.push({ path: "", error: "the folder is turned off", forbidden: true })
          continue
        }
        const key = saveOpKey(entry.op)
        const rawSaveId = `god-${first.id}-${key}`
        const saveId = rawSaveId.length > 100 ? `god-${shortHash(first.id)}-${key}` : rawSaveId
        const res = home.queueSave([entry.op], entry.why, whoName, saveId)
        if (!res.ok) {
          const hashes = !res.secret && badPath ? bodyHashes(entry.op) : {}
          newlyRefused.push({
            path: safePath,
            error: hide(res.error),
            ...(res.secret && { secret: true }),
            ...(!res.secret && badPath && { badPath: true }),
            ...hashes,
          })
          continue
        }
        if (entry.rawFile && entry.rawFile !== entry.filePath && replyText.includes(entry.rawFile)) {
          replyText = replyText.replaceAll(entry.rawFile, entry.filePath)
        }
        const sf: SavedFile = { path: entry.filePath, id: res.id }
        newlySaved.push(sf)
        newlySavedInfo.push({
          file: sf,
          ...(entry.replaces && { replaces: entry.replaces }),
          ...(entry.rawReplaces && { rawReplaces: entry.rawReplaces }),
          ...bodyHashes(entry.op),
        })
        turn.done.saved = [...(turn.done.saved ?? []), sf]
        turn.done.saveKeys = [...(turn.done.saveKeys ?? []), key]
        if ("text" in entry.op) savedTexts.push(entry.op.text)
      }
    }
  }

  // Resolve earlier refusals against files genuinely saved on THIS step (never by order).
  if (turn.refused.length && newlySavedInfo.length) {
    const used = new Set<number>()
    const resolved = new Set<number>()
    const take = (refIdx: number, saveIdx: number) => { resolved.add(refIdx); used.add(saveIdx) }

    // Pass 1: exact same path (resolves non-badPath refusals including secret:true once really saved cleanly).
    for (let ri = 0; ri < turn.refused.length; ri++) {
      const r = turn.refused[ri]!
      if (r.forbidden || r.badPath || !r.path || r.path === "(hidden)") continue
      const si = newlySavedInfo.findIndex((s, i) => !used.has(i) && s.file.path === r.path)
      if (si >= 0) take(ri, si)
    }

    // Pass 2: badPath refusals matched explicitly via "replaces".
    for (let ri = 0; ri < turn.refused.length; ri++) {
      if (resolved.has(ri)) continue
      const r = turn.refused[ri]!
      if (r.forbidden || !r.badPath || !r.path) continue
      const si = newlySavedInfo.findIndex((s, i) => !used.has(i) && (s.replaces === r.path || s.rawReplaces === r.path))
      if (si >= 0) take(ri, si)
    }

    // Pass 3: badPath refusals matched by body textHash (ignoring YAML front matter).
    for (let si = 0; si < newlySavedInfo.length; si++) {
      if (used.has(si)) continue
      const s = newlySavedInfo[si]!
      if (!s.textHash) continue
      const cands: number[] = []
      for (let ri = 0; ri < turn.refused.length; ri++) {
        if (resolved.has(ri)) continue
        const r = turn.refused[ri]!
        if (!r.forbidden && r.badPath && r.textHash && r.textHash === s.textHash) cands.push(ri)
      }
      if (cands.length === 1) {
        take(cands[0]!, si)
      } else if (cands.length > 1) {
        const sk = pathKey(s.file.path)
        const byKey = sk ? cands.filter(ri => pathKey(turn.refused[ri]!.path) === sk) : []
        if (byKey.length === 1) take(byKey[0]!, si)
      }
    }

    // Pass 4: badPath refusals matched by unique normalized path stem (e.g. docs/beta.md -> skills/beta/SKILL.md).
    for (let si = 0; si < newlySavedInfo.length; si++) {
      if (used.has(si)) continue
      const s = newlySavedInfo[si]!
      const sk = pathKey(s.file.path)
      if (!sk) continue
      const cands: number[] = []
      for (let ri = 0; ri < turn.refused.length; ri++) {
        if (resolved.has(ri)) continue
        const r = turn.refused[ri]!
        if (!r.forbidden && r.badPath && r.path && pathKey(r.path) === sk) cands.push(ri)
      }
      if (cands.length === 1) take(cands[0]!, si)
    }

    // Pass 5: badPath refusals matched by unique strongest body line-hash overlap (>= 50% of refused lines).
    for (let si = 0; si < newlySavedInfo.length; si++) {
      if (used.has(si)) continue
      const s = newlySavedInfo[si]!
      if (!s.lineHashes?.length) continue
      const savedLines = new Set(s.lineHashes)
      let bestRi = -1
      let bestScore = 0
      let tied = false
      for (let ri = 0; ri < turn.refused.length; ri++) {
        if (resolved.has(ri)) continue
        const r = turn.refused[ri]!
        if (r.forbidden || !r.badPath || !r.lineHashes?.length) continue
        const hits = r.lineHashes.filter(h => savedLines.has(h)).length
        const ratio = hits / r.lineHashes.length
        if (hits > 0 && ratio >= 0.5) {
          if (ratio > bestScore) { bestScore = ratio; bestRi = ri; tied = false }
          else if (ratio === bestScore) { tied = true }
        }
      }
      if (bestRi >= 0 && !tied) take(bestRi, si)
    }

    turn.refused = turn.refused.filter((_, ri) => !resolved.has(ri))
  }
  for (const r of newlyRefused) {
    if (!turn.refused.some(e => e.path === r.path && e.error === r.error && !!e.forbidden === !!r.forbidden)) {
      turn.refused.push(r)
    }
  }

  // 5. Apply remember at once (deduplicated via alike()).
  if (trusted) {
    const now = project(p.id)!
    const memory = [...(now.memory ?? [])]
    let changed = false
    for (const raw of list(a.remember, 5)) {
      const text = clean(raw, 300)
      if (!text || looksSecret(text)) continue
      // One truth for each kind: do not store the same thing in both the folder and database memory.
      const low = text.toLowerCase()
      if (savedTexts.some(st => alike(st, text) || st.toLowerCase().includes(low) || st.split("\n").some(l => l.trim().length > 12 && alike(l.trim(), text)))) continue
      const i = memory.findIndex(m => alike(m.text, text))
      if (i < 0) {
        memory.push({ id: newId(), text, from: "the owner", at: Date.now() })
        changed = true
        if (!(turn.done.remember ?? []).some(r => alike(r, text))) turn.done.remember = [...(turn.done.remember ?? []), text]
      } else if (text.length > memory[i]!.text.length) {
        memory[i] = { ...memory[i]!, text }
        changed = true
      }
    }
    if (changed) { save("project", { ...now, memory: memory.slice(-60) }); otherAccepted = true }
  }

  // 6. Apply routines at once (only for the owner, never from a routine or to-do wake, deduplicated).
  if (trusted && !notePool.some(m => m.habit || m.todo)) {
    const ownerId = notePool.find(m => m.by && !project(m.by))?.by ?? all("user").find(u => u.role === "owner")?.id ?? "owner"
    const tz = defaultZone(ownerId)
    let idx = 0
    for (const x of list(a.routines, 5)) {
      idx++
      const rawWhen = clean(x?.when, 200), rawText = clean(x?.text, 2_000)
      if (!rawWhen && !rawText) continue
      const parsed = (rawWhen ? readWhen(rawWhen) : undefined) ?? (rawText ? readWhen(rawText) : undefined)
      const wishText = (rawText || parsed?.rest || "").trim()
      if (!parsed) {
        tellChat(`habit-bad-${first.id}-${idx}`, p.id, `I could not read when to run that routine ("${rawWhen || rawText}"). Set it in workspace settings.`)
        continue
      }
      const err = checkWhen(parsed.when)
      if (err) {
        tellChat(`habit-often-${first.id}-${idx}`, p.id, `I did not set that routine: ${err}`)
        continue
      }
      if (!wishText || looksSecret(wishText)) continue
      const whenLabel = sayWhen(parsed.when)
      const routineLabel = `${whenLabel}: ${wishText}`
      if ((turn.done.routines ?? []).some(r => r === routineLabel)) continue
      const existing = all("habit").filter(h => h.project === p.id)
      if (existing.some(h => sayWhen(h.when) === whenLabel && (h.text.toLowerCase() === wishText.toLowerCase() || alike(h.text, wishText)))) continue
      if (existing.length >= MAX_HABITS) {
        tellChat(`habit-limit-${first.id}-${idx}`, p.id, `This workspace already has ${MAX_HABITS} routines. Remove one in settings before adding another.`)
        continue
      }
      setHabit({ project: p.id, text: wishText, tz, when: parsed.when, on: true }, ownerId)
      turn.done.routines = [...(turn.done.routines ?? []), routineLabel]
      otherAccepted = true
    }
  }

  const scheduleActivity = canChangeSchedules(notePool) && applySchedules(p, first, a.schedule, turn)

  // 7. Apply tell to other Gods at once (deduplicated across steps).
  const hops = 1 + Math.max(0, ...notePool.map(m => m.hops ?? 0))
  if (trusted) for (const x of list(a.tell, 4)) {
    const other = all("project").find(o => o.id !== p.id && !o.archived && o.name.toLowerCase() === clean(x?.god, 100).toLowerCase())
    const text = clean(x?.text, 4_000)
    if (!other || !text || !mayTell(p, notePool, other)) continue
    if ((turn.done.tell ?? []).some(dt => dt.god.toLowerCase() === other.name.toLowerCase() && (dt.text === text || alike(dt.text, text)))) continue
    if (hops > HOPS) { tellChat(`hops-${first.id}-${other.id}`, p.id, `I did not send this to ${other.name} again, so that we do not talk in circles: ${text}`, { other: other.id }); continue }
    tellChat(`tell-${first.id}-${other.id}`, p.id, `To ${other.name}: ${text}`, { other: other.id })
    const tellNoteId = `tell-${Bun.hash(`${first.id}:${other.id}:${text}`).toString(16).padStart(16, "0")}`
    wish(other, { id: tellNoteId, text, by: p.id, hops })
    turn.done.tell = [...(turn.done.tell ?? []), { god: other.name, text }]
    otherAccepted = true
  }

  // 8. Decide whether a follow-up turn in the same thread must follow.
  const noReadNow = readForbiddenWhy(notePool, folderReady)
  let follow: FollowUp | undefined
  let readFailedWhy: string | undefined

  if (followCapable) {
    if (readTargets.length > 0) {
      if (!noReadNow && turn.reads < MAX_READ_TURNS) {
        turn.reads += 1
        if (newlyRefused.length > 0) turn.saveRetries += 1
        follow = { kind: "read", targets: readTargets, last: turn.reads >= MAX_READ_TURNS }
      } else if (!turn.readStopped) {
        const why = noReadNow ?? `limit of ${MAX_READ_TURNS} reads reached`
        turn.readStopped = why
        if (newlyRefused.length > 0) turn.saveRetries += 1
        follow = {
          kind: "read-refused",
          why,
          usedUp: !noReadNow,
        }
      } else {
        readFailedWhy = turn.readStopped
      }
    } else if (newlyRefused.length > 0 && turn.saveRetries < MAX_SAVE_RETRIES) {
      turn.saveRetries += 1
      const allForbidden = newlyRefused.every(r => r.forbidden)
      if (allForbidden) turn.saveStopped = true
      const hasSecret = newlyRefused.some(r => r.secret)
      const hasFixable = !allForbidden && newlyRefused.some(r => !r.secret && !r.forbidden)
      follow = { kind: "save-refused", forbidden: allForbidden, secret: hasSecret, fixable: hasFixable }
    } else if (newlyRefused.length > 0 && !turn.saveStopped) {
      turn.saveStopped = true
      follow = { kind: "answer-only" }
    }
  }

  if (!follow && ask.length) {
    turn.asked = true
    turn.held = held.length ? held : undefined
    follow = { kind: "near", what: ofMembers(notes) ? onlyOf(p, ask) : ask }
  }

  if (follow) {
    const priv = privateTurn(notePool)
    for (const line of decideNotices) {
      tellChat(`decide-${first.id}-${turn.started}-${shortHash(line)}`, p.id, line, (todoTurn || priv) ? { ...(todoTurn && { todoOnly: true }), ...(priv && { ownerOnly: true }) } : undefined)
    }
    if (stepTodoLines.length) emitTodoLine(p.id, stepTodoLines, now)
    // Hold back "answer" closure, in-between replies, and Not saved lines until the last turn.
    const openAfter = notes.filter(m => !closed.has(m.id))
    const nextNotes = openAfter.length ? openAfter : notes
    return { left: openAfter, turn, follow, nextNotes, newlySaved: newlySaved.length > 0 }
  }

  // Folder actions can be finished while the question still needs an answer.
  const incoming = turn.follow?.kind
  const afterRead = incoming === "read" || incoming === "read-refused"
  const afterRefusal = incoming === "save-refused" || incoming === "answer-only"
  if (followCapable && (afterRead || afterRefusal) && !reply && !readFailedWhy) {
    const openAfter = notes.filter(m => !closed.has(m.id))
    return {
      left: openAfter,
      turn,
      nextNotes: openAfter.length ? openAfter : notes,
      newlySaved: newlySaved.length > 0,
      unhandled: true,
      missWhy: afterRefusal
        ? "I did not reply after the save was refused"
        : incoming === "read-refused"
          ? "I did not reply after the folder read was refused"
          : "I did not reply after reading the folder",
    }
  }

  // 9. Final turn: close "answer" notes (never close as answered when a refused save stripped the reply), emit final reply, Not saved lines, decision notices, read failure notice, and answer back.
  const saveStrippedReply = followCapable && newlyRefused.length > 0
  if (!saveStrippedReply) {
    for (const s of said) {
      if (closed.has(s.m.id)) continue
      if (s.kind === "answer" && (reply || (turn.done.saved?.length ?? 0) > 0 || todoApplied > 0 || (turn.done.todos?.length ?? 0) > 0 || turn.refused.length > 0 || !!readFailedWhy || decideNotices.length > 0 || scheduleActivity || firstResults.length > 0)) {
        doneNote(s.m, "answer", undefined, undefined, reQuestOf(s.m)?.id ?? s.m.re?.quest)
      }
    }
    // A supplied note with a bad or missing id never authorizes answering the whole turn.
    if (todoApplied > 0 && (a.notes === undefined || (Array.isArray(a.notes) && !a.notes.length))) {
      for (const m of notes) {
        if (!closed.has(m.id)) doneNote(m, "answer", undefined, undefined, reQuestOf(m)?.id ?? m.re?.quest)
      }
    }
  }

  const allSaved = turn.done.saved ?? []
  const newlySavedIds = new Set(newlySaved.map(s => s.id))
  const savedWithState = allSaved.map(s => newlySavedIds.has(s.id) ? s : { ...s, ...home.saveState(s.id) })
  const decideStrippedReply = decideRefused && !otherAccepted && newlySaved.length === 0

  const firstRefusal = firstResults.find(r => !r.ok)
  const firstOk = [...firstResults].reverse().find(r => r.ok)
  const onlyFirstSteer = !turn.done.quests?.length
    && !allSaved.length
    && !turn.done.remember?.length
    && !turn.done.routines?.length
    && !turn.done.todos?.length && !scheduleActivity
    && !turn.done.tell?.length
    && !(turn.done.steers ?? []).some(s => s.do !== "first")
    && !said.some(s => s.kind === "answer" || s.kind === "dropped" || s.kind === "same")
  const replacedByFirst = !!firstRefusal || (!!firstOk && onlyFirstSteer)

  const fromPerson = notePool.some(m => !otherGodNote(m))
  const asks = fromPerson && !replacedByFirst && a.asks === true
  const withFirstReply = firstRefusal
    ? firstRefusal.text
    : firstOk
      ? (onlyFirstSteer || !replyText
          ? firstOk.text
          : replyText.includes(firstOk.text) ? replyText : `${replyText}\n${firstOk.text}`)
      : replyText

  // A reply must never claim a save that did not happen, nor stand as an in-between "opening file..." reply.
  const finalReply = readFailedWhy
    ? (allSaved.length ? `Saved in ${allSaved.map(s => s.path).join(", ")}.` : "")
    : decideStrippedReply || newlyRefused.length > 0
      ? (allSaved.length ? `Saved in ${allSaved.map(s => s.path).join(", ")}.` : "")
      : withFirstReply

  const answers = asks && finalReply && finalReply === reply ? quickAnswers(a.answers) : []

  // What is said to another God, or because of it, is not for members who do not belong to that one.
  // What answers a to-do wake is only for the owner, never for members of a shared God.
  const otherGod = notePool.find(m => m.other)?.other
  const isPrivate = privateTurn(notePool)
  const privOpt = (todoTurn || isPrivate) ? { ...(todoTurn && { todoOnly: true }), ...(isPrivate && { ownerOnly: true }) } : undefined
  const replyId = `reply-${first.id}-${turn.started}`
  if ((finalReply || savedWithState.length) && !get("message", replyId)) {
    save("message", {
      id: replyId,
      project: p.id,
      from: "god",
      text: finalReply,
      turn: run.started,
      asks: decideStrippedReply ? false : asks,
      ...(!decideStrippedReply && asks && theirs && { to: first.by }),
      ...(otherGod && { other: otherGod }),
      ...(todoTurn && { todoOnly: true }),
      ...(isPrivate && { ownerOnly: true }),
      ...(!decideStrippedReply && answers.length > 0 && { answers }),
      ...(savedWithState.length && { saved: savedWithState }),
      at: Math.max(Date.now(), freshAt(p)),
    })
  }
  const refusalLines = turn.refused.map(r => formatRefusedLine(r))
  for (let i = 0; i < refusalLines.length; i++) {
    const r = turn.refused[i]!
    const prefix = r.malformed ? "save-bad" : "save-refused"
    tellChat(`${prefix}-${first.id}-${turn.started}-${i + 1}`, p.id, refusalLines[i]!, privOpt)
  }
  for (const line of decideNotices) {
    tellChat(`decide-${first.id}-${turn.started}-${shortHash(line)}`, p.id, line, privOpt)
  }
  const readFailedLine = readFailedWhy ? `Could not read from the folder (${readFailedWhy}).` : undefined
  if (readFailedLine) {
    tellChat(`read-failed-${first.id}-${turn.started}`, p.id, readFailedLine, privOpt)
  }
  // Kick off background push AFTER saving the reply message so Message.saved can be marked pushed cleanly.
  if (newlySaved.length) home.homeTick()

  // Settle any to-do wake notes that closed in this turn, emit at most one to-do chat line, and clear heard owner news.
  if (trusted) {
    for (const m of notePool) {
      if (!m.todo || !closed.has(m.id)) continue
      const curM = get("message", m.id)
      const td = get("todo", m.todo.id)
      if (!curM || !td) continue
      const line = settleClosedTodoWake(p, td, curM, {
        now,
        asks,
        explicit: explicitTodoIds.has(td.id),
        turnStarted: turn.started,
      })
      if (line) stepTodoLines.push(line)
    }
    if (stepTodoLines.length) emitTodoLine(p.id, stepTodoLines, now)
    clearHeardTodoNews(p.id, run.heardNews, run.heardMissed)
  }

  // What another God asked gets one answer back at the end of the turn.
  const extraLines = [...refusalLines, ...decideNotices, ...(readFailedLine ? [readFailedLine] : [])]
  const answerBack = extraLines.length > 0
    ? [finalReply, ...extraLines].filter(Boolean).join("\n")
    : finalReply
  for (const id of new Set(notePool.filter(m => closed.has(m.id) && !m.back && m.by).map(m => m.by!))) {
    const asker = project(id)
    if (asker && !asker.archived && answerBack && hops <= HOPS && !(turn.done.tell ?? []).some(t => t.god.toLowerCase() === asker.name.toLowerCase())) {
      wish(asker, { text: answerBack, by: p.id, hops, back: true })
    }
  }

  const left = notes.filter(m => !closed.has(m.id))
  return {
    left,
    turn,
    nextNotes: left,
    newlySaved: newlySaved.length > 0,
    ...(readFailedWhy && { missWhy: noReadNow ? "I asked to read the folder when this turn may not read it" : "I asked to read too many times without dealing with it" }),
    ...(saveStrippedReply && !readFailedWhy && { missWhy: "I tried to save again after saves were stopped" }),
  }
}
