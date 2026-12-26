import { canRun } from "../catalog.ts"
import { placeGod, soonHome, staysAt } from "../gods-home.ts"
import * as home from "../home.ts"
import { godModelLine, noServer, pick, spent } from "../models.ts"
import * as prompts from "../prompts.ts"
import { bringWithSound, tellChat, tellRun } from "../quests.ts"
import { all, get, newId, remove } from "../store.ts"
import { writeWakeFiles } from "../stuck.ts"
import * as t3 from "../t3.ts"
import type { Project, Run, RunTold, RunTurn, TurnDone, Went } from "../types.ts"
import { blockWake, wakeReason, wakeStarted } from "../wake-block.ts"
import { addLeaving, saveNotesWent, settleNotes } from "./notes.ts"
import { buildTurn, formatNote } from "./prompt.ts"
import { formatTurnDone, mergeTurnDone, readHasCutSkill } from "./saves.ts"
import {
  folderOf,
  freshId,
  inOrder,
  MISSES,
  noteLane,
  noteMedia,
  NOTES_CHARS,
  ofMembers,
  openNotes,
  project,
  readForbiddenWhy,
  runOf,
  setTurn,
  type Kept,
  type Note,
  type TurnCarry,
} from "./shared.ts"

/** Says once for each waiting message why nothing happens. The message stays on the board. */
export function waits(p: Project, m: Note, why: string, owner = false) {
  if (m.wake) return blockWake(p.id, m, wakeReason.start, owner)
  tellChat(`waits-${m.id}-${Bun.hash(why).toString(36)}`, p.id, `I cannot read your message yet: ${why.slice(0, 500)} It is safe on my board.`, {
    ...(owner && { asks: true, about: m.id }),
    ...(m.todo && { todoOnly: true }),
  })
}

// Model, placement and T3 start failures block every wake queued for this attempt.
function projectWait(p: Project, first: Note, reason: string, owner = false, chat?: string, queued = openNotes(p)) {
  if (!first.wake && chat !== undefined) waits(p, first, chat, owner)
  for (const m of queued) if (m.wake) blockWake(p.id, m, reason, owner)
}

// once() passes the same project snapshot to godStep and its failure callback.
// Keep the original queue so a replacement wake cannot inherit a late failure.
const failedStarts = new WeakMap<Project, { first: Note; queued: Note[] }>()

export function godFailed(p: Project, why: string) {
  const attempted = failedStarts.get(p)
  failedStarts.delete(p)
  const cur = project(p.id)
  if (!cur || cur.archived) return
  const queued = attempted?.queued ?? openNotes(cur)
  const m = attempted?.first ?? queued.find(m => (m.missed ?? 0) < MISSES)
    ?? nextCarried(cur)?.notes[0]
  if (!m) return
  const chat = attempted && get("message", m.id)?.note !== "open" ? undefined : why
  const reason = attempted && /limit|quota/i.test(why) ? wakeReason.model : wakeReason.start
  projectWait(cur, m, reason, false, chat, queued)
}

/** Notes one line in the chat when the God's model changes; keeps only the last before the next message. */
export function godModelChanged(p: Project, prev: string | undefined, next: string | undefined) {
  if (!next || prev === next || p.archived) return
  const lastYou = all("message").filter(m => m.project === p.id && m.from === "you").sort(inOrder).at(-1)
  const prefix = `model-${p.id}-${lastYou?.id ?? "0"}-`
  for (const m of all("message")) if (m.project === p.id && m.id.startsWith(prefix)) remove("message", m.id)
  tellChat(`${prefix}${newId().slice(-8)}`, p.id, godModelLine(next))
}

export class Archived extends Error {}
export class FreshChanged extends Error {}

const emptyFolder = (): home.FolderSnapshot => ({ on: false, skills: [] })
/** What the God has of its folder in front of it. With a member's words only what was written for this one God. */
async function folderFor(p: Project, theirs: boolean, wake: boolean): Promise<home.FolderSnapshot> {
  if (wake) return emptyFolder()
  const { on, folder, workspace, offline, ...rest } = await home.snapshotFor(p)
  return { on, folder, workspace, offline, ...(theirs ? { skills: [] } : rest) }
}
export const threadGone = (why?: string) => !!why && (/\bthread\b[^\r\n]*(?:no longer available|is gone)/i.test(why) || /agent's messages are gone/i.test(why))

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

export async function starting(p: Kept, snapshot: Project) {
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
    if (!candidate) return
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
    return true
  }
  const chosen = pick(p, "god")
  if ("wait" in chosen) {
    const owner = chosen.cause === "owner" && (!chosen.wants || chosen.wants.models.some(m => m.until === undefined))
    return projectWait(p, first, owner && !chosen.wants ? wakeReason.missing : wakeReason.model, owner, chosen.wait)
  }

  const old = runOf(p, theirs)
  const server = old && get("server", old.server)
  const can = (sv: { id: string }) => canRun(sv, chosen.model)
  // The home of the Gods has only just gone, such as after a start of Ichor: a moment later it is there again.
  if (soonHome(p, can, old?.server)) return projectWait(p, first, wakeReason.server)
  const canStay = !!old && !!server && staysAt(p, server, can)
  // It goes on in its old thread when that server still answers, else a new one gets the chat.
  if (canStay && old.model === chosen.model) {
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
        saveNotesWent(p, notes, turnWent)
        setTurn(p, theirs, { ...r, told: nextTold, heardNews: nextHeardNews, heardMissed: nextHeardMissed, turn: carriedTurn, ...(turnWent.length ? { went: [...turnWent] } : {}) }, ids, carriedTurn ? { lane, turn: carriedTurn } : undefined)
      })
      if (leftRun) { addLeaving(p.id, leftRun); return }
      if (stopped) await t3.stop(stopped).catch(() => {})
      return
    } catch (e) {
      if (e instanceof FreshChanged || changed()) {
        if (leftRun) addLeaving(p.id, leftRun)
        else if (changed()) addLeaving(p.id, old)
        return
      }
      if (e instanceof Archived || project(p.id)?.archived) return
      if (e instanceof t3.Asking) void t3.stop(old).catch(() => {})
      console.error(`The God of ${p.name} did not get its old thread:`, e instanceof Error ? e.message : e)
      setTurn(p, theirs, undefined, undefined)
    }
  }
  const s = canStay && old.model !== chosen.model ? server! : placeGod(p, chosen.model, can)
  if ("full" in s) {
    if (s.full === "The servers are being measured.") return projectWait(p, first, wakeReason.measuring)
    const owner = s.cause === "owner"
    return projectWait(p, first, owner ? wakeReason.server : wakeReason.room, owner,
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
    failedStarts.set(snapshot, { first, queued: open })
    if (/limit|quota/i.test(e instanceof Error ? e.message : "")) spent(chosen.model, e instanceof Error ? e.message : "")
    throw e
  }
}
