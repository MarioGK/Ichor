import { chatDecision } from "./decision.ts"
import { localNumber, localQuest } from "../conversation-target.ts"
import { explicitRefs, separateRequest } from "./refinement.ts"
import { putProjectFirst } from "../engine/project-first.ts"
import { projectFirstAuthor, mayPrioritize, readPriority, setPriority } from "./quest-priority.ts"
import { openQuestions } from "../ask.ts"
import { singleQuest } from "../campaign.ts"
import { overAt } from "../clock.ts"
import { applyAnswers, applyOwnerDecision, applySettledCorrection, isOwnerDecision, isOwnerNote, isOwnerTurn, OWNER_ONLY, parseAnswers, refusal } from "../decide.ts"
import { canMarkFirst, directDeps, isOpenDep } from "../first.ts"
import { alike } from "../leaders.ts"
import { deliveryLabel, deliveryOutcome } from "../live-proof.ts"
import { canCopyQuest, ownerOnlyMessage, publicQuest } from "../member.ts"
import { act, buildsOnNumbers, clean, list, post, tellChat } from "../quests.ts"
import { moves } from "../rights.ts"
import { alsoFor, joinCampaign, naming, pendingHeld, postNear, refinementStage, tryImprove, twin, underReview } from "../same.ts"
import { openWait, say } from "../status.ts"
import { all, get, newId } from "../store.ts"
import { handOffQuestWishes, stageQuestWish } from "../todos.ts"
import type { Held, Message, Project, Quest, Run, RunTurn } from "../types.ts"
import { applyRefinement, followsWork } from "./apply-refinement.ts"
import {
  aboutQuestOf,
  guest,
  noteMedia,
  ofMembers,
  otherGodNote,
  OWNER_ONLY_FIRST,
  type Answer,
  type Note,
} from "./shared.ts"
import { FINDINGS_MAX } from "../engine/kept.ts"
import { groupingProblem } from "./outcome-grouping.ts"
import { authorizedOutcomeSource, disposition, inventory, legacyExcerpt, linkAddition, overlaps, reserveAddition, type Evidence, type OutcomeResult } from "./outcome-coverage.ts"

export type SaidEntry = { m: Note; kind: string; quest: number; why: string }
export type FirstResult = { ok: boolean; text: string; quest?: number }

function cannotFirstReason(p: Project, q: Quest): string {
  if (q.state === "pushing" || q.state === "going") return `Quest ${q.n} cannot be put first because it is already going live.`
  if (q.state === "delivered") return `Quest ${q.n} cannot be put first because it is already ${deliveryLabel(q, p.live).toLowerCase()}.`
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
    live: p.live,
    archived: !!p.archived,
    title: n => byN.get(n),
  })
  return s.now
}

export type QuestsAndSteersResult = {
  coverage: OutcomeResult[]
  newQuests: Quest[]
  unstarted: Set<string>
  decideNotices: string[]
  decideRefused: boolean
  otherAccepted: boolean
  firstResults: FirstResult[]
  ask: string[]
  held: Held[]
  clarify: Note[]
  instead?: string
}

// A pickup owns one wake and can hand it to one quest. A saved quest or
// improvement can survive a crash before close() or the next turn checkpoint.
export function pickupAnswer(p: Project, m: Note, turn: RunTurn, a: Answer, noteOf: (id: unknown) => Note | undefined, asked?: Message): Answer {
  const targets = new Set<number>()
  for (const outcome of [m.became, ...(m.became?.also ?? [])]) {
    if (!outcome || outcome.kind === "answer" || outcome.kind === "dropped") continue
    const id = outcome.quest ?? m.quest
    const q = id && get("quest", id)
    if (!q || q.project !== p.id) return {}
    targets.add(q.n)
  }
  for (const q of all("quest")) {
    if (q.project === p.id && (q.notes?.includes(m.id) || q.better?.some(b => b.notes?.includes(m.id)))) targets.add(q.n)
  }
  for (const d of turn.done.quests ?? []) if (d.notes.includes(m.id)) targets.add(d.n)
  for (const d of turn.done.steers ?? []) if (d.notes.includes(m.id) && d.do === "add") targets.add(d.quest)
  if (targets.size) {
    const [quest] = targets
    const previous = localNumber(p.id, quest!)
    if (targets.size !== 1 || !previous || previous.state === "stopped") return {}
    return { notes: [{ id: m.id, became: "same", quest }] }
  }

  if (asked || m.note === "done" || m.became) return { asks: true, reply: asked?.text || m.became?.why }

  // A wake cannot grant permission, change priority, or mark its own work done.
  if (a.asks === true) return { asks: true, reply: a.reply, answers: a.answers }
  if (list(a.answer, 1).length) return { asks: true, reply: OWNER_ONLY + " Please answer in the Inbox." }
  const notes = list(a.notes, 2), quests = list(a.quests, 2), steer = list(a.steer, 2)
  if (notes.length > 1 || quests.length > 1 || steer.length > 1) return {}
  const note = notes[0]
  if (notes.length && noteOf(note?.id) !== m) return {}
  const kind = clean(note?.became, 40).split(":")[0]!.trim()
  if (quests.length) {
    if (steer.length || (note && kind !== "quest")) return {}
    const q = quests[0]
    if (!note && !list(q?.notes, 100).some(id => noteOf(id) === m)) return {}
    return { notes, quests: [{ ...q, first: false, priority: undefined, priorityReason: undefined }] }
  }
  if (kind === "same" && !steer.length) {
    const q = localNumber(p.id, Number(note.quest))
    if (!q || q.state === "stopped") return { asks: true, reply: "That quest is missing or stopped. Which open quest should I use?" }
    return { notes }
  }
  if (steer.some(s => isOwnerDecision(s?.do))) return { asks: true, reply: OWNER_ONLY + " Please decide on the quest." }
  if (kind === "steer") {
    const action = steer[0]
    if (steer.length && (action?.do !== "add" || Number(action.quest) !== Number(note.quest)
      || (action.note && noteOf(action.note) !== m))) return {}
    const target = localNumber(p.id, Number(note.quest))
    // add() can otherwise reopen a plan or answer a recovery question.
    if (target && ["posted", "planning", "working"].includes(target.state) && refinementStage(target) === "open"
      && target.help?.state !== "asked" && !openQuestions(p.id).some(x => x.quest.id === target.id)) return { notes, steer }
  }
  return { read: a.read }
}

export function applyQuestsAndSteers(x: {
  p: Project
  first: Note
  notes: Note[]
  notePool: Note[]
  run: Run
  turn: RunTurn
  said: SaidEntry[]
  wanted: Record<string, unknown>[]
  rawCoverage?: unknown
  rawAnswer: unknown
  rawSteer: unknown
  fallbackQuests: Set<number>
  readTargets: string[]
  hasSave: boolean
  trusted: boolean
  pickup: boolean
  followCapable: boolean
  preClosed: Map<string, Message["became"]>
  closed: Set<string>
  noteOf: (raw: unknown) => Note | undefined
  byNumber: (n: number) => Quest | undefined
  reQuestOf: (m: Note) => Quest | undefined
  questWords: (m: Note, maxTotal?: number) => string
  joinQuestWords: (notesList: Note[], maxTotal?: number) => string
  authorOf: (m: Note) => string | undefined
  doneNote: (m: Note, kind: NonNullable<Message["became"]>["kind"], q?: Quest, why?: string, linkQuest?: string) => void
}): QuestsAndSteersResult {
  const {
    p, first, notes, notePool, run, turn, said, wanted, rawAnswer, rawSteer,
    fallbackQuests, readTargets, hasSave, trusted, pickup, followCapable, preClosed, closed,
    noteOf, byNumber, reQuestOf, questWords, joinQuestWords, authorOf, doneNote,
  } = x

  const { rawCoverage } = x
  const { results: coverage, available } = inventory(p.id, notePool, noteOf, rawCoverage)
  const decideNotices: string[] = []
  const addDecideNotice = (line?: string) => { if (line && !decideNotices.includes(line)) decideNotices.push(line) }
  let decideRefused = false
  let otherAccepted = false
  const firstResults: FirstResult[] = []
  const ownerTurn = isOwnerTurn(notePool)
  const canPrioritize = !pickup && mayPrioritize(p.id, notePool)
  const openSources = new Set(notePool.filter(m => m.note === "open").map(m => m.id))
  const priorityTurn = wanted.some(x => x?.priority !== undefined) || list(rawSteer, 20).some(s => s?.do === "priority")
  const globalFirst = trusted && ownerTurn && notePool.every(m => m.project === p.id && !m.other)
    && (!priorityTurn || canPrioritize)

  const localAuthor = projectFirstAuthor(p.id, notePool)
  function putFirst(q: Quest, from: Note[], created?: Record<string, unknown>) {
    // The model can supply first:true for an ordinary wish. Creation still succeeds
    // without a queue change unless the request is grounded in the original note.
    const quote = typeof created?.firstRequest === "string" ? created.firstRequest.trim() : ""
    const local = localAuthor && from.length > 0 && from.every(m => openSources.has(m.id))
      && (!created || (quote.length > 0 && from.some(m => m.text.includes(quote))))
    const refused = created ? `Quest ${q.n} was created in the regular queue.` : OWNER_ONLY_FIRST
    const verified = created ? undefined : chatDecision(q, "first", from, turn.done, turn.notes)
    let result: FirstResult
    if (!globalFirst && !local) result = { ok: false, text: refused }
    else if (!canMarkFirst(q)) result = { ok: false, text: cannotFirstReason(p, q) }
    else if (globalFirst) {
      act(q, "first", "", verified?.by, verified?.decision)
      result = { ok: true, text: firstStatusSentence(p, q) }
    } else if (localAuthor && putProjectFirst(q, localAuthor, verified?.decision)) {
      result = { ok: true, text: `Quest ${q.n} is first in this workspace.` }
    } else result = { ok: false, text: refused }
    turn.done.steers = [...(turn.done.steers ?? []), { quest: q.n, questId: q.id, do: "first", notes: from.map(m => m.id) }]
    firstResults.push({ ...result, quest: q.n })
    return result.ok
  }

  // What the God is asked about once: a quest near to an open one, words for one that takes no more, and a promise that nobody keeps.
  const theirs = ofMembers(notePool)
  const ask: string[] = [], held: Held[] = []
  const askable = followCapable && !turn.asked && !readTargets.length && !hasSave
  const several = (m: Note) => new Set(said.filter(s => s.m === m && s.kind !== "dropped" && s.kind !== "answer").map(s => `${s.kind} ${s.quest}`)).size > 1 || wanted.filter(x => list(x?.notes, 100).some(id => noteOf(id) === m)).length + new Set(list(rawSteer, 20).map(x => Number(x?.quest))).size > 1
  // A continued read can finish a second explicit wish. Replayed answers from
  // other turns and already handled targets have no further authority.
  const continuing = (m: Note) => !!run.turn && (turn.reads > 0 || turn.asked || turn.saveRetries > 0)
    && (turn.done.quests?.some(d => d.notes.includes(m.id)) || turn.done.steers?.some(d => d.notes.includes(m.id)))
  // A retry may finish a separate request, but a word lifted from a handled request is not one.
  const anotherWish = (m: Note, title: string) => {
    if (!continuing(m) || m.todo || m.habit || otherGodNote(m) || title.length < 4) return false
    const name = title.toLowerCase()
    const requests = m.text.toLowerCase().split(/[.!?;\n]+|\s+(?:and|also|e|também)\s+/u).map(s => s.trim()).filter(Boolean)
    if (requests.length < 2 || !requests.includes(name)) return false
    return !turn.done.quests?.some(d => d.notes.includes(m.id) && d.title.toLowerCase().includes(name))
  }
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
  const answerNotes = new Set(parseAnswers(rawAnswer).flatMap(a => noteOf(a.note)?.id ?? []))
  const claimed = new Set(wanted.flatMap(x => list(x?.notes, 100).flatMap(id => noteOf(id)?.id ?? [])))
  const sources = (entry: Record<string, unknown> | undefined): Note[] => {
    const ids: unknown[] = Array.isArray(entry?.notes) ? entry.notes : []
    if (!ids.length && Array.isArray(entry?.items)) {
      return [...new Set(entry.items.flatMap((key: unknown) => typeof key === "string" ? available.get(key.trim())?.source ?? [] : []))]
    }
    if (ids.some(id => !noteOf(id))) return []
    if (ids.length) return [...new Set(ids.flatMap(id => noteOf(id) ?? []))]
    return notes.length === 1 ? notes : said.filter(s => s.kind === "quest" && !claimed.has(s.m.id)).map(s => s.m)
  }
  const proposals = new Set(wanted.filter(w => clean(w?.title, 120) && clean(w?.goal, 6_000)).flatMap(sources).map(m => m.id))
  const actions = list(rawSteer, 20)
  // A note may fall back to its reply target. An unmatched priority action must never imply an addition.
  const unmatchedPriority = actions.some(a => a?.do === "priority"
    && (!Number.isSafeInteger(a.quest) || !said.some(s => s.kind === "steer" && s.quest === a.quest)))
  const decisions = new Set<string>()
  const resolved = new Set<string>()
  const clarify: Note[] = []
  const outcomes: string[] = []
  for (const m of notePool) {
    if (pickup || resolved.has(m.id)) continue
    const entries = said.filter(s => s.m === m)
    const forNote = actions.filter(a => a?.note ? noteOf(a.note) === m : entries.some(s => s.kind === "steer" && s.quest === Number(a?.quest)))
    const canAdd = forNote.length ? forNote.some(a => a.do === "add") : !unmatchedPriority
    if (reserveAddition(m, turn.done, available, canAdd ? entries.filter(e => e.kind === "steer").map(e => e.quest) : [])) {
      resolved.add(m.id)
      continue
    }
    const proposed = proposals.has(m.id) && (!entries.length || entries.some(s => s.kind === "quest"))
      || entries.some(s => s.kind === "quest" && turn.held?.some(h => h.notes.includes(m.id)))
      || entries.some(s => s.kind === "same" || (s.kind === "steer" && canAdd))
    if (!proposed) continue
    if (forNote.some(a => isOwnerDecision(String(a.do)))) {
      decisions.add(m.id)
      continue
    }
    if (answerNotes.has(m.id) || entries.some(s => s.kind === "answer" || s.kind === "dropped")
      || /^(ask|settled)-/.test(m.re?.message ?? "")) {
      resolved.add(m.id)
      continue
    }
    const newQuestOnly = !!m.re?.message && notePool.length === 1 && !actions.length && wanted.length === 1 && proposals.has(m.id)
      && entries.every(s => s.kind === "quest" && !(s.quest > 0)) && wanted[0]?.first !== true && !priorityTurn
      && !explicitRefs(clean(wanted[0]?.title, 120) + " " + clean(wanted[0]?.goal, 6_000)).length
    const afterSibling = !actions.length && !priorityTurn && entries.every(s => s.kind === "quest" && !(s.quest > 0))
      && wanted.some(w => {
        // Only explicit source IDs can bind a short edit to another message. The fallback pool may contain unrelated wishes.
        if (w?.first === true || !(Array.isArray(w?.notes) && w.notes.length || Array.isArray(w?.items) && w.items.length)) return false
        const joined = sources(w)
        return followsWork(m, joined) && !explicitRefs(clean(w?.title, 120) + " " + clean(w?.goal, 6_000)).length
          && joined.every(o => !several(o) && !preClosed.has(o.id) && !said.some(s => s.m === o && (s.kind !== "quest" || s.quest > 0)))
      })
    const result = applyRefinement(p, m, turn, questWords, newQuestOnly, afterSibling)
    if (!result) continue
    resolved.add(m.id)
    if (result.kind === "skip") {
      if (!preClosed.has(m.id)) outcomes.push("I couldn’t apply that request.")
      continue
    }
    if (result.kind === "ask") {
      clarify.push(m)
      continue
    }
    if (result.kind === "refused") {
      decideRefused = true
      addDecideNotice(result.why)
      doneNote(m, "answer", undefined, result.why, result.q.id)
      continue
    }
    const { q, kind } = result
    const linked = [...available.values()].filter(e => e.source === m)
    if (linked.length === 1) disposition([linked[0]!.result], kind === "quest" ? "created" : "reused", undefined, q.id)
    if (kind === "quest") {
      newQuests.push(q)
      if (!turn.done.quests?.some(d => d.n === q.n)) {
        turn.done.quests = [...(turn.done.quests ?? []), { n: q.n, questId: q.id, title: q.title, notes: [m.id] }]
      }
    }
    if (kind === "same") alsoFor(q, m.by, m.id)
    doneNote(m, kind, q)
    otherAccepted = true
    outcomes.push(kind === "same" ? `Quest ${q.n} already covers this.` : kind === "quest" ? `The follow-up is quest ${q.n}.` : `Updated quest ${q.n}.`)
  }
  type ParsedQuestEntry = {
    place: number
    title: string
    goal: string
    from: Note[]
    noteKey: string
    campaignName: string
    afterPlaces: number[]
    leader?: string
    evidence: Evidence[]
    rows: OutcomeResult[]
    excerpts: string[]
  }
  const parsedQuests: ParsedQuestEntry[] = []
  const unstarted = new Set<string>()
  const reservations: Evidence[] = []
  for (let i = 0; i < wanted.length; i++) {
    const proposal = wanted[i]
    const place = i + 1
    const title = clean(proposal?.title, 120), goal = clean(proposal?.goal, 6_000)
    const from = sources(proposal)
    const structured = rawCoverage !== undefined || proposal?.items !== undefined
    const keys: unknown[] = Array.isArray(proposal?.items) ? proposal.items : []
    const evidence = keys.flatMap(k => typeof k === "string" ? available.get(k.trim()) ?? [] : [])
    const rows = evidence.map(e => e.result)
    const report = (reason: string, state: "pending" | "refused" = "refused") => {
      const remaining = rows.filter(row => row.state === "pending" && !reservations.some(e => e.result === row))
      if (remaining.length) disposition(remaining, state, reason)
      // Invalid inventory entries already have their own refusal. Only add a
      // proposal row for an unknown key, unkeyed work or a repeated assignment.
      if (!keys.length || keys.some(k => typeof k !== "string" || !coverage.some(r => r.key === k.trim()))
        || (!remaining.length && evidence.length)) {
        coverage.push({ key: `proposal-${place}`, note: from[0]?.id ?? "", label: title || `Quest proposal ${place}`, state, reason })
      }
      if (!structured && title && goal && from.some(m => !preClosed.has(m.id))) unstarted.add(title)
    }
    if (!title || !goal || !from.length || (proposal?.notes !== undefined && !Array.isArray(proposal.notes))) {
      report("Missing title, goal or source")
      continue
    }
    if (structured && (!keys.length || evidence.length !== keys.length || new Set(rows).size !== rows.length
      || evidence.some(e => !from.includes(e.source)) || from.some(m => !evidence.some(e => e.source === m)))) {
      report("Missing or mismatched source items")
      continue
    }
    if (from.some(m => {
      const dispositions = said.filter(s => s.m === m)
      return resolved.has(m.id) || decisions.has(m.id) || answerNotes.has(m.id)
        || (dispositions.length && !dispositions.some(s => s.kind === "quest"))
        || (!structured && preClosed.has(m.id) && !anotherWish(m, title))
    })) {
      report("This source cannot authorize a new quest")
      continue
    }
    if (evidence.some((e, j) => reservations.some(r => overlaps(e, r)) || evidence.slice(0, j).some(r => overlaps(e, r)))) {
      report("Duplicate or overlapping source evidence")
      continue
    }
    const groups = new Set(evidence.map(e => e.group).filter(Boolean))
    const single = from.some(m => singleQuest(m.text))
    // Reserve one numbered Angel wish for the goal and one for explicit whole-note context.
    if (evidence.length + 1 + Number(single) > FINDINGS_MAX) {
      report("Too many outcomes for one Angel review", "pending")
      continue
    }
    // A numbered omission or unavailable attachment may only be visible in
    // the checkpoint. Posting part of a single quest would strand the rest.
    if (single && structured && from.some(m => {
      const ledger = get("message", m.id)?.coverage
      return ledger && (ledger.remaining.length || ledger.items.some(i => !rows.some(r => r.note === m.id && r.key === i.key)))
    })) {
      report("Include every outcome in the requested single quest", "pending")
      continue
    }
    const problem = groupingProblem(evidence, available, coverage, single)
    if (problem) {
      report(problem, "pending")
      continue
    }
    const campaignName = single ? "" : clean([...groups][0] || proposal?.campaign, 80).replace(/\s+/g, " ").trim()
    if (single && from.some(m => parsedQuests.some(entry => entry.from.includes(m)))) {
      report("The request specifies one quest")
      continue
    }
    if (structured && !single && groups.size > 1) {
      report("Conflicting campaign groups", "pending")
      continue
    }
    const excerpts = from.map(m => !structured && !single && several(m) ? legacyExcerpt(m, title, goal) ?? "" : "")
    if (!structured && from.some((m, j) => {
      const previous = parsedQuests.filter(entry => entry.from.includes(m))
      if (!previous.length) return false
      return !excerpts[j] || previous.some(entry => entry.title.toLowerCase() === title.toLowerCase()
        || entry.goal === goal || entry.excerpts[entry.from.indexOf(m)] === excerpts[j])
    })) {
      report("No distinct source request")
      continue
    }
    if (structured && typeof proposal?.goal === "string" && proposal.goal.trim().length > 6_000) {
      report("Goal exceeds the supported length", "pending")
      continue
    }
    if (!structured) {
      const row: OutcomeResult = { key: `proposal-${place}`, note: from[0]!.id, label: title, state: "pending" }
      rows.push(row)
      coverage.push(row)
    }
    const after = proposal?.after
    const positions = Array.isArray(after) ? after.map((v: unknown) => typeof v === "number" ? v :
      typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN) : []
    if ((after !== undefined && !Array.isArray(after)) || positions.some(k => !Number.isSafeInteger(k) || k < 1 || k >= place)) {
      disposition(rows, "pending", "A prerequisite is not an earlier quest")
      continue
    }
    reservations.push(...evidence)
    disposition(rows, "pending", "Unresolved quest reference")
    const leader = clean(proposal?.leader, 60).replace(/\s*\(.*$/, "") || undefined
    parsedQuests.push({
      place, title, goal, from, evidence, rows, excerpts,
      noteKey: from.map(m => m.id).sort().join(","),
      campaignName, afterPlaces: [...new Set(positions)], leader,
    })
  }

  // Match against already-existing quests 1-to-1: exact title first, then alike, so similar titles in one answer stay distinct.
  const doneNotesById = new Map<string, string[]>()
  for (const dq of turn.done.quests ?? []) {
    const id = dq.questId ?? byNumber(dq.n)?.id
    if (!id) continue
    const prev = doneNotesById.get(id) ?? []
    doneNotesById.set(id, [...new Set([...prev, ...dq.notes])])
  }
  const existingPool = all("quest")
    .filter(q => q.project === p.id)
    .map(q => ({
      quest: q,
      notes: new Set<string>([...(q.notes ?? []), ...(doneNotesById.get(q.id) ?? [])]),
    }))
  const matchedExisting: (Quest | undefined)[] = new Array(parsedQuests.length)
  const usedExisting = new Set<string>()
  const sharesNote = (poolNotes: Set<string>, from: Note[]) => from.some(m => poolNotes.has(m.id))

  // Resolve durable identities first. Never let an alike title consume a keyed sibling.
  const blocked = new Set<number>()
  for (const [i, entry] of parsedQuests.entries()) {
    if (!entry.evidence.length) continue
    const matches = entry.evidence.map(e => existingPool.filter(({ quest, notes }) => notes.has(e.source.id)
      && (quest.sourceItems?.some(s => s.note === e.source.id && s.key === e.result.key)
        || quest.words?.includes(e.quote))))
    if (!matches.some(hits => hits.length)) continue
    const prior = matches[0]?.[0]?.quest
    if (!prior || matches.some(hits => hits.length !== 1 || hits[0]!.quest.id !== prior.id)
      || usedExisting.has(prior.id) || (prior.sourceItems?.length && entry.evidence.some(e => !prior.words?.includes(e.quote) && !singleQuest(e.source.text)))) {
      disposition(entry.rows, "pending", "Conflicting saved outcome identity")
      blocked.add(i)
      continue
    }
    matchedExisting[i] = prior
    usedExisting.add(prior.id)
  }
  for (let i = 0; i < parsedQuests.length; i++) {
    const entry = parsedQuests[i]!
    if (matchedExisting[i] || blocked.has(i)) continue
    const hit = existingPool.find(e =>
      !usedExisting.has(e.quest.id) && !e.quest.sourceItems?.length
      && sharesNote(e.notes, entry.from)
      && e.quest.title.toLowerCase() === entry.title.toLowerCase(),
    )
    if (hit) {
      matchedExisting[i] = hit.quest
      usedExisting.add(hit.quest.id)
    }
  }
  for (let i = 0; i < parsedQuests.length; i++) {
    const entry = parsedQuests[i]!
    if (matchedExisting[i] || blocked.has(i)) continue
    const hit = existingPool.find(e =>
      !usedExisting.has(e.quest.id) && !e.quest.sourceItems?.length
      && sharesNote(e.notes, entry.from)
      && !entry.evidence.length && alike(e.quest.title, entry.title),
    )
    if (hit) {
      matchedExisting[i] = hit.quest
      usedExisting.add(hit.quest.id)
    }
  }

  // A named inventory group may have only one member in this batch. Preserve its ID across batches.
  const campGroups = new Map<string, number[]>()
  for (let i = 0; i < parsedQuests.length; i++) {
    const entry = parsedQuests[i]!
    if (!entry.campaignName) continue
    const key = `${entry.campaignName.toLowerCase()}\0${entry.noteKey}`
    const arr = campGroups.get(key)
    if (arr) arr.push(i)
    else campGroups.set(key, [i])
  }
  const campaignForIdx = new Map<number, NonNullable<Quest["campaign"]>>()
  for (const idxs of campGroups.values()) {
    const first = parsedQuests[idxs[0]!]!
    const name = first.campaignName
    const prior = existingPool.filter(({ quest, notes }) => quest.campaign?.name.toLowerCase() === name.toLowerCase()
      && first.from.every(m => notes.has(m.id)))
    const ids = new Set([...idxs.map(i => matchedExisting[i]?.campaign?.id), ...prior.map(e => e.quest.campaign?.id)].filter(Boolean))
    if (ids.size > 1) {
      for (const i of idxs) {
        blocked.add(i)
        disposition(parsedQuests[i]!.rows, "pending", "Conflicting saved campaigns")
      }
      continue
    }
    if (!ids.size && idxs.length < 2 && !first.evidence.length) continue
    const id = [...ids][0] ?? newId()
    const orders = new Set(existingPool.flatMap(e => e.quest.campaign?.id === id ? [e.quest.campaign.order] : []))
    let next = 1
    for (const i of idxs) {
      const saved = matchedExisting[i]?.campaign
      if (saved) {
        campaignForIdx.set(i, saved)
        continue
      }
      while (orders.has(next)) next++
      campaignForIdx.set(i, { id, name, order: next++ })
    }
  }

  const settlements: { from: Note[]; q: Quest }[] = []
  // A continuation can list only the unfinished items. Restore the links and
  // dispositions of the earlier batch without counting those quests as new.
  if (rawCoverage !== undefined) for (const { quest } of existingPool) {
    for (const item of quest.sourceItems ?? []) {
      const source = notePool.find(m => m.id === item.note && m.note === "open" && quest.notes?.includes(m.id))
      if (!source || ![...available.values()].some(e => e.source === source)) continue
      const row = coverage.find(r => r.note === source.id && r.key === item.key)
      if (row && (reservations.some(e => e.result === row) || row.state !== "pending" || !quest.words?.includes(row.label))) continue
      const prior: OutcomeResult = row ?? { ...item, state: "pending", label: quest.title }
      if (!row) coverage.push(prior)
      if (quest.state === "stopped" || byNumber(quest.n)?.id !== quest.id) {
        disposition([prior], "pending", "Saved quest is stopped or ambiguous")
        continue
      }
      disposition([prior], "reused", undefined, quest.id)
      settlements.push({ from: [source], q: quest })
    }
  }
  const placeToQuestN = new Map<number, number>()
  for (let i = 0; i < parsedQuests.length; i++) {
    const entry = parsedQuests[i]!
    if (blocked.has(i)) continue
    let existing = matchedExisting[i]
    const { title, goal, from } = entry
    const x = wanted[entry.place - 1]
    if (!existing && !entry.evidence.length && existingPool.some(e => e.quest.sourceItems?.length && sharesNote(e.notes, from))) {
      disposition(entry.rows, "pending", "Missing item identity for a saved request")
      continue
    }
    if (!existing && !entry.evidence.length && wanted.length === 1 && !from.some(m => anotherWish(m, title))) {
      const prevQuestId = from.map(m => preClosed.get(m.id)).find(b => b?.kind === "quest" && b.quest)?.quest
      if (prevQuestId) existing = localQuest(p.id, prevQuestId)
      const recorded = existingPool.filter(e => from.every(m => e.notes.has(m.id)))
      if (!existing && recorded.length > 1) continue
      existing ??= recorded[0]?.quest
    }
    const campaign = campaignForIdx.get(i)
    const after = [...new Set(
      entry.afterPlaces
        .map(k => placeToQuestN.get(k))
        .filter((n): n is number => n !== undefined && n !== existing?.n),
    )].sort((a, b) => a - b)
    if (existing?.state === "stopped" || (existing && byNumber(existing.n)?.id !== existing.id)) {
      disposition(entry.rows, "pending", "Saved quest is stopped or ambiguous")
      continue
    }
    if (!existing && from.some(m => singleQuest(m.text) && existingPool.some(e => e.notes.has(m.id)))) {
      disposition(entry.rows, "pending", "Single quest already saved")
      continue
    }
    if (!existing && entry.evidence.length && from.some(m => preClosed.has(m.id))) {
      disposition(entry.rows, "refused", "Source is already settled")
      continue
    }
    if (after.length !== entry.afterPlaces.length || (existing && after.some(n => !existing?.after?.includes(n)))) {
      disposition(entry.rows, "pending", "Unresolved prerequisite")
      continue
    }
    const aboutTarget = from.map(m => aboutQuestOf(p, m)).find((q): q is Quest => !!q)
    const replyTarget = from.map(m => replyQuestOf(m)).find((q): q is Quest => !!q)
    const saidQuestNum = said.find(s => s.kind === "quest" && from.includes(s.m) && s.quest > 0)?.quest
    const saidTarget = saidQuestNum ? byNumber(saidQuestNum) : undefined
    const builtNums = buildsOnNumbers({ n: Number.MAX_SAFE_INTEGER, title, goal })
    const builtTarget = builtNums.length === 1 ? byNumber(builtNums[0]!) : undefined
    const singleNote = from.length === 1 && !several(from[0]!) ? from[0]! : undefined
    const mentionedTarget = singleNote ? singleMentionedQuest(goal) : undefined
    const typed = singleNote && !singleNote.todo && !singleNote.habit && !otherGodNote(singleNote) ? [...new Set(explicitRefs(singleNote.text).flatMap(r => r.numbers))] : []
    if (typed.some(n => !byNumber(n)) || builtNums.some(n => !byNumber(n))) continue
    const typedTarget = typed.length === 1 ? byNumber(typed[0]!) : undefined
    const cited = new Set(singleNote?.cites?.flatMap(c => c.quest ? [c.quest] : []))
    const citeTarget = cited.size === 1 ? localQuest(p.id, [...cited][0]!) : undefined
    const targets = [aboutTarget, replyTarget, saidTarget, builtTarget, typedTarget, citeTarget].filter((q): q is Quest => !!q)
    if (singleNote && new Set(targets.map(q => q.id)).size > 1) continue
    if (targets.some(q => byNumber(q.n)?.id !== q.id)) continue
    const chainQuest = aboutTarget ?? replyTarget ?? saidTarget ?? builtTarget ?? typedTarget ?? citeTarget ?? mentionedTarget
    const by = [...from].sort((a, b) => a.at - b.at).map(authorOf).find(Boolean)
    const hero = entry.leader
    const small = x?.small === true && entry.evidence.length < 2 && !hero && !campaign && !after.length
    const wished = Math.min(...from.map(m => m.at))
    const priority = x && canPrioritize && from.every(m => openSources.has(m.id)) ? readPriority(x, true) : undefined
    const scoped = entry.evidence.length > 0
    const single = from.some(m => singleQuest(m.text))
    const made: Held = {
      ...priority,
      title, goal,
      ...(scoped && { sourceItems: entry.rows.map(({ note, key }) => ({ note, key })) }),
      // The first words correspond to the keys in order, so each gets a numbered
      // Angel wish. Retain the complete explicit one-quest instruction as well.
      words: [
        ...(scoped && (!single || entry.rows.length > 1) ? entry.evidence.map(e => e.quote) : []),
        ...(!scoped || single ? from.map((m, j) => entry.excerpts[j] || questWords(m)).filter(Boolean) : []),
      ],
      media: scoped && !single ? [...new Set(entry.evidence.flatMap(e => e.media))] : noteMedia(p, from), by,
      hero, ...(small && { small }), ...(Number.isFinite(wished) && { wished }),
      notes: from.map(m => m.id), near: 0,
      ...(chainQuest && { chain: chainQuest.id }),
    }
    if (!existing && !scoped && from[0] && isOwnerTurn(from)) stageQuestWish(p, from[0], title, turn.started)
    const near = existing || (!scoped && (campaign || after.length)) || turn.asked ? undefined : twin(p, made)
    if (near && scoped && !askable) {
      disposition(entry.rows, "pending", `Possible duplicate of quest ${near.n}`)
      continue
    }
    if (pickup && near && !askable) continue
    if (pickup && turn.asked) {
      const hold = turn.held?.find(h => h.notes.includes(first.id))
      if (!hold || !pendingHeld(p, turn, hold) || !said.some(s => s.kind === "quest" && s.why)) continue
      const prior = byNumber(hold.near)
      if (!prior || prior.state === "stopped") continue
      // An explanation alone cannot distinguish two identical requests.
      if (prior.title === title && prior.goal === goal) continue
    }
    if (near && askable) {
      disposition(entry.rows, "pending", `Possible duplicate of quest ${near.n}`)
      const visible = theirs ? publicQuest(near) : near
      held.push({ ...made, near: near.n, nearId: near.id })
      ask.push(`Your quest "${title}" looks the same as quest ${near.n} "${visible.title}" (${visible.goal.replace(/\s+/g, " ").slice(0, 300)}). ${refinementStage(near) === "late" ? `Quest ${near.n} is nearly live and takes no more: when it is about the same, send this quest again and say in its goal that it builds on quest ${near.n}.` : `When it is: "steer" quest ${near.n}, or "same" when it has all of it.`} When it is something else, send this quest again and say in "why" in one sentence what is different.`)
      continue
    }
    const before = turn.held?.find(h => h.sourceItems?.length
      ? h.sourceItems.every(a => made.sourceItems?.some(b => a.note === b.note && a.key === b.key))
      : h.notes.some(n => made.notes.includes(n)) && (wanted.length === 1 || alike(h.title, title)))
    if (before?.chain && made.chain && before.chain !== made.chain) continue
    // A previous sibling write can notify listeners and change access during this batch.
    if (!existing && from.some(m => (scoped || guest(m)) && !authorizedOutcomeSource(get("project", p.id), m))) {
      disposition(entry.rows, "refused", "Source no longer authorized")
      continue
    }
    if (before) turn.held = turn.held!.filter(h => h !== before)
    let q: Quest
    if (existing) {
      q = existing
    } else if (campaign || after.length) {
      q = post(p, { ...made, campaign, after, whole: campaign && !scoped ? made.words.length : undefined })
    } else if (before) {
      q = postNear(p, { ...made, near: before.near, chain: made.chain ?? before.chain }, said.find(s => made.notes.includes(s.m.id))?.why)
    } else {
      const campaign = chainQuest ? joinCampaign(p, chainQuest) : undefined
      q = post(p, { ...made, goal: naming(p, made, chainQuest?.n ?? saidQuestNum), ...(campaign && { campaign }) })
    }
    newQuests.push(q)
    disposition(entry.rows, existing ? "reused" : "created", undefined, q.id)
    placeToQuestN.set(entry.place, q.n)
    if (!(turn.done.quests ?? []).some(dq => dq.n === q.n)) {
      turn.done.quests = [...(turn.done.quests ?? []), { n: q.n, questId: q.id, title: q.title, notes: entry.from.map(m => m.id) }]
      otherAccepted = true
    }
    if (x?.first === true && !questFirstUsed) {
      questFirstUsed = true
      if (!existing) putFirst(q, from, x)
    }
    settlements.push({ from, q })
  }
  // Leave the source open until all sibling writes have succeeded. Recovery can
  // then reuse each saved identity even if the process died between two posts.
  for (const { from, q } of settlements) for (const m of from) {
    if (rawCoverage !== undefined && coverage.some(row => row.state === "pending" && (!row.note || row.note === m.id))) continue
    doneNote(m, "quest", q)
  }

  // 1.4. Deterministically apply authenticated owner replies to `settled-*` repeat messages before model redirection.
  const corrRes = applySettledCorrection(p, notePool, doneNote)
  for (const line of corrRes.notices) addDecideNotice(line)

  // 1.5. Apply answers to open agent questions (owner-only, exact words, secret/unread guards, TurnDone dedup).
  const ansRes = applyAnswers({ p, notePool, noteOf, raw: rawAnswer, turnDone: turn.done, doneNote })
  for (const id of corrRes.handled) ansRes.touchedNotes.add(id)
  if (ansRes.accepted > 0) otherAccepted = true
  if (ansRes.refused) decideRefused = true
  for (const line of ansRes.notices) addDecideNotice(line)

  // 2. Apply steers at once and guard against duplicates across steps.
  const replyQuests = new Set(notePool.flatMap(m => { const rq = reQuestOf(m); return rq ? [rq.n] : [] }))
  const singleFallback = fallbackQuests.size === 1
    ? [...fallbackQuests][0]
    : replyQuests.size === 1 ? [...replyQuests][0] : undefined
  const steers = actions.map(x => {
    const priority = x?.do === "priority"
    let n = priority && !Number.isSafeInteger(x.quest) ? NaN : Number(x?.quest)
    if (!priority && (x?.quest === undefined || n === 0) && singleFallback !== undefined) n = singleFallback
    const hasNote = typeof x?.note === "string" && x.note.trim().length > 0
    return { n, raw: x, do: typeof x?.do === "string" ? x.do : "", text: clean(x?.text, 4_000), hasNote, note: hasNote ? String(x.note) : undefined }
  })
  for (const n of new Set([...steers.map(s => s.n), ...said.filter(s => s.kind === "steer").map(s => s.quest)])) {
    const q = byNumber(n)
    const todo = steers.filter(s => Object.is(s.n, n))
    if (!q) {
      for (const s of todo) {
        if (s.do === "priority") {
          decideRefused = true
          addDecideNotice("Priority unchanged. Choose a quest in this workspace.")
          for (const entry of said) {
            if (entry.kind === "steer" && Object.is(entry.quest, n) && !closed.has(entry.m.id)) doneNote(entry.m, "answer")
          }
          continue
        }
        if (!isOwnerDecision(s.do)) continue
        decideRefused = true
        addDecideNotice(!ownerTurn ? refusal(p.id, notePool) : "There is no such quest.")
        const targetNotes = s.hasNote ? (noteOf(s.note) ? [noteOf(s.note)!] : []) : said.filter(x => x.kind === "steer" && x.quest === n).map(x => x.m)
        if (!ownerTurn) for (const m of targetNotes) doneNote(m, "answer")
      }
      continue
    }
    const saidForN = said.filter(s => s.kind === "steer" && s.quest === n && !ansRes.touchedNotes.has(s.m.id))
    const from = [...new Set(saidForN.filter(s => {
      if (resolved.has(s.m.id)) return false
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
      if (unmatchedPriority) {
        for (const m of from) doneNote(m, "answer")
        continue
      }
      todo.push({ n, raw: undefined, do: "add", text: "", hasNote: false, note: undefined })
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
          turnIds: turn.notes,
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
      // A model action alone cannot turn an answer into a quest change.
      // An explicit source must itself be a steer for this quest.
      if ((s.do === "add" || s.do === "pause" || s.do === "resume" || s.do === "first")
        && (!from.length || (s.hasNote && !from.some(m => noteOf(s.note) === m)))) continue
      if (s.do === "add" && from.some(m => decisions.has(m.id))) continue
      if (s.do === "add" && underReview(now)) {
        const members = get("project", p.id)?.members
        if (from.some(m => !isOwnerNote(m) && !(guest(m) && members?.includes(m.by!)))) continue
        if (from.some(m => separateRequest(m.text))) {
          if (askable) ask.push("The writer asked for separate work. Send it in quests[] and leave the original quest unchanged.")
          continue
        }
      }
      // Of a message with several wishes only the part that is meant goes in.
      const joined = joinQuestWords(from) || (from.some(m => m.media?.length) ? "See the attached files." : "")
      const steerText = s.do === "add" ? (from.length && !(s.text && from.some(several)) ? joined || s.text : s.text || joined) : undefined
      // A crash may leave the follow-up saved but its source still open.
      // Match only that source and never merge separate wishes from one note.
      if (s.do === "add" && from.length && from.every(m => !several(m) && m.note === "open")) {
        const prior = all("quest").filter(o => o.project === p.id && from.every(m =>
          o.notes?.includes(m.id) || o.better?.some(b => b.notes?.includes(m.id))))
        if (prior.length) {
          if (prior.length === 1) {
            now = prior[0]!
            ranBasicSteer = true
          }
          continue
        }
      }
      if (s.do === "add" && steerText && askable && (over(q) || refinementStage(q) !== "open")) {
        ask.push(over(q) ? `Quest ${n} ${q.state === "delivered" ? deliveryOutcome(q, p.live) : "was stopped"}. Say so when it has this, else make a new quest that names quest ${n}.` : `Quest ${n} takes no more (${refinementStage(q) === "late" ? "nearly live" : q.state}): make a new quest that says it builds on quest ${n}, and tell why.`)
        from.length = 0
        continue
      }
      const already = (turn.done.steers ?? []).find(ds =>
        ds.quest === n && ds.do === s.do && (
          s.do !== "add"
          || ds.text === steerText
          || (!!ds.text && !!steerText && alike(ds.text, steerText))
          || (from.length === 0 && ds.notes.some(id => notePool.some(m => m.id === id)))
        )
      )
      if (already) {
        if (already.resultId) now = localQuest(p.id, already.resultId)!
        ranBasicSteer = true
        continue
      }
      if (s.do === "priority") {
        const source = s.hasNote ? noteOf(s.note) : undefined
        const validSource = from.length > 0 && from.every(m => openSources.has(m.id))
          && (s.raw?.note === undefined || (source && from.includes(source)))
        const decision = canPrioritize && validSource && readPriority(s.raw)
        const updated = decision && setPriority(now, decision,
          chatDecision(now, "priority", from, turn.done, turn.notes, decision.priority)?.decision)
        if (!updated) {
          decideRefused = true
          addDecideNotice(canPrioritize ? "Priority unchanged. Give a valid level and a short public reason." : "Only the global owner can change quest priority.")
          for (const m of from) doneNote(m, "answer")
          continue
        }
        now = updated
        turn.done.steers = [...(turn.done.steers ?? []), { quest: n, questId: q.id, do: s.do, notes: from.map(m => m.id) }]
        ranBasicSteer = true
        otherAccepted = true
      } else if (s.do === "pause" || s.do === "resume") {
        // Whoever may not do it with a button may not have the God do it either.
        const what = s.do
        if (from.some(m => guest(m) && !moves(now, m.by!).includes(what))) {
          tellChat(`may-not-${first.id}-${n}-${what}`, p.id, `Quest ${n} goes on: only the owner, or whoever wished for it, can ${what} it.`)
          continue
        }
        const verified = chatDecision(now, what, from, turn.done, turn.notes)
        if (!verified && from.some(m => m.ownerAction)) {
          decideRefused = true
          addDecideNotice(`I couldn't verify this decision. Please decide on quest ${n}.`)
          for (const m of from) doneNote(m, "answer")
          continue
        }
        act(now, what, "", verified?.by, verified?.decision)
        turn.done.steers = [...(turn.done.steers ?? []), { quest: n, questId: q.id, do: s.do, notes: from.map(m => m.id) }]
        ranBasicSteer = true
        otherAccepted = true
      } else if (s.do === "first") {
        if (putFirst(now, from)) {
          ranBasicSteer = true
          now = get("quest", now.id) ?? now
        }
      } else if (s.do === "add" && steerText) {
        // The person's exact words travel with the quest, and the God's only when there are none.
        const privateSource = (from.length ? from : notePool).some(m => !m.wake && ownerOnlyMessage(m))
        const verified = steerText === from[0]?.text ? chatDecision(now, "add", from, turn.done, turn.notes) : undefined
        const target = tryImprove(now, { text: steerText, change: verified ? undefined : s.text, decision: verified?.decision, media: noteMedia(p, from), by: from.find(m => m.by)?.by, note: from.length > 0 && from.every(m => m.about === q.id && !guest(m)), ...(from.length && { notes: from.map(m => m.id) }), ...(privateSource && { privateSource: true }) })
        if (typeof target === "string") {
          decideRefused = true
          addDecideNotice(target)
          for (const m of from) doneNote(m, "answer", undefined, target, q.id)
          continue
        }
        now = target
        turn.done.steers = [...(turn.done.steers ?? []), { quest: n, questId: q.id, resultId: now.id, do: "add", text: steerText, notes: from.map(m => m.id) }]
        ranBasicSteer = true
        otherAccepted = true
      }
    }
    if (ranBasicSteer) for (const m of from) {
      if (available.size) linkAddition(m, turn.done, available)
      doneNote(m, "steer", now)
    }
    else if (firstResults.some(r => !r.ok && r.quest === n)) for (const m of from) doneNote(m, "answer")
  }

  // The same as a quest that is there. A quest that nobody does is no answer: then it is asked once more, and after that made.
  // Its reply says that somebody does it, and that is untrue: then Ichor says what is.
  let instead: string | undefined = outcomes.join(" ") || undefined
  for (const s of said) if (s.kind === "same" && !resolved.has(s.m.id) && !decisions.has(s.m.id) && !answerNotes.has(s.m.id) && !ansRes.touchedNotes.has(s.m.id)) {
    if (preClosed.has(s.m.id)) continue
    const q = byNumber(s.quest)
    if (q && q.state !== "stopped" && !(over(q) && askable)) {
      const items = [...available.values()].filter(e => e.source === s.m && e.result.state === "pending")
      if (items.length === 1 && !wanted.length) disposition([items[0]!.result], "reused", undefined, q.id)
      doneNote(s.m, "same", q)
      alsoFor(q, s.m.by, s.m.id)
    } else if (askable) {
      ask.push(!q ? `There is no quest ${s.quest}. Say which one has it, or make a new quest.` : q.state === "stopped" ? `Quest ${q.n} was stopped, so nobody does it. Make a new quest that names quest ${q.n}.` : `Quest ${q.n} ${deliveryOutcome(q, p.live)}. Say so, or make a new quest when it lacks something.`)
    } else if (!closed.has(s.m.id)) {
      if (rawCoverage !== undefined) {
        disposition([...available.values()].filter(e => e.source === s.m && e.result.state === "pending").map(e => e.result),
          "pending", "The proposed existing quest is missing or stopped")
        continue
      }
      if (s.m.todo || s.m.habit || otherGodNote(s.m)) {
        const why = q
          ? `Quest ${q.n} was stopped, so no new quest was posted.`
          : Number.isInteger(s.quest) && s.quest > 0
            ? `There is no quest ${s.quest}, so no new quest was posted.`
            : "No open quest matched, so no new quest was posted."
        doneNote(s.m, "dropped", q, why)
        instead ??= why
        continue
      }
      const reference = q && (canCopyQuest(q) ? `Quest ${q.n} ("${q.title}")` : `Quest ${q.n}`)
      const title = s.m.text.replace(/\s+/g, " ").slice(0, 80)
      const goal = `${s.m.text}${reference ? `\n\n${reference} wanted this and was stopped.` : ""}`
      if (isOwnerTurn([s.m])) stageQuestWish(p, s.m, title, turn.started)
      const made = post(p, { title, goal, words: [questWords(s.m)], media: noteMedia(p, [s.m]), by: s.m.by, notes: [s.m.id] })
      handOffQuestWishes(p.id, [made])
      doneNote(s.m, "quest", made)
      instead = `Nobody was doing this yet, so it is quest ${made.n} now.`
    }
  }
  if (!pickup && turn.asked && turn.held?.length) {
    for (const h of turn.held) {
      if (h.sourceItems?.length || !pendingHeld(p, turn, h) || h.notes.some(id => resolved.has(id) || decisions.has(id) || closed.has(id) || ansRes.touchedNotes.has(id))) continue
      // A reply about a different note cannot confirm a possible duplicate.
      if (!h.notes.every(id => said.some(s => s.m.id === id && s.kind === "quest"))) continue
      if (said.some(s => h.notes.includes(s.m.id) && s.kind !== "quest") || steers.some(s => s.do === "add" && s.n === h.near)) continue
      const q = postNear(p, canPrioritize ? h : { ...h, priority: undefined, priorityReason: undefined })
      newQuests.push(q)
      turn.done.quests = [...(turn.done.quests ?? []), { n: q.n, questId: q.id, title: q.title, notes: h.notes }]
      for (const m of notePool) if (h.notes.includes(m.id)) doneNote(m, "quest", q)
    }
    turn.held = undefined
  }

  // 3. Apply dropped notes at once.
  for (const s of said) {
    if (closed.has(s.m.id)) continue
    if (s.kind === "dropped" && s.why) doneNote(s.m, "dropped", undefined, s.why)
  }

  if (newQuests.length) handOffQuestWishes(p.id, newQuests)
  return { coverage, newQuests, unstarted, decideNotices, decideRefused, otherAccepted, firstResults, ask, held, instead, clarify }
}
