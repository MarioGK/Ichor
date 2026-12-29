import { acceptAdminTurn } from "../admin/intake.ts"
import { arrived, receipt, uncertainTurns } from "../voice-receipt.ts"
import { firstMessage } from "../agent-search.ts"
import { tellShape } from "../shapes.ts"
import { validSource, validTurn } from "./targets.ts"
import { previousScope, todoScope } from "./todo-review.ts"
import { TranscriptUnavailable } from "../transcript-unavailable.ts"
import { MAX_FILES } from "../files.ts"
import { canRun } from "../catalog.ts"
import { clearGodWait, recordGodWait } from "../god-waits.ts"
import { placeGod, staysAt } from "../gods-home.ts"
import * as home from "../home.ts"
import { localInstructions } from "../home/local.ts"
import { FLASH_ANGEL } from "../model-list.ts"
import { atCapacity } from "../model-capacity.ts"
import { allowedFor, godModelLine, LIMIT, limitUntil, recordModelError, type Wait } from "../models.ts"
import { adaptiveReason, adapts, pickAdaptive } from "../adaptive.ts"
import { scrubEngineText } from "../owner-view.ts"
import * as prompts from "../prompts.ts"
import { bringWithSound, tellChat, tellRun } from "../quests.ts"
import { pickScheduleModel, preferredRoutineFlash } from "../schedule-model.ts"
import { crowd, reserve, room } from "../servers.ts"
import { forGods, GOD_HOME } from "../server-role.ts"
import { all, confirmWrite, get, newId, remove, save } from "../store.ts"
import { writeWakeFiles } from "../stuck.ts"
import * as t3 from "../t3.ts"
import type { Project, Run, RunTold, RunTurn, TurnDone, Went } from "../types.ts"
import { blockWake, wakeReason, wakeStarted } from "../wake-block.ts"
import { failBackoffMs } from "../waits.ts"
import { addLeaving, miss, saveNotesWent, settleNotes } from "./notes.ts"
import { chatQuest } from "./quest-chat.ts"
import { buildTurn, formatNote } from "./prompt.ts"
import { formatTurnDone, mergeTurnDone, readHasCutSkill } from "./saves.ts"
import {
  affectedWaitNotes,
  folderOf,
  freshId,
  inOrder,
  MISSES,
  heldTranscript,
  nextFreshNote,
  missedId,
  privateNote,
  noteLane,
  noteMedia,
  NOTES_CHARS,
  ofMembers,
  otherGodNote,
  heldWake,
  openNotes,
  project,
  readForbiddenWhy,
  retryTiming,
  runOf,
  setTurn,
  type Kept,
  type Note,
  type TurnCarry,
} from "./shared.ts"

const godSendRetry = new Map<string, { first: number; tries: number; retryAt: number }>()
const godBackoffUntil = new Map<string, number>()
const sendRetryKey = (projectId: string, theirs: boolean, r: Pick<Run, "thread" | "started">) => `${projectId}:${theirs ? "m" : "o"}:${r.thread}:${r.started}`

/** Records a durable wait episode across all affected open notes. */
export function waits(p: Kept, notes: readonly Note[], key: string, why: string, owner = false) {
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

export function godFailed(p: Project, why: string, tries = 1) {
  const attempted = failedStarts.get(p)
  failedStarts.delete(p)
  const cur = project(p.id)
  if (!cur || cur.archived) return
  godBackoffUntil.set(p.id, Date.now() + failBackoffMs(tries))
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

/** Says once in the chat why Auto thinks with another model than the saved one. */
function godRouted(p: Project, before: string | undefined, model: string) {
  const saved = p.models.god
  if (!saved || model === before || model === saved || !adapts(p, "god") || limitUntil(saved, Date.now()) || atCapacity(saved)) return
  tellChat(`route-${p.id}-${newId().slice(-8)}`, p.id, adaptiveReason(p, "god", saved, model))
}

export class Archived extends Error {}
export class FreshChanged extends Error {}

const emptyFolder = (): home.FolderSnapshot => ({ on: false, skills: [] })
/** What the God has of its folder in front of it. With a member's words only what was written for this one God. */
async function folderFor(p: Project, theirs: boolean, wake: boolean): Promise<home.FolderSnapshot> {
  if (wake) return emptyFolder()
  const [shared, local] = await Promise.all([
    home.snapshotFor(p),
    theirs ? undefined : localInstructions(p).catch(() => undefined),
  ])
  if (!theirs) return { ...shared, local }
  const { on, folder, workspace, offline } = shared
  return { on, folder, workspace, offline, skills: [] }
}

function nextCarried(p: Kept): { lane: string; turn: RunTurn; notes: Note[]; allNotes: Note[]; allClosed: boolean } | undefined {
  const entries = Object.entries(p.turns ?? {}).sort((a, b) => a[1].started - b[1].started)
  for (const [lane, turn] of entries) {
    const allNotes = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
    if (!allNotes.length || !validTurn(p, turn) || allNotes.some(m => heldWake(m) || !validSource(p, m))) continue
    // Never replay a mixed carry with another occurrence's actions or audience.
    if (allNotes.length > 1 && allNotes.some(m => m.routineModel !== undefined || m.routineLaunch || m.routineRequestedModel)) continue
    if (allNotes.some(m => m.questChat && (allNotes.length !== 1 || !chatQuest(p.id, m.questChat, m.by)))) continue
    const open = allNotes.filter(m => m.note === "open")
    if ((turn.missed ?? 0) >= MISSES && !open.some(m => m.retrySeq && !m.state && !m.missed)) continue
    if (open.length > 0 && !open.some(m => (m.missed ?? 0) < MISSES && !(m.state === "failed" && m.coverage))) continue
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
  const recovery = allNotes.flatMap(m => {
    if (!m.coverage || m.note !== "open") return []
    const items = m.coverage.items.map(i => [i.key, i.state, i.quote, i.reason])
    return [`Resume only unresolved outcomes for ${m.id}. Preserve keys and quotes, skip created/reused items, check omitted source material. Include the matching items in quests[] for genuinely new work. For an existing change keep the original item in coverage. Never duplicate the work, repeat an edit, ask the user to retry or claim success from similar wording. No other actions. Data: ${JSON.stringify({ items, remaining: m.coverage.remaining })}`]
  })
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
      near: [...recovery, ...(carriedTurn.follow?.kind === "near" ? carriedTurn.follow.what : [])],
    }
  }
  const done = noteGuard && formatTurnDone(noteGuard)
  if (done || recovery.length) return { done, near: recovery }
  return undefined
}

/** Whether any active workspace has an interactive God turn ready to launch on beta right now. */
export function godWaitingForBeta(): boolean {
  const now = Date.now()
  for (const p of all("project") as Kept[]) {
    if (p.archived || p.reading?.length || (godBackoffUntil.get(p.id) ?? 0) > now) continue
    const carried = nextCarried(p)
    let first: Note | undefined
    let allNotes: Note[]
    if (carried) {
      first = carried.notes[0]
      allNotes = carried.allNotes
    } else {
      const open = openNotes(p).filter(m => validSource(p, m))
      const waiting = p.godWait?.notes
      first = nextFreshNote(p, open.filter(m => (!m.habit && m.routineModel === undefined) || !waiting?.includes(m.id)))
        ?? nextFreshNote(p, open)
      allNotes = first ? [first] : []
    }
    if (!first || first.habit || first.routineModel !== undefined || first.soundUnknown) continue
    const chosen = pickAdaptive(p, "god", { eligible: model => canRun(GOD_HOME, model) })
    if ("wait" in chosen) continue
    const theirs = ofMembers(allNotes)
    const scope = first.questChat ? "none" : todoScope(p, allNotes)
    const old = runOf(p, theirs)
    const server = old && get("server", old.server)
    const can = (sv: { id: string }) => canRun(sv, chosen.model)
    const canStay = !!old && !!server && staysAt(p, server, can)
    const sameAudience = old?.told?.questChat === first.questChat
      && (theirs || (old?.told ? previousScope(old.told) === scope : scope === "private"))
    if (canStay && !old.branch?.startsWith("ichor/god-routine-") && sameAudience && old.model === chosen.model) {
      const priorRetry = godSendRetry.get(sendRetryKey(p.id, theirs, old))
      if (priorRetry && now < priorRetry.retryAt && now - priorRetry.first <= retryTiming.timeoutMs) continue
      return true
    }
    if (!("full" in placeGod(p, chosen.model, can))) return true
  }
  return false
}

/** Work other than these notes that could start now, so that a lost routine may give its place away. */
export function otherWork(p: Kept, ids: readonly string[]): boolean {
  const waiting = p.godWait?.notes
  const next = nextCarried(p)?.notes[0] ?? nextFreshNote(p, openNotes(p).filter(m => validSource(p, m) && !ids.includes(m.id)
    && !((m.habit || m.routineModel !== undefined) && waiting?.includes(m.id))))
  if (!next || (godBackoffUntil.get(p.id) ?? 0) > Date.now()) return false
  const chosen = pickAdaptive(p, "god", { eligible: model => canRun(GOD_HOME, model) })
  return !("wait" in chosen) && !("full" in placeGod(p, chosen.model, s => canRun(s, chosen.model)))
}

export async function starting(p: Kept, snapshot: Project) {
  p = project(p.id) ?? p
  if (p.archived) return
  godBackoffUntil.delete(p.id)
  settleNotes(p)
  const carried = nextCarried(project(p.id) ?? p)
  const open = openNotes(p).filter(m => validSource(p, m))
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
    // A blocked routine must not prevent a new conversation from starting.
    const waiting = p.godWait?.notes
    const candidate = nextFreshNote(p, open.filter(m => (!m.habit && m.routineModel === undefined) || !waiting?.includes(m.id)))
      ?? nextFreshNote(p, open)
    if (!candidate) { clearGodWait(p.id); return }
    first = candidate
    lane = noteLane(first)
    // Failed notes normally travel with the next note. An uncertain dispatch
    // must wait for explicit retry, even after restart or another note.
    let size = 0
    if (first.soundUnknown) {
      notes = open.filter(m => m.soundUnknown === first.soundUnknown && noteLane(m) === lane)
    } else if (first.wake || first.todo || first.coverage) {
      notes = [first]
    } else {
      notes = []
      const selectedMedia = new Set<string>()
      for (const m of [first, ...open.filter(m => m !== first && noteLane(m) === lane && !heldTranscript(m) && !m.soundUnknown)]) {
        if (m.coverage) continue
        const len = formatNote(p, m).length + 1
        if (notes.length && size + len >= NOTES_CHARS) continue
        const added = noteMedia(p, [m]).filter(id => !selectedMedia.has(id))
        if (notes.length && selectedMedia.size + added.length > MAX_FILES) continue
        for (const id of added) selectedMedia.add(id)
        size += len
        notes.push(m)
      }
      notes.sort(inOrder)
    }
    allNotes = notes
    for (const m of notes) if (m.done) noteGuard = mergeTurnDone(noteGuard, m.done)
  }

  const theirs = ofMembers(allNotes)
  // The steps of one turn share a thread. Better numbers wait for the next turn.
  const keep = carriedTurn && runOf(p, theirs)?.model
  const ids = notes.map(m => m.id), media = noteMedia(p, notes)
  const noteText = notes.map(m => m.text).filter(Boolean).join("\n")
  const forceWords = notes.some(m => !!(get("message", m.id) as Note | undefined)?.soundFailed || !!m.soundFailed)
  const wakeNote = notes.length === 1 && notes[0]!.wake ? notes[0]! : undefined
  const lineAtStart = freshId(p)
  const changed = () => freshId(p) !== lineAtStart
  const dueAtStart = first.todo && get("todo", first.todo.id)
  // Preparation can yield to an owner edit, a new request or a quest claim.
  // Leave the next choice to the normal engine tick if this slot changed.
  function stillDue(cur: Project) {
    if (cur.archived || cur.reading?.length) return false
    if (media.length) {
      const selection = pickAdaptive(cur, "god", { eligible: model => canRun(GOD_HOME, model) }, keep)
      if ("wait" in selection || "wait" in chosen || selection.model !== chosen.model) return false
    }
    if (first.questChat && !chatQuest(cur.id, first.questChat, first.by)) return false
    if (carriedTurn || !first.todo) return true
    if (cur.models.god !== p.models.god || get("todo", first.todo.id)?.pickup !== dueAtStart?.pickup) return false
    settleNotes(cur)
    const next = nextFreshNote(cur, openNotes(cur).filter(m => validSource(cur, m)))
    return !nextCarried(cur) && next?.id === first.id && next.todo?.id === first.todo.id
      && next.todo.why === first.todo.why && next.text === first.text
  }
  function holdDelivery(error: t3.SoundDeliveryUnknown | TranscriptUnavailable) {
    for (const note of notes) {
      const cur = get("message", note.id) as Note | undefined
      if (cur?.note !== "open") continue
      const failure = error instanceof TranscriptUnavailable
        ? { transcriptFailedAtRetry: cur.retrySeq ?? 0 }
        : { soundUnknown: error.clientRequestId, soundCheck: uncertainTurns.get(error) ?? cur.soundCheck }
      save("message", { ...cur, missed: MISSES, state: "failed", ...failure } as Note)
      tellChat(missedId(cur), p.id, error.message, { ...(cur.questChat && { questChat: cur.questChat }), ownerOnly: privateNote(cur), todoOnly: !!cur.todo })
    }
    if (carriedTurn) setTurn(p, theirs, undefined, undefined, { lane, turn: { ...carriedTurn, missed: MISSES } })
  }
  function acceptStart() {
    if (project(p.id)?.archived || (wakeNote && !wakeStarted(p.id, wakeNote))) return false
    // A successful turn in any lane ends the outage for wakes queued at its start.
    for (const m of open) if (m.wake && m.id !== wakeNote?.id) wakeStarted(p.id, m)
    clearGodWait(p.id)
    return true
  }
  // Retry of an ambiguous response checks the original destination, even after
  // a model change. A missing reply or an unrelated newer turn proves nothing.
  if (first.soundUnknown) {
    const run = first.soundCheck && await arrived(p, first.soundCheck).catch(() => undefined)
    const latest = project(p.id)
    if (!latest || latest.archived || latest.reading?.length || changed()) return
    if (first.questChat && !chatQuest(latest.id, first.questChat, first.by)) return
    if (!run) return holdDelivery(new t3.SoundDeliveryUnknown(first.soundUnknown))
    if (!acceptStart()) return
    for (const note of notes) {
      const cur = get("message", note.id) as Note | undefined
      if (cur?.soundUnknown === first.soundUnknown) save("message", { ...cur, state: undefined, missed: undefined, soundUnknown: undefined, soundCheck: undefined } as Note)
    }
    // Receipts omit prompt history. Keep the private audience when reading the recovered reply.
    if (first.questChat) run.told = {
      questChat: first.questChat, recoveryOnly: true, abilities: [], quests: {}, memory: {},
      routines: {}, leaders: {}, gods: {}, routing: "", folder: "",
    }
    saveNotesWent(latest, notes, run.went ?? [])
    setTurn(latest, theirs, { ...run, turn: carriedTurn }, ids, carriedTurn ? { lane, turn: carriedTurn } : undefined)
    return
  }
  function rememberRoutineModel(run: Run) {
    if (theirs) return
    for (const note of notes) {
      if (!note.habit || note.note !== "open") continue
      const cur = get("message", note.id)
      if (!cur || cur.project !== p.id || cur.habit !== note.habit || cur.note !== note.note
        || cur.by !== note.by || cur.text !== note.text || cur.retrySeq !== note.retrySeq
        || cur.missed !== note.missed || cur.routineModel !== note.routineModel
        || cur.routineUsedModel !== note.routineUsedModel || cur.routineUsedModel === run.model) continue
      save("message", { ...cur, routineUsedModel: run.model })
    }
  }
  const pin = first.routineModel
  const eligible = (model: string) => canRun(GOD_HOME, model)
  const habit = !!first.habit && !theirs && !otherGodNote(first) && !first.questChat && !first.todo && !first.wake
    && !media.length && allNotes.length === 1
  const tracked = pin !== undefined || habit
  const scope = first.questChat ? "none" : todoScope(p, allNotes)
  let requested = first.routineRequestedModel
  let launch = first.routineLaunch
  function ownsLaunch() {
    const cur = project(p.id), note = get("message", first.id)
    return !!cur && !changed() && stillDue(cur) && cur.turns?.[lane] === carried?.turn
      && note?.project === cur.id && note.note === first.note && note.retrySeq === first.retrySeq
      && note.by === first.by && note.text === first.text && note.missed === first.missed
      && note.habit === first.habit && note.routineRequestedModel === requested && note.routineModel === pin
      && note.routineUsedModel === first.routineUsedModel && note.routineLaunch === launch && ofMembers([note]) === theirs
      && todoScope(cur, [note]) === scope
  }
  function deliveryWait() {
    recordGodWait(p.id, notes, "routine:delivery", "Check the original routine thread on beta. I will wait until its delivery is known.", true)
  }
  // A submitted attempt belongs to its original thread, even if the model is
  // now limited or the workspace would send a new wish somewhere else.
  let recovered: Run | null | undefined
  const homeServer = get("server", GOD_HOME)
  if (launch) {
    if (!tracked || !ownsLaunch() || !homeServer?.on || !forGods(homeServer)
      || launch.server !== homeServer.id || (pin !== undefined && launch.model !== pin)
      || (launch.submitted !== false && requested !== undefined && launch.model !== requested)) return deliveryWait()
    recovered = await t3.findRoutineLaunch(homeServer, p, launch).catch(() => undefined)
    if (!ownsLaunch()) return
    if (recovered === undefined || (!recovered && launch.submitted !== false)) return deliveryWait()
    // Its time goes on from the first start, or a hung routine would hold the God again each time.
    if (recovered && launch.started) recovered = { ...recovered, started: launch.started }
  }
  const prior = first.routineRequestedModel ?? first.routineUsedModel
  const fresh = habit && !carriedTurn && !first.missed && !first.retrySeq && !first.done && !prior
  // Only ordinary retries depend on the current God choices. Check the routine route separately below.
  const routineRoute = (cur: Project, model: string) => model === FLASH_ANGEL || allowedFor(cur, "god").includes(model)
  const select = (cur: Project, occupancy?: Parameters<typeof room>[2]): { model: string; ordinary?: boolean } | Wait => {
    if (pin !== undefined) return pickScheduleModel(cur, "god", pin, eligible, get("server", GOD_HOME))
    const target = get("server", GOD_HOME)
    const preferred = fresh && target && preferredRoutineFlash(cur, "god", eligible, target)
    if (preferred && !("full" in placeGod(cur, preferred, s => canRun(s, preferred), occupancy))) return { model: preferred }
    const ordinary = pickAdaptive(cur, "god", { eligible }, keep)
    if (habit && prior && (!first.missed || first.routineUsedModel) && routineRoute(cur, prior)) {
      const retry = pickScheduleModel(cur, "god", prior, eligible, target)
      if ("model" in retry) return retry
    }
    return "wait" in ordinary ? ordinary : { ...ordinary, ordinary: true }
  }
  const chosen = recovered && launch ? { model: launch.model } : select(p)
  if ("wait" in chosen) {
    const owner = chosen.cause === "owner" && (!chosen.wants || chosen.wants.models.some(m => m.until === undefined))
    const key = chosen.wants ? (owner ? `model:choice:${chosen.wants.model}` : `model:limit:${chosen.wants.model}`) : owner ? "model:missing" : "model:limit"
    if (pin !== undefined) return recordGodWait(p.id, notes, key, chosen.wait, owner)
    return projectWait(p, first, owner && !chosen.wants ? wakeReason.missing : wakeReason.model, owner, key, chosen.wait)
  }

  const old = runOf(p, theirs)
  const server = old && get("server", old.server)
  const can = (sv: { id: string }) => canRun(sv, chosen.model)
  const canStay = !!old && !!server && staysAt(p, server, can)
  // It goes on in its old thread when that server still answers, else a new one gets the chat.
  // Omitting a section cannot remove private entries already in a model's history.
  // Quest chat turns have no to-do ability, even for the owner.
  const sameAudience = old?.told?.questChat === first.questChat
    && (theirs || (old?.told ? previousScope(old.told) === scope : scope === "private"))
  if (!tracked && canStay && !old.branch?.startsWith("ichor/god-routine-") && sameAudience && old.model === chosen.model) {
    const retryKey = sendRetryKey(p.id, theirs, old)
    const priorRetry = godSendRetry.get(retryKey)
    if (priorRetry && Date.now() < priorRetry.retryAt && Date.now() - priorRetry.first <= retryTiming.timeoutMs) return
    let stopped: Run | undefined
    let leftRun: Run | undefined
    const release = reserve(server.id)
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
          media.length ? bringWithSound(server, media, { project: cur.id, model: old.model, noteText, forceWords, completeSources: true }) : Promise.resolve(undefined),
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
        const latest = project(p.id)
        if (!latest || !stillDue(latest)) return ""
        brought?.validate()
        const suffix = current ? "" : t3.OLD_COPY
        const built = buildTurn(latest, notes, brought?.text ?? "", folder, old.told, carry, wakeDir)
        nextTold = built.told
        turnWent = brought?.went ?? []
        nextHeardNews = built.heardNews
        nextHeardMissed = built.heardMissed
        return {
          text: built.message + suffix,
          validate: brought?.validate,
          went: turnWent,
          ...(brought?.attachments.length ? {
            sound: {
              attachments: brought.attachments,
              audioRequired: brought.audioRequired,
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
        if (!carriedTurn) acceptAdminTurn(p.id, theirs, notes, ids)
        rememberRoutineModel(r)
      }, { god: true })
      if (leftRun) { godSendRetry.delete(retryKey); addLeaving(p.id, leftRun); return }
      if (stopped) { godSendRetry.delete(retryKey); await t3.stop(stopped).catch(() => {}) }
      return
    } catch (e) {
      if (e instanceof t3.SoundDeliveryUnknown || e instanceof TranscriptUnavailable) {
        godSendRetry.delete(retryKey)
        return holdDelivery(e)
      }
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
        const failure = recordModelError(chosen.model, e)
        if (failure) {
          godSendRetry.delete(retryKey)
          return projectWait(p, first, wakeReason.model, false, failure.cause === "room" ? "model:capacity" : "model:limit", failure.why)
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
    } finally { release() }
  }
  const s = recovered && homeServer ? homeServer : placeGod(p, chosen.model, can)
  if ("full" in s) {
    const owner = s.cause === "owner"
    if (pin !== undefined) return recordGodWait(p.id, notes, "routine:server", s.full, owner)
    return projectWait(p, first, owner ? wakeReason.server : wakeReason.room, owner, owner ? "server:owner" : "server:room", s.full)
  }
  let hold: (() => void) | undefined = recovered ? undefined : reserve(s.id)
  const release = () => { hold?.(); hold = undefined }
  const withoutMine = () => {
    const load = crowd(s.id)
    return hold ? { ...load, agents: Math.max(0, load.agents - 1), memoryPending: Math.max(0, load.memoryPending - 1) } : load
  }
  try {
    const [brought, folder, wakeDir] = await Promise.all([
      media.length ? bringWithSound(s, media, { project: p.id, model: chosen.model, noteText, forceWords, completeSources: true }).catch(e => {
        if (e instanceof TranscriptUnavailable) return e
        throw e
      }) : Promise.resolve(undefined),
      folderFor(p, theirs, !!wakeNote),
      wakeNote ? writeWakeFiles(s, p, wakeNote) : Promise.resolve(undefined),
    ])
    if (changed()) return
    if (brought instanceof TranscriptUnavailable) return holdDelivery(brought)
    const carry = await buildCarry(p, allNotes, folder, carriedTurn, allClosed, noteGuard)
    if (changed()) return
    const now = project(p.id)
    if (!now || !stillDue(now)) return
    // Preparation yielded to other launches. Check the current reading again.
    const latest = get("server", s.id)
    if (!latest?.on || !forGods(latest) || latest.ssh !== s.ssh || (!recovered && !room(latest, undefined, withoutMine()))) return
    let built = buildTurn(now, notes, brought?.text ?? "", folder, undefined, carry, wakeDir)
    const title = theirs
      ? `${t3.titles.god(now).slice(0, 100).trimEnd()} · members${lineAtStart && ` #${lineAtStart.slice(-6)}`}`
      : lineAtStart ? t3.titles.god(now, lineAtStart) : t3.titles.god(now)
    const soundOpt: t3.SoundSendOptions | undefined = brought?.attachments.length
      ? {
          attachments: brought.attachments,
          audioRequired: brought.audioRequired,
          buildFallback: async () => {
            const fbFiles = await brought.buildFallbackText()
            built = buildTurn(now, notes, fbFiles, folder, undefined, carry, wakeDir)
            return built.message
          },
        }
      : undefined
    try {
      let run: Run
      if (tracked) {
        if (!ownsLaunch()) return
        if (!recovered) {
          const choice = select(now, withoutMine())
          if ("wait" in choice || choice.model !== chosen.model) return
          if (!launch || launch.model !== chosen.model) {
            // Only an unsubmitted attempt with a negative lookup can be replaced.
            const key = first.id + "-" + newId().slice(-8)
            launch = { submitted: false, server: s.id, model: chosen.model, branch: "ichor/god-routine-" + key, title: title.slice(0, 74) + " · routine " + key }
            save("message", { ...get("message", first.id)!, routineLaunch: launch })
          }
          const ordinary = choice.ordinary === true
          // T3 already holds our slot when it invokes this guard.
          const guard = (reserved = true) => {
            const target = get("server", GOD_HOME), cur = project(p.id)
            if (!ownsLaunch() || !cur || !target?.on || !forGods(target) || !target.load?.online
              || target.ssh !== s.ssh || target.proxied !== s.proxied || !launch) return false
            if (reserved) {
              const load = crowd(target.id)
              if (!room(target, undefined, { ...load, agents: Math.max(0, load.agents - 1),
                memoryPending: Math.max(0, load.memoryPending - 1) })) return false
            }
            if (ordinary) {
              const result = pickAdaptive(cur, "god", { eligible }, keep)
              return "model" in result && result.model === launch.model && eligible(launch.model)
            }
            return (pin !== undefined || routineRoute(cur, launch.model))
              && "model" in pickScheduleModel(cur, "god", launch.model, eligible, target)
          }
          await confirmWrite("message", first.id)
          if (!guard(!!hold) || "full" in placeGod(project(p.id)!, chosen.model, can, withoutMine())) return
          const pendingStart = t3.start(s, now, {
            ...launch, base: `origin/${now.branch}`, message: built.message, exactRoutine: true, ordinaryGodRoutine: ordinary, guard,
            beforeSubmit: async () => {
              if (!guard() || !launch) throw new t3.SendCancelled()
              launch = { ...launch, submitted: true }
              requested = launch.model
              save("message", { ...get("message", first.id)!, routineLaunch: launch, routineRequestedModel: requested })
              await confirmWrite("message", first.id)
            },
          })
          release()
          run = await pendingStart
        } else run = recovered
        if (!ownsLaunch()) return
        if (!launch || run.model !== launch.model || run.server !== launch.server || (run.branch && run.branch !== launch.branch)) return deliveryWait()
        run = { ...run, branch: launch.branch }
      } else {
        brought?.validate()
        const pendingStart = t3.start(s, now, { title, model: chosen.model, base: `origin/${now.branch}`, branch: `ichor/god-${newId().slice(-6)}`, message: built.message, sound: soundOpt })
        release()
        run = await pendingStart
      }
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
      if (!carriedTurn) acceptAdminTurn(p.id, theirs, notes, ids)
      rememberRoutineModel(run)
      if (!tracked && !theirs) godRouted(now, old?.model, run.model)
      if (old && old.thread !== run.thread && (old.branch?.startsWith("ichor/god-routine-") || (pin === undefined && (!sameAudience || old.server !== run.server)))) {
        void t3.settle(old).catch(() => {})
      }
    } catch (e) {
      if (e instanceof t3.SoundDeliveryUnknown) {
        // A God start can configure and send to an existing titled thread.
        uncertainTurns.set(e, receipt({ server: s.id, model: chosen.model, thread: "", link: "", started: Date.now(), went: brought?.went },
          [firstMessage(now, title, built.message), tellShape(built.message), tellShape(built.message + t3.OLD_COPY)], title))
        return holdDelivery(e)
      }
      if (e instanceof TranscriptUnavailable) return holdDelivery(e)
      if (changed() || project(p.id)?.archived) return
      if (tracked) {
        if (!ownsLaunch()) return
        if (e instanceof t3.SendCancelled) {
          // The guarded transport cancelled before sending. Recheck on the next tick.
          save("message", { ...get("message", first.id)!, routineLaunch: undefined, routineRequestedModel: first.routineRequestedModel })
          return
        }
        if (!(e instanceof t3.WorkerStartRefused)) return deliveryWait()
        // A definitive refusal is safe to retry under the regular retry budget.
        save("message", { ...get("message", first.id)!, routineLaunch: undefined })
        const failure = recordModelError(chosen.model, e)
        if (failure) return recordGodWait(p.id, notes, "routine:model", failure.why, false)
        return miss(p, notes, e.message)
      }
      const failure = recordModelError(chosen.model, e)
      if (failure) return projectWait(p, first, wakeReason.model, false, failure.cause === "room" ? "model:capacity" : "model:limit", failure.why, open)
      failedStarts.set(snapshot, { first, queued: open, carried: allNotes, model: chosen.model })
      throw e
    }
  } finally { release() }
}
