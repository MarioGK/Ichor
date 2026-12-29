import { actionOverflow, checkpoint, CLASSIFICATIONS, ordinary, QUEST_BATCH, reconcile, replyParts } from "./coverage-recovery.ts"
import { localNumber } from "../conversation-target.ts"
import { mentioned, validSource, validTurn } from "./targets.ts"
import { applyGodTidy } from "./tidy.ts"
import { todoScope } from "./todo-review.ts"
import { isOwnerNote, parseAnswers } from "../decide.ts"
import { defaultZone, MAX_HABITS, setHabit } from "../habits.ts"
import * as home from "../home.ts"
import { alike } from "../leaders.ts"
import { onlyOf, ownerOnlyMessage } from "../member.ts"
import { questFormatter } from "../quest-text.ts"
import { clean, list, tellChat } from "../quests.ts"
import { writtenAsk } from "../god-suggestion.ts"
import { godChoices, withLostChoices } from "../quick-answer.ts"
import { runNow, SCHEDULE_IDS, setSchedule } from "../schedules.ts"
import { hide, looksSecret } from "../secret.ts"
import { all, get, newId, save } from "../store.ts"
import { applyGodTodos, pendingWish, releaseWishes, clearHeardTodoNews, emitTodoLine, settleClosedTodoWake, sameTodo, todoClock } from "../todos.ts"
import type { FollowUp, Message, Project, Quest, Run, RunTurn, ScheduleId, TodoLine, When } from "../types.ts"
import { checkWhen, readWhen, sayWhen } from "../when.ts"
import { applyQuestChat } from "./apply-quest-chat.ts"
import { attachOptionImages, type GodVisuals } from "./visuals.ts"
import { applyQuestsAndSteers, pickupAnswer } from "./apply-quests.ts"
import { consumeDeletion } from "./delete-quest.ts"
import { automaticNotice, noticeId } from "./notices.ts"
import { refinement } from "./refinement.ts"
import { tooSoon } from "./talk-first.ts"
import { wish } from "./notes.ts"
import { routineRequested, scheduleRequested } from "./schedule-request.ts"
import {
  applyFolderSaves,
  cloneTurn,
  formatRefusedLine,
  hasSaveAttempt,
  mergeTurnDone,
  parseReadTargets,
} from "./saves.ts"
import {
  aboutQuestOf,
  canChangeSchedules,
  close,
  freshAt,
  guest,
  HOPS,
  isGodTidy,
  isShared,
  MAX_READ_TURNS,
  MAX_SAVE_RETRIES,
  mayTell,
  ofMembers,
  otherGodNote,
  privateTurn,
  project,
  readForbiddenWhy,
  replyOrigin,
  saveForbiddenWhy,
  SCHEDULE_NAMES,
  shortHash,
  tag,
  todoOrigin,
  type Answer,
  type Note,
} from "./shared.ts"

function applySchedules(p: Project, first: Note, notePool: Note[], raw: unknown, turn: RunTurn): boolean {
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
    if (!scheduleRequested(notePool, x)) {
      tellChat(`unrequested-schedule-${first.id}-${idx}`, p.id, "No schedule changed. Open Schedules to change a time or run one now.")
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

function applyRemember(p: Project, rawList: unknown, savedTexts: string[], turn: RunTurn): boolean {
  const now = project(p.id)!
  const memory = [...(now.memory ?? [])]
  let changed = false
  for (const raw of list(rawList, 5)) {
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
  if (changed) save("project", { ...now, memory: memory.slice(-60) })
  return changed
}

function applyRoutines(p: Project, first: Note, notePool: Note[], rawRoutines: unknown, turn: RunTurn): boolean {
  let accepted = false
  const ownerId = notePool.find(m => m.by && !project(m.by))?.by ?? all("user").find(u => u.role === "owner")?.id ?? "owner"
  const tz = defaultZone(ownerId)
  let idx = 0
  for (const x of list(rawRoutines, 5)) {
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
    accepted = true
  }
  return accepted
}

function applyTell(p: Project, first: Note, notePool: Note[], rawTell: unknown, hops: number, turn: RunTurn): boolean {
  let accepted = false
  for (const x of list(rawTell, 4)) {
    const other = all("project").find(o => o.id !== p.id && !o.archived && o.name.toLowerCase() === clean(x?.god, 100).toLowerCase())
    const text = clean(x?.text, 4_000)
    if (!other || !text || !mayTell(p, notePool, other)) continue
    if ((turn.done.tell ?? []).some(dt => dt.god.toLowerCase() === other.name.toLowerCase() && (dt.text === text || alike(dt.text, text)))) continue
    if (hops > HOPS) { tellChat(`hops-${first.id}-${other.id}`, p.id, `I did not send this to ${other.name} again, so that we do not talk in circles: ${text}`, { other: other.id }); continue }
    tellChat(`tell-${first.id}-${other.id}`, p.id, `To ${other.name}: ${text}`, { other: other.id })
    const tellNoteId = `tell-${Bun.hash(`${first.id}:${other.id}:${text}`).toString(16).padStart(16, "0")}`
    wish(other, { id: tellNoteId, text, by: p.id, hops })
    turn.done.tell = [...(turn.done.tell ?? []), { god: other.name, text }]
    accepted = true
  }
  return accepted
}

/** Does what the God answered, and gives back the notes that it left out. Its answer is untrusted text. */
export function apply(p: Project, notes: Note[], a: Answer, run: Run, now?: number): Note[] {
  return applyStep(p, notes, a, run, false, now).left
}

export function applyStep(
  p: Project,
  notes: Note[],
  a: Answer,
  run: Run,
  followCapable: boolean,
  now = todoClock.now(),
  visuals?: GodVisuals,
): { left: Note[]; turn: RunTurn; follow?: FollowUp; nextNotes: Note[]; newlySaved: boolean; missWhy?: string; unhandled?: boolean } {
  const turn = cloneTurn(run, notes)
  const original = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  const reject = () => {
    const left = original.filter(m => m.project === p.id && m.note === "open")
    return { left, turn, nextNotes: left, newlySaved: false, unhandled: true }
  }
  if (!original.length || !validTurn(p, turn) || original.some(m => !validSource(p, m))
    || notes.some(m => {
      const current = original.find(o => o.id === m.id)
      return m.project !== p.id || !current || current.retrySeq !== m.retrySeq || current.by !== m.by || current.text !== m.text
    })) return reject()
  if (original.some(isGodTidy)) {
    if (original.length !== 1 || notes.length !== 1) return reject()
    return applyGodTidy(p, original[0]!, a, turn, now)
  }
  if (notes.some(m => m.questChat !== undefined) || original.some(m => m.questChat !== undefined)) {
    return applyQuestChat(p, notes, a, run, turn, visuals)
  }
  // Legacy proposals without an inventory need the same live membership check.
  if (original.some(m => guest(m) && !project(p.id)?.members?.includes(m.by!))) return reject()
  if (a.coverage !== undefined && original.every(m => m.note === "done") && !run.turn) return reject()
  const recovering = original.some(m => m.coverage && ordinary(m))
  if (recovering) {
    // The retry is a continuation of an inventory, never fresh authority for
    // decisions, edits to other quests, schedules or other side effects.
    if (original.some(m => m.coverage && (m.coverage.started > run.started || m.state === "failed"))) return reject()
    a = {
      coverage: a.coverage,
      notes: list(a.notes, CLASSIFICATIONS + 1).filter(s => s?.became === "quest"),
      quests: Array.isArray(a.quests) ? a.quests.map(q => {
        if (!q || !Array.isArray(q.items) || !q.items.length) return {}
        const { first, priority, ...proposal } = q
        return proposal
      }) : [],
    }
  }
  const source = original[0]
  const prior = source && (source.todo || source.habit) ? get("message", noticeId(source.id)) : undefined
  const pickupWake = source?.todo?.why === "now" && get("todo", source.todo.id)?.pickup
  const notice = (prior || a.notice !== undefined) && !pickupWake
    ? automaticNotice(p, notes, turn, a, prior) : undefined
  if (notice) {
    // Treat the notice as the sole answer. A replay can only finish settlement.
    a = {
      notes: [{ id: source!.id, became: "answer" }],
      asks: notice.notice.kind === "request",
      answers: prior ? prior.answers : a.answers,
      ...(!prior && { read: a.read, save: a.save }),
    }
  } else if (prior || (a.notice !== undefined && !pickupWake)) {
    const left = notes.filter(m => get("message", m.id)?.note === "open")
    return { left, turn, nextNotes: left, newlySaved: false, unhandled: !!left.length }
  }
  notes = notes.map(m => original.find(o => o.id === m.id)!)
  const consumed = new Set<string>()
  // Match the whole reference. A foreign ID can end in a valid turn tag.
  // Only a unique tag printed beside a note can substitute for its full ID.
  const uniqueNote = (id: string, answer = false) => {
    if (get("message", id) && !turn.notes.includes(id)) return undefined
    const matches = original.filter(m => id === m.id || id === tag(m.id) || (answer && id === `[${tag(m.id)}]`))
    return matches.length === 1 && !consumed.has(matches[0]!.id) ? matches[0] : undefined
  }
  const noteOf = (raw: unknown) => {
    if (typeof raw !== "string") return undefined
    const id = raw.trim().replace(/^\[([^\[\]]+)\]$/, "$1")
    if (!id) return undefined
    return uniqueNote(id)
  }
  // Resolve tags against the complete turn before removing any source. A retry
  // must not turn an ambiguous tag into authority over a different message.
  const overflow = original.some(ordinary) ? actionOverflow(a) : []
  if (overflow.length && !a.coverage && !a.quests && !recovering) {
    tellChat(`overflow-${original[0]!.id}-${run.started}`, p.id,
      `${overflow.join(". ")}. No actions were applied. The request stays open for retry.`,
      privateTurn(original) ? { ownerOnly: true } : {})
    return reject()
  }
  if (overflow.length) a = { coverage: a.coverage, quests: a.quests,
    notes: list(a.notes, CLASSIFICATIONS + 1).filter(s => s?.became === "quest") }
  const steers = list(a.steer, 20)
  const deletes = steers.filter(s => s?.do === "delete").map(s => ({ note: noteOf(s.note), n: s.quest }))
  for (const m of original) {
    const proposed = deletes.filter(s => s.note?.id === m.id).map(s => s.n)
    if (deletes.some(s => !s.note) && (original.length === 1 || /\bdelete\b/i.test(m.text))) proposed.push(undefined)
    if (!recovering && !overflow.length && !notice && consumeDeletion(p, m, proposed)) consumed.add(m.id)
  }
  const notePool = original.filter(m => !consumed.has(m.id))
  if (consumed.size || deletes.length) {
    releaseWishes(p.id, consumed)
    notes = notes.filter(m => !consumed.has(m.id))
    if (!notePool.length) return { left: [], turn, nextNotes: [], newlySaved: false }
    // Do not let an unbound action fall back to the sole remaining note.
    a = { ...a, reply: undefined, asks: false,
      answer: parseAnswers(a.answer).filter(x => noteOf(x.note)),
      steer: steers.filter(s => s?.do !== "delete" && noteOf(s?.note)),
      quests: Array.isArray(a.quests) ? a.quests.map(q => list(q?.notes, 100).some(noteOf) ? q : {}) : [],
    }
  }
  // A wake has its own lane. Re-check ownership and the current occasion
  // before even parsing side effects from a delayed or replayed answer.
  const wake = notePool.find(m => m.todo?.why === "now")
  let previousQuestion: Message | undefined
  const item = wake?.todo && get("todo", wake.todo.id)
  const pickup = item?.pickup === true
  if (wake && (pickup || !item || item.by === "you")) {
    const workspace = project(p.id)
    const stored = get("message", wake.id)
    if (!workspace || workspace.archived || !stored || stored.project !== p.id || !item || item.project !== p.id
      || item.state !== "open" || item.due?.note !== wake.id || item.due.why !== "now"
      || (item.touched ?? 0) > turn.started || notePool.length !== 1 || turn.notes.length !== 1
      || wake.from !== "you" || wake.by || wake.other || wake.habit || wake.back || wake.hops || wake.wake
      || (pickup && (item.by !== "you" || (item.when && !("now" in item.when))))) {
      const left = notes.filter(m => get("message", m.id)?.note === "open")
      return { left, turn, nextNotes: left, newlySaved: false }
    }
    if (pickup) {
      p = workspace
      notes = notePool
      if (stored.note !== "open" && stored.note !== "done") return { left: [], turn, nextNotes: [], newlySaved: false }
      // The private question may have reached storage just before close().
      previousQuestion = all("message").find(r => r.project === p.id && r.from === "god"
        && r.todoOnly && r.asks && r.id.startsWith(`reply-${wake.id}-`))
      a = pickupAnswer(p, wake, turn, a, noteOf, previousQuestion)
    }
  }
  // Before anything is saved: an idea or a question is talked about first. Told once, the word of the God counts,
  // except where the person said that no quest may be made.
  const soon = tooSoon(p, notes, a, noteOf)
  if (soon.ask.length && (soon.forbidden || (followCapable && !turn.talked))) {
    if (!followCapable || turn.talked) return { ...reject(), missWhy: "You asked for no quest yet, and I tried to make one" }
    turn.talked = true
    return { left: notes, turn, follow: { kind: "near", what: soon.ask }, nextNotes: notes, newlySaved: false }
  }
  const byNumber = (n: number) => localNumber(p.id, n)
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
  if (Array.isArray(a.notes) && a.notes.length > CLASSIFICATIONS) overflow.push("Too many classifications")
  if (a.quests !== undefined && !Array.isArray(a.quests)) overflow.push("Unreadable quest proposals")
  const batch = checkpoint(notePool, a, noteOf, run.started, overflow)
  const invalid = () => {
    if (batch.size) {
      const text = reconcile(p, batch, [], new Set(), "Invalid answer or target")
      replyParts(text).forEach((part, i) => tellChat(`coverage-${notePool[0]!.id}-${run.started}-${i}`, p.id, part,
        privateTurn(notePool) ? { ownerOnly: true } : {}))
    }
    return reject()
  }
  const classifications = list(a.notes, CLASSIFICATIONS).flatMap(x => {
    if (typeof x?.id !== "string") return []
    const kind = typeof x.became === "string" ? x.became.split(":")[0]!.trim()
      : !Object.hasOwn(x, "became") && x.as === "answer" ? "answer" : ""
    const m = kind === "answer" ? uniqueNote(x.id, true) : noteOf(x.id)
    if (!m) return []
    let qn = Number(x.quest)
    if (kind === "steer" && (x.quest === undefined || qn === 0)) {
      const typed = mentioned(m.text)
      const rq = reQuestOf(m) ?? citeQuestOf(m) ?? (typed.length === 1 ? byNumber(typed[0]!) : undefined)
      if (rq) { qn = rq.n; fallbackQuests.add(rq.n) }
    }
    return [{ m, kind, quest: qn, why: clean(x.why, 300) }]
  })
  // Zero is the historical "use my reply" marker. A supplied number or
  // source ID that fails lookup must never trigger an implicit add instead.
  const targetFits = (m: Note, n: number) => {
    const direct = reQuestOf(m)
    const cited = citeQuestOf(m)
    const numbers = m.todo || m.habit || otherGodNote(m) ? [] : mentioned(m.text)
    if (numbers.some(num => !byNumber(num))) return false
    if (numbers.length && !numbers.includes(n)) return false
    if (direct && direct.n !== n) return false
    if (m.note === "open" && m.quest && byNumber(n)?.id !== m.quest) return false
    if (cited && cited.n !== n) return false
    return true
  }
  // Discard a conflicting model add when the same note independently
  // proposes work and the owner's own words identify one local correction.
  const redundant = new Set<typeof classifications[number]>()
  const actions = list(a.steer, 20).filter(action => {
    if (action?.do !== "add") return true
    const m = noteOf(action.note), n = Number(action.quest)
    if (!m || !isOwnerNote(m) || !byNumber(n) || targetFits(m, n)
      || !classifications.some(s => s.m === m && s.kind === "quest")) return true
    const request = refinement(m.text, [])
    if (request.kind !== "target" || !byNumber(request.n) || !targetFits(m, request.n)) return true
    for (const s of classifications) if (s.m === m && s.kind === "steer" && s.quest === n) redundant.add(s)
    return false
  })
  const said = classifications.filter(s => !redundant.has(s))
  for (const s of said) {
    if (s.kind !== "steer" && s.kind !== "same" && s.kind !== "quest") continue
    const explicit = reQuestOf(s.m) || citeQuestOf(s.m) || (!s.m.todo && !s.m.habit && !otherGodNote(s.m) && mentioned(s.m.text).length)
    if (s.kind === "quest" && !(s.quest > 0)) continue
    // With no source target, an unmatched model suggestion is still an
    // ordinary wish. Duplicate local numbers are never a usable suggestion.
    if (s.kind !== "steer" && !explicit && !all("quest").some(q => q.project === p.id && q.n === s.quest)) continue
    if (!byNumber(s.quest) || !targetFits(s.m, s.quest)) return invalid()
    if (s.kind === "steer" && actions.length && !actions.some(x =>
      (x?.note === undefined || noteOf(x.note) === s.m) && (Number(x?.quest) === s.quest || !Number(x?.quest)))) return invalid()
  }
  for (const action of actions) {
    const source = action?.note === undefined ? undefined : noteOf(action.note)
    if (action?.note !== undefined && !source) return invalid()
    const n = Number(action?.quest)
    const bound = source ? [source] : notePool
    if (n > 0 && bound.length === 1 && !targetFits(bound[0]!, n)) return invalid()
    if (action?.quest !== undefined && n !== 0 && !byNumber(n) && said.some(s => s.kind === "steer" && bound.includes(s.m))) return invalid()
  }
  const wanted = list(a.quests, QUEST_BATCH).map(q => {
    if (!batch.size) return q
    if (!recovering && Array.isArray(q?.notes) && q.notes.length &&
      q.notes.every((id: unknown) => !batch.has(noteOf(id)?.id ?? ""))) return q
    if (!Array.isArray(q?.items) || !q.items.length || !Array.isArray(a.coverage?.items)) return {}
    // Preserve positions for dependencies. A saved prerequisite is resolved
    // by source identity in applyQuestsAndSteers, never by the new title.
    const matches = (key: unknown) => a.coverage?.items.some(x => {
      if (!x || x.key !== key) return false
      const m = noteOf(x.note)
      return m && batch.get(m.id)?.items.some(i => i.key === key && i.quote === x.quote)
    })
    return q.items.every(matches) ? q : {}
  })
  const answerEntries = parseAnswers(a.answer)
  const readTargets = parseReadTargets(a.read)
  const hasSave = hasSaveAttempt(a.save)
  const todoTurn = notePool.some(m => !!m.todo)
  const habitTurn = notePool.some(m => !!m.habit)
  const theirs = ofMembers(notePool)
  const trusted = !theirs
  const scope = todoScope(p, notePool)
  const canTodo = scope !== "none"
  const todoActions = canTodo ? list(a.todo, 25).filter(x => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return false
    const source = x.note === undefined && notePool.length === 1 ? notePool[0] : noteOf(x.note)
    if (!source || (source.note === "done" && !run.turn)) return false
    const action = typeof x.do === "string" ? x.do.trim().toLowerCase() : ""
    if (action && (typeof x.id !== "string" || !x.id.trim() || !["done", "drop", "keep", "top", "reopen"].includes(action))) return false
    if (action === "done" && (typeof x.why !== "string" || !x.why.trim() || looksSecret(x.why))) return false
    if (scope === "shared") {
      if (x.id || action) return false
      // An add can otherwise reschedule a private match through text deduplication.
      if (typeof x.text === "string" && all("todo").some(t =>
        t.project === p.id && t.state === "open" && !(pendingWish(t) && t.from === source.id) && sameTodo(t.text, x.text))) return false
    }
    return true
  }) : []
  const hasTodo = todoActions.length > 0
  const reply = hide(clean(a.reply, typeof a.reply === "string" ? a.reply.length : 0))
  const hasOpenNow = notes.some(m => (get("message", m.id) ?? m).note === "open")
  const namesNote = said.length > 0
    || wanted.some(q => list(q?.notes, 100).some(noteOf))
    || answerEntries.some(x => !!noteOf(x.note))
    || actions.some(s => !!noteOf(s?.note))
  // An answer with a save, read, or to-do (or a final reply for already-closed notes) is still applied.
  if (!batch.size && !pickup && !namesNote && !hasSave && !readTargets.length && !hasTodo && (hasOpenNow || !reply)) {
    return { left: notes.filter(m => (get("message", m.id) ?? m).note === "open"), turn, nextNotes: notes, newlySaved: false, unhandled: true }
  }

  const first = notePool[0] ?? notes[0]!
  const preClosed = new Map<string, Message["became"]>(
    notePool
      .map(m => get("message", m.id) ?? m)
      // pickupAnswer already reduced any recorded outcome to a single
      // validated link or a private question. Normalize it before settlement.
      .filter(m => !pickup && m.note === "done")
      .map(m => [m.id, m.became]),
  )
  const closed = new Set<string>(preClosed.keys())
  const doneNote = (m: Note, kind: NonNullable<Message["became"]>["kind"], q?: Quest, why?: string, linkQuest?: string) => {
    if (batch.has(m.id)) return
    if (pickup) {
      // Only a quest link is durable work. Reuse the quest settlement path
      // even when the God selected or improved an existing quest.
      if (kind === "dropped" || kind === "answer") return
      if (!q || q.project !== p.id || q.state === "stopped") return
      kind = "quest"
    }
    closed.add(m.id)
    const cur = get("message", m.id) as Note | undefined
    if (!pickup && cur?.note === "done") {
      // One message with several wishes: each one shows what became of it.
      const b = cur.became
      if (q && b && b.quest !== q.id && !b.also?.some(a => a.quest === q.id)) save("message", { ...cur, became: b.quest ? { ...b, also: [...(b.also ?? []), { kind, quest: q.id }] } : { ...b, kind, quest: q.id }, quest: cur.quest ?? q.id })
      return
    }
    close(m, kind, q, why, linkQuest)
  }

  const qs = applyQuestsAndSteers({
    p, first, notes, notePool, run, turn, said, wanted,
    rawCoverage: (a as Answer & { coverage?: unknown }).coverage,
    rawAnswer: a.answer, rawSteer: actions, fallbackQuests, readTargets, hasSave,
    trusted, pickup, followCapable, preClosed, closed,
    noteOf, byNumber, reQuestOf, questWords, joinQuestWords, authorOf, doneNote,
  })
  const { newQuests, unstarted, decideNotices, decideRefused, firstResults, ask, held, instead } = qs
  let otherAccepted = qs.otherAccepted

  // 3b. Apply God's own to-dos after quests and steers (never for members or other Gods).
  const stepTodoLines: TodoLine[] = []
  const explicitTodoIds = new Set<string>()
  let todoApplied = 0
  if (hasTodo || (scope === "private" && !habitTurn && !todoTurn)) {
    const wakeTodoId = notePool.find(m => m.todo)?.todo?.id
    const res = applyGodTodos(p, todoActions, {
      notes: notePool,
      firstNote: first,
      turnStarted: turn.started,
      inWakeTurn: todoTurn || habitTurn,
      asks: a.asks === true,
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
  const startReply = batch.size ? "" : instead ?? reply
  const savedRes = applyFolderSaves({
    p, first, turn, rawSave: a.save, hasSave, folderReady, forbiddenWhy,
    replyText: !batch.size && unstarted.size ? `Not started: ${[...unstarted].join(", ")}` : startReply,
  })
  const { replyText, newlySaved, newlyRefused, savedTexts } = savedRes

  // 5. Apply remember at once (deduplicated via alike()).
  if (trusted && applyRemember(p, a.remember, savedTexts, turn)) otherAccepted = true

  // 6. Apply routines at once (only for the owner, never from a routine or to-do wake, deduplicated).
  const maySchedule = canTodo && !habitTurn && !todoTurn && canChangeSchedules(notePool)
  if (maySchedule && list(a.routines, 5).length) {
    if (routineRequested(notePool)) {
      if (applyRoutines(p, first, notePool, a.routines, turn)) otherAccepted = true
    } else tellChat(`unrequested-routine-${first.id}`, p.id, "No routine was added. Open Schedules to create one.")
  }
  const scheduleActivity = maySchedule && applySchedules(p, first, notePool, a.schedule, turn)

  // 7. Apply tell to other Gods at once (deduplicated across steps).
  const hops = 1 + Math.max(0, ...notePool.map(m => m.hops ?? 0))
  if (trusted && applyTell(p, first, notePool, a.tell, hops, turn)) otherAccepted = true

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

  const receipt = reconcile(p, batch, qs.coverage ?? [], closed,
    readFailedWhy ?? (follow ? "Waiting for follow-up" : undefined))
  if (follow) {
    const priv = privateTurn(notePool)
    if (receipt) replyParts(receipt).forEach((text, i) => tellChat(`coverage-${first.id}-${run.started}-${i}`, p.id, text, priv ? { ownerOnly: true } : {}))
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
  if (!receipt && !pickup && followCapable && (afterRead || afterRefusal) && !reply && !notice && !readFailedWhy) {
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
  // Decision notices can also close notes as answers. Only collect the notes answered by this reply.
  const answered: Note[] = []
  const answerNote = (m: Note) => {
    doneNote(m, "answer", undefined, undefined, reQuestOf(m)?.id ?? citeQuestOf(m)?.id)
    if (m.from === "you" && !m.wake && !m.todo && !m.habit && !otherGodNote(m)) answered.push(m)
  }
  if (!saveStrippedReply && !notice) {
    for (const s of said) {
      if (closed.has(s.m.id)) continue
      if (s.kind === "answer" && (reply || (turn.done.saved?.length ?? 0) > 0 || todoApplied > 0 || (turn.done.todos?.length ?? 0) > 0 || turn.refused.length > 0 || !!readFailedWhy || decideNotices.length > 0 || scheduleActivity || firstResults.length > 0)) {
        answerNote(s.m)
      }
    }
    // A supplied note with a bad or missing id never authorizes answering the whole turn.
    if (notes.length === 1 && todoApplied > 0 && (a.notes === undefined || (Array.isArray(a.notes) && !a.notes.length))) {
      for (const m of notes) {
        if (!closed.has(m.id)) answerNote(m)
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
  const unresolved = pickup && !closed.has(first.id)
  const question = unresolved && a.asks === true && reply
    ? reply
    : `I couldn't start “${item?.text}”. Reply here with the quest to use or clarify what to start.`
  const clarify = qs.clarify.length > 0
  const asks = clarify || unresolved || !receipt && fromPerson && !replacedByFirst && a.asks === true
  const withFirstReply = firstRefusal
    ? firstRefusal.text
    : firstOk
      ? (onlyFirstSteer || !replyText
          ? firstOk.text
          : replyText.includes(firstOk.text) ? replyText : `${replyText}\n${firstOk.text}`)
      : replyText

  // A reply must never claim a save that did not happen, nor stand as an in-between "opening file..." reply.
  const delivering = notice && !readFailedWhy && !newlyRefused.length ? notice : undefined
  const ordinaryReply = delivering ? delivering.text : clarify ? "Which quest should I update? Please give one quest number and the change." : unresolved ? question : readFailedWhy
    ? (allSaved.length ? `Saved in ${allSaved.map(s => s.path).join(", ")}.` : "")
    : decideStrippedReply || newlyRefused.length > 0
      ? (allSaved.length ? `Saved in ${allSaved.map(s => s.path).join(", ")}.` : "")
      : withFirstReply

  const finalReply = receipt ? [receipt, clarify ? ordinaryReply : firstRefusal?.text].filter(Boolean).join("\n") : ordinaryReply
  const withVisuals = visuals?.optionImages.size ? attachOptionImages(a, visuals.optionImages) : a
  const allowChoices = asks && !!finalReply && !readFailedWhy && !decideStrippedReply && !replacedByFirst
    && (!!delivering || (!clarify && !unresolved))
  const choices = allowChoices
    ? godChoices(finalReply, withVisuals, !delivering && !pickupWake && !clarify && a.asks === true) : {}
  const mediaIds = !decideStrippedReply && !readFailedWhy && !delivering && visuals?.mediaIds.length
    ? visuals.mediaIds : undefined

  const suggestion = asks && !decideStrippedReply && !clarify && !choices.answers && finalReply === reply
    ? writtenAsk(reply, a) : undefined

  // What is said to another God, or because of it, is not for members who do not belong to that one.
  // What answers a to-do wake is only for the owner, never for members of a shared God.
  const otherGod = notePool.find(m => m.other)?.other
  const isPrivate = privateTurn(notePool)
  const privOpt = (todoTurn || isPrivate) ? { ...(todoTurn && { todoOnly: true }), ...(isPrivate && { ownerOnly: true }) } : undefined
  const replyId = delivering?.id ?? previousQuestion?.id ?? `reply-${first.id}-${receipt ? run.started : turn.started}`
  const [head = "", ...continuation] = replyParts(allowChoices && !delivering ? withLostChoices(finalReply, a, choices.answers) : finalReply)
  if ((finalReply || savedWithState.length || mediaIds?.length) && !get("message", replyId)) {
    const savedReply = save("message", {
      id: replyId,
      ...(first.questChat && { questChat: first.questChat, ownerOnly: true }),
      project: p.id,
      from: "god",
      text: head,
      ...(mediaIds && { media: mediaIds }),
      turn: run.started,
      asks: decideStrippedReply ? false : asks,
      ...(!decideStrippedReply && asks && theirs && { to: first.by }),
      ...(otherGod && { other: otherGod }),
      ...(todoTurn && { todoOnly: true }),
      ...(delivering && { notice: delivering.notice }),
      ...((isPrivate || delivering) && { ownerOnly: true }),
      ...(!decideStrippedReply && choices),
      ...(suggestion && { suggestion }),
      ...(savedWithState.length && { saved: savedWithState }),
      at: Math.max(Date.now(), freshAt(p)),
    })
    // A replacement notice or a save receipt is not the answer to another note in this batch.
    if (reply && !instead && !replacedByFirst && !readFailedWhy && !decideStrippedReply && !newlyRefused.length) {
      for (const m of answered) {
        if (savedReply.to && savedReply.to !== m.by) continue
        const current = get("message", m.id)
        if (current?.became?.kind !== "answer" || current.became.replyId) continue
        save("message", { ...current, became: { ...current.became, replyId: savedReply.id } })
      }
    }
  }
  continuation.forEach((text, i) => {
    const id = `${replyId}-part-${String(i + 2).padStart(6, "0")}`
    if (!get("message", id)) save("message", {
      id, project: p.id, from: "god", text, turn: run.started, at: Math.max(Date.now(), freshAt(p)),
      ...privOpt, ...(otherGod && { other: otherGod }), ...(delivering && { ownerOnly: true }),
      ...(!decideStrippedReply && asks && theirs && { to: first.by }),
    })
  })
  if (delivering && !closed.has(first.id)) doneNote(first, "answer")
  if (!asks && closed.size) releaseWishes(p.id, new Set([...closed].filter(id => !preClosed.has(id))))
  for (const m of qs.clarify) doneNote(m, "answer", undefined, finalReply)
  // Scan recovery must see the private question before it sees a closed wake.
  if (unresolved) {
    close(first, "answer", undefined, question)
    closed.add(first.id)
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
  if (canTodo) {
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
    if (scope === "private" && hasOpenNow && notePool.every(m => closed.has(m.id)) && !saveStrippedReply && !readFailedWhy) {
      // Hearing about overflow is not recovery. Only retire commitments now present on the list.
      const recovered = run.heardMissed?.filter(text => all("todo").some(t =>
        t.project === p.id && t.state === "open" && sameTodo(t.text, text)))
      clearHeardTodoNews(p.id, run.heardNews, recovered)
    }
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
    ...(receipt && left.length && { missWhy: "Some requested outcomes remain unresolved" }),
    left,
    turn,
    nextNotes: left,
    newlySaved: newlySaved.length > 0,
    ...(readFailedWhy && { missWhy: noReadNow ? "I asked to read the folder when this turn may not read it" : "I asked to read too many times without dealing with it" }),
    ...(saveStrippedReply && !readFailedWhy && { missWhy: "I tried to save again after saves were stopped" }),
  }
}
