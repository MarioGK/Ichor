import { policyCandidate } from "./admin-policy-intent.ts"
import { applySettledCorrection, hideSecretReply, isOwnerNote } from "../decide.ts"
import { consumeDeletion } from "./delete-quest.ts"
import { recoverAddition } from "./coverage-recovery.ts"
import { validSource } from "./targets.ts"
import { reviewAddition } from "./pending-refinement.ts"
import { separateRequest } from "./refinement.ts"
import { routeReviewEvidence } from "./review-evidence.ts"
import { directStatus } from "../direct-status.ts"
import { chatQuest, requireChatQuest } from "./quest-chat.ts"
import { freshNote } from "../fresh-notes.ts"
import { releaseWishes, stageQuestWish } from "../todos.ts"
import { wakeEngine } from "../hear.ts"
import { ownerOnlyMessage } from "../member.ts"
import { bindOwnerNote } from "../owner-action.ts"
import { guardReply } from "../party-input.ts"
import { scrubEngineText } from "../owner-view.ts"
import { post, tellChat } from "../quests.ts"
import { joinCampaign, tryImprove, underReview } from "../same.ts"
import { hide } from "../secret.ts"
import { all, get, newId, save } from "../store.ts"
import { dropQuestCase, fallbackAsk, isWakeActive, matchesWake } from "../stuck.ts"
import * as t3 from "../t3.ts"
import type { Cite, Fresh, Message, Project, ReplyRef, Run, Went } from "../types.ts"
import {
  aboutQuestOf,
  aboutTiming,
  close,
  freshAt,
  freshTiming,
  guest,
  heldTranscript,
  missedId,
  missedLine,
  MISSES,
  openNotes,
  privateNote,
  project,
  replyOrigin,
  runKey,
  slimRun,
  unassignedItem,
  type Kept,
  type Note,
} from "./shared.ts"

export function saveNotesWent(p: Project, notes: readonly Note[], went: readonly Went[]) {
  if (!went.length) return
  for (const m of notes) {
    const cur = get("message", m.id) as Note | undefined
    if (!cur) continue
    const ids = new Set([...(cur.media ?? []), ...(cur.re ? replyOrigin(p, cur.re).mediaIds : [])])
    const mine = went.filter(w => ids.has(w.media))
    if (mine.length) save("message", { ...cur, went: mine, transcriptFailedAtRetry: undefined } as Note)
  }
}

export function markSoundFailed(notes: readonly Note[]) {
  for (const m of notes) {
    const cur = get("message", m.id) as Note | undefined
    if (cur && cur.note === "open" && !cur.soundFailed) save("message", { ...cur, soundFailed: true } as Note)
  }
}

const leavingBusy = new Set<string>()
const leavingRetry = new Map<string, number>()

export function addLeaving(projectId: string, run: Run) {
  const cur = project(projectId)
  if (!cur) return
  const key = runKey(run)
  if ((cur.leaving ?? []).some(r => runKey(r) === key)) return
  save("project", { ...cur, leaving: [...(cur.leaving ?? []), slimRun(run)] })
}

export function removeLeaving(projectId: string, run: Pick<Run, "server" | "thread">) {
  const cur = project(projectId)
  if (!cur?.leaving?.length) return
  const key = runKey(run)
  const next = cur.leaving.filter(r => runKey(r) !== key)
  if (next.length === cur.leaving.length) return
  save("project", { ...cur, leaving: next.length ? next : undefined })
}

export function drainLeaving(p: Kept) {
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

export function wish(p: Project, m: { id?: string; inferredSender?: boolean; projectAnswerTo?: string; conversationAnswer?: Message["conversationAnswer"]; text: string; by?: string; media?: string[]; re?: ReplyRef; cites?: Cite[]; questChat?: string; about?: string; hops?: number; back?: boolean; habit?: string; routineModel?: string; manualHabit?: true; todo?: Message["todo"]; at?: number }): Message {
  if (m.questChat !== undefined) {
    requireChatQuest(p.id, m.questChat, m.by)
    if (m.about || m.habit || m.todo || m.back || m.hops) throw new Error("Invalid quest chat message.")
    p = project(p.id)!
  }
  const old = m.id ? get("message", m.id) : undefined
  if (old && old.project !== p.id) throw new Error("That message is not here.")
  if (old) return old
  if (project(p.id)?.archived ?? p.archived) throw new Error("This workspace is archived. Bring it back first.")
  const hidden = hideSecretReply(p.id, m.text, m.re?.message)
    || m.cites?.some(c => c.message && hideSecretReply(p.id, m.text, c.message))
  const cites = m.cites?.map(c => c.note && hideSecretReply(p.id, c.note, c.message)
    ? { ...c, note: "(hidden)" } : c)
  const text = hidden
    ? "(hidden)"
    : hide(m.text).trim()
  if (text.length > 20_000) throw new Error("A wish can contain up to 20,000 characters. Send the full request as a file or split it into messages.")
  if (!hidden && !m.questChat && m.re?.message && m.media?.length && isOwnerNote({ ...m, from: "you" })) {
    guardReply(p.id, m.re.message, m.media)
  }
  const id = m.id ?? newId()
  const ownerAction = hidden ? undefined : bindOwnerNote(id, p.id, text, m.re?.message, m.re?.quest, m.about, m.questChat)
  const routine = m.habit && get("habit", m.habit)
  const restricted = routine && routine.project === p.id && routine.tidyOnly
  // Owner-authored tidy routines stay private so todoScope returns "private" on shared workspaces.
  const ownerTidy = restricted && !!m.by && m.by === routine.by && !m.back && !(m.hops !== undefined && m.hops > 0) && isOwnerNote({ from: "you", by: m.by })
  const note = { id, ...(m.inferredSender && { inferredSender: true }), ...(restricted && { tidyOnly: true, ...(ownerTidy && { ownerOnly: true }) }), ...(m.projectAnswerTo && { projectAnswerTo: m.projectAnswerTo }), ...(m.questChat && { questChat: m.questChat, ownerOnly: true }), from: "you", text, by: m.by, media: m.media?.length ? m.media : undefined, ...(m.re && { re: m.re }), ...(m.about && { about: m.about }), hops: m.hops, back: m.back, habit: m.habit, ...(m.habit && m.routineModel !== undefined && { routineModel: m.routineModel }), ...(m.manualHabit && { manualHabit: true }), ...(m.by && m.by !== p.id && project(m.by) && { other: m.by }), note: "open", project: p.id, ...(cites?.length && { cites }), ...(m.todo && { todo: m.todo }), ...(ownerAction && { ownerAction }), at: Math.max(m.at ?? Date.now(), freshAt(p)), missed: 0 } as Note
  // Classify before the first store broadcast, including for future members.
  if (ownerAction && policyCandidate(text) && get("user", m.by ?? "")?.role === "owner") note.ownerOnly = true
  if (m.conversationAnswer && !hidden) note.conversationAnswer = m.conversationAnswer
  const saved = (!note.questChat ? directStatus(p, note) : undefined) ?? save("message", note)
  const evidence = !hidden && routeReviewEvidence(p, saved)
  if (evidence) return evidence
  if (clarifyLostReply(p, saved)) return get("message", saved.id) ?? saved
  if (!saved.questChat && saved.note === "open" && saved.re?.message?.startsWith("settled-") && validSource(p, saved)) {
    applySettledCorrection(p, [saved], close)
    return get("message", saved.id) ?? saved
  }
  if (saved.note === "open") {
    if (!hidden && !saved.about && !saved.questChat) stageQuestWish(p, saved)
    wakeEngine()
  }
  return saved
}

// An owner can recover a lost quest reply without sending its contents to
// the model or allowing any command against the other workspace.
function clarifyLostReply(p: Project, m: Note) {
  if (m.project !== p.id || m.note !== "open" || m.questChat !== undefined || !isOwnerNote(m)
    || !m.re?.quest || m.re.message || get("quest", m.re.quest)?.project === p.id) return false
  const id = `reply-${m.id}-${m.at}`
  const text = "Which quest should I update? Please give one quest number and the change."
  if (!get("message", id)) save("message", { id, project: p.id, from: "god", ownerOnly: true, asks: true, text, at: Date.now() })
  close(m, "answer", undefined, text)
  return true
}

// A crash can leave several campaign parts saved before the note closes.
function closeLinked(m: Note) {
  if (m.coverage) {
    if (!recoverAddition(m)) return false
    releaseWishes(m.project, new Set([m.id]))
    return true
  }
  const [first, ...rest] = all("quest").filter(q => q.project === m.project && q.notes?.includes(m.id))
  // A saved item proves only its own write. A retry still has to reconcile
  // the rest of this open request before either closing it or falling back.
  if (first && [first, ...rest].some(q => q.sourceItems?.some(s => s.note === m.id))) return true
  const revised = m.about && get("quest", m.about)
  if (revised && revised.project === m.project && !rest.length && (!first || first.id === revised.id)
    && revised.better?.some(b => b.notes?.includes(m.id))) {
    close(m, "steer", revised)
    return true
  }
  if (!first) return false
  close(m, "quest", first, undefined, undefined, rest)
  return true
}

/** Fallback for an addition note (`Message.about`) when the God gave up or 10 minutes passed: put words into the quest via add() and close as steer, once. */
export function fallbackAbout(p: Project, m: Note): boolean {
  const cur = get("message", m.id) as Note | undefined
  if (!cur || cur.note !== "open" || !cur.about || cur.wake || cur.questChat !== undefined || cur.soundUnknown || cur.transcriptFailedAtRetry !== undefined) return false
  if (project(p.id)?.archived) return false
  if (!validSource(p, cur)) return false
  if (consumeDeletion(p, cur)) return true
  if (closeLinked(cur) || routeReviewEvidence(p, cur)) return true
  const q = aboutQuestOf(p, cur)
  if (!q) return false
  if (underReview(q)) {
    if (!isOwnerNote(cur) && !(guest(cur) && project(p.id)?.members?.includes(cur.by!))) return false
    if (separateRequest(cur.text)) {
      const target = post(p, { title: "Follow-up quest", goal: `Builds on quest ${q.n}.\n${cur.text}`,
        words: [cur.text], notes: [cur.id], media: cur.media, by: cur.by, campaign: joinCampaign(p, q) })
      close(cur, "quest", target)
      return true
    }
    if (!reviewAddition(cur.text, q.n)) return false
  }
  // Written when nothing was asked, so it is never the answer to a question that the God has asked the owner since.
  const privateSource = !cur.wake && ownerOnlyMessage(cur)
  const target = tryImprove(q, { text: cur.text, media: cur.media, by: cur.by, note: !guest(cur), notes: [cur.id], ...(privateSource && { privateSource: true }) })
  if (typeof target === "string") {
    tellChat(`reply-${cur.id}-${cur.at}`, p.id, target, { quest: q.id, ownerOnly: privateSource })
    close(cur, "answer", undefined, target, q.id)
    return true
  }
  close(cur, "steer", target)
  return true
}

/** A note that already made a quest or already travels with one is closed, also when a crash came in between. Timed-out or given-up addition notes fall back to add(). */
export function settleNotes(p: Project) {
  const now = Date.now()
  const currentOpen = openNotes(p)
  // Unrelated pending guest messages are not part of an authenticated correction.
  for (const m of currentOpen) if (m.questChat === undefined && m.re?.message?.startsWith("settled-") && validSource(p, m)) applySettledCorrection(p, [m], close)
  for (const m of openNotes(p)) {
    // Quest Chat must recover the private reply as well as any linked work.
    if (m.questChat !== undefined) {
      if (!chatQuest(p.id, m.questChat, m.by)) close(m, "dropped", undefined, "This quest chat is unavailable.")
      continue
    }
    if (m.wake) {
      if (!isWakeActive(m)) {
        const target = get("quest", m.wake.quest)
        const q = target?.project === p.id && matchesWake(m, target, m.wake.n) ? target : undefined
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
    if (clarifyLostReply(p, m) || !validSource(p, m)) continue
    if (closeLinked(m)) continue
    if (m.about && !heldTranscript(m) && ((m.missed ?? 0) >= MISSES || now - m.at >= aboutTiming.waitMs)) {
      fallbackAbout(p, m)
    }
  }
}

export function miss(p: Project, notes: Note[], why: string) {
  const cleanWhy = scrubEngineText(why)
  for (const m of notes) {
    const now = get("message", m.id) as Note | undefined
    if (now?.note !== "open" || now.project !== p.id || (now.wake && !isWakeActive(now))) continue
    const missed = (now.missed ?? 0) + 1
    if (!now.wake && missed >= MISSES && now.about && fallbackAbout(p, now)) continue
    const prior = unassignedItem(m), pending = unassignedItem(now)
    const repeated = missed >= 2 && !!prior && prior.key === pending?.key && prior.quote === pending.quote
      && why === "Some requested outcomes remain unresolved"
    save("message", { ...now, missed, state: repeated || missed >= MISSES ? "failed" : undefined })
    if (repeated) {
      console.info("God outcome pending", { project: p.id, note: now.id, retrySeq: now.retrySeq ?? 0, missed, reason: "no-proposal" })
      continue
    }
    if (now.wake) {
      if (missed >= MISSES) fallbackAsk(now.wake.quest, now.wake.n)
      continue
    }
    if (missed === MISSES) tellChat(missedId(now), p.id, missedLine(now, cleanWhy, MISSES), (now.todo || privateNote(now)) ? { ...(now.todo && { todoOnly: true }), ...(privateNote(now) && { ownerOnly: true }) } : undefined)
  }
}
