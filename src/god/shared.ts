import { adminCandidate } from "./admin-discovery.ts"
import { localReference } from "../conversation-target.ts"
import { citePreview } from "../cite.ts"
import { isOwnerNote } from "../decide.ts"
import { NOTE_ROLE, noteRole } from "../note-author.ts"
import { HOPS } from "../engine/requesters.ts"
import * as home from "../home.ts"
import { ownerOnlyMessage, publicQuest, safeQuestTitle } from "../member.ts"
import { line as statusLine, say } from "../status.ts"
import { all, get, manualOnly, save } from "../store.ts"
import { sortTodos } from "../todowords.ts"
import type { FollowUp, Fresh, Message, Project, Quest, ReplyRef, Run, RunTold, RunTurn, ScheduleId, Todo, Went } from "../types.ts"

export { HOPS }
export const MISSES = 3
export const MAX_READ_TURNS = 2
export const MAX_SAVE_RETRIES = 1
/** A turn of the God is short. One that hangs would hold up every later message. */
export const TURN_MS = 20 * 60_000
export const NOTES_CHARS = 50_000
export const GOD_ASKS = 2
export const OWNER_ONLY_FIRST = "Only an Owner can put a quest first."

/** Timings for settling old God threads after a fresh start; replaceable in trials. */
export const freshTiming = { retryMs: 10 * 60_000, giveUpMs: 24 * 60 * 60_000 }
/** How long an addition note (`Message.about`) may stay open before Ichor falls back to add(); replaceable in trials. */
export const aboutTiming = { waitMs: 10 * 60_000 }
/** Timings for retrying temporary send failures on an existing God run; replaceable in trials. */
export const retryTiming = { baseMs: 1_500, maxMs: 15_000, timeoutMs: TURN_MS }

export type Kept = Project
/** `back` is the answer of another God, which is not answered to it again. */
export type Note = Message & { inferredSender?: boolean; back?: boolean; soundFailed?: boolean; soundUnknown?: string; soundCheck?: import("../voice-receipt.ts").VoiceReceipt; transcriptFailedAtRetry?: number }

export const heldTranscript = (m: Note) => m.state === "failed" && m.transcriptFailedAtRetry === (m.retrySeq ?? 0)

export type TurnUpdate = { lane: string; turn: RunTurn | undefined }

export type BuiltTurn = {
  full: boolean
  message: string
  told: RunTold
  heardNews?: Record<string, string>
  heardMissed?: string[]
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

export type Answer = {
  admin?: import("./admin-intent.ts").AdminDecision
  notice?: unknown
  reply?: unknown
  asks?: unknown
  answers?: unknown
  options?: unknown
  multi?: unknown
  images?: unknown
  shots?: unknown
  notes?: unknown
  coverage?: {
    items: Array<{ key: string; note: string; quote: string; media?: string; group?: string; delivery?: string; approval?: string }>
    complete: boolean
    remaining?: string[]
  }
  /** Untrusted proposals, including optional items: string[] of coverage keys alongside notes. */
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

export type ParsedSave = {
  rawFile: string
  filePath: string
  why: string
  replaces?: string
  rawReplaces?: string
  op?: home.ChangeOp
  opErr?: string
}

export const SCHEDULE_NAMES: Record<ScheduleId, string> = {
  memory: "Tighten the memory",
  learn: "Learn",
  threads: "Clear away threads",
}

export const project = (id: string) => get("project", id) as Kept | undefined
/** The short name of a note, which the God says back. */
export const tag = (id: string) => id.slice(-6)
export const guest = (m: Message) => !!m.by && get("user", m.by)?.role === "guest"
export const otherGodNote = (m: Note) => !!(m.by && project(m.by)) || !!m.back
// Replays use the restriction saved at dispatch, even if the routine was edited.
export const isGodTidy = (m: Message) => !!m.habit && m.tidyOnly === true
export const isAdminNote = (m: Note) =>
  !m.habit && !m.todo && !m.wake && !m.other && !m.questChat && !m.about && !m.hops && !m.back && !otherGodNote(m) && adminCandidate(m.text)
/** Notes of members, of each project Owner, of the owner, of another God, of a routine, admin candidates and wake notes get turns of their own, and never share one. */
export const noteLane = (m: Note) => m.routineModel !== undefined || isGodTidy(m) ? `habit:${m.id}` : m.questChat ? `quest-chat:${m.questChat}:${m.id}` : m.wake ? `wake:${m.id}` : m.todo ? `todo:${m.id}` : m.habit ? `habit:${m.id}` : otherGodNote(m) ? "god" : isAdminNote(m) ? `admin:${m.id}` : guest(m) ? (noteRole(m) === "project" ? `project-owner:${m.by}` : "member") : m.ownerOnly ? "owner-private" : isOwnerNote(m) ? "owner" : "member"
export const privateNote = (m: Note) => !!m.ownerOnly || ownerOnlyMessage(m)
export const privateTurn = (notes: readonly Note[]) => notes.some(privateNote)
export const missedId = (m: Note) => (m.retrySeq ?? 0) > 0 ? `missed-${m.id}-${m.retrySeq}` : `missed-${m.id}`
export const unassignedItem = (m: Note) => {
  const ledger = m.coverage, row = ledger?.items[0]
  return ledger && row && ledger.items.length === 1 && !ledger.remaining.length && !ledger.unlisted?.length
    && row.state === "pending" && row.reason === "No quest proposed" && !row.questId && row.quote === m.text
    ? row : undefined
}
export const missedLine = (m: Note, why: string, tries?: number) => {
  if (unassignedItem(m)) return "The request is saved. I couldn’t verify a quest for it yet. I’ll check for a matching saved change automatically."
  const label = privateNote(m) ? "your private message" : `"${oneLine(m.text || citePreview(m.cites)).slice(0, 200)}"`
  const head = tries ? `I could not deal with this message in ${tries} tries` : "I could not deal with this message"
  return `${head} (${oneLine(why).slice(0, 200)}): ${label}. It stays open on my board. Use Try again or say it again in other words.`
}
export function affectedWaitNotes(p: Kept, extra: readonly Note[] = []): Note[] {
  const byId = new Map<string, Note>()
  for (const m of extra) if (m.project === p.id) byId.set(m.id, m)
  for (const m of openNotes(p)) byId.set(m.id, m)
  for (const turn of Object.values(p.turns ?? {})) {
    for (const id of turn.notes) {
      const m = get("message", id) as Note | undefined
      if (m?.project === p.id && m.note === "open") byId.set(m.id, m)
    }
  }
  return [...byId.values()]
}
/** Preserves the stored lane key for a carried turn until it finishes. */
export function turnLane(p: Kept, turn: RunTurn | undefined, fallback: Note): string {
  if (turn && p.turns) {
    for (const [k, t] of Object.entries(p.turns)) {
      if (t.started === turn.started && t.notes[0] === turn.notes[0]) return k
    }
  }
  return noteLane(fallback)
}
/** Whether a turn holds the words of a member. Such a turn has a thread of its own, so that nothing of the folder or of other Gods can be asked out of it. */
export const ofMembers = (notes: readonly Note[]) => notes.some(guest)
export const runOf = (p: Kept, theirs: boolean) => (theirs ? p.memberGod : p.god) as (Run & { told?: RunTold; heardNews?: Record<string, string>; heardMissed?: string[]; went?: Went[] }) | undefined
/** Whether somebody besides the owner reads this chat. */
export const isShared = (p: Project) => !!project(p.id)?.members?.length
export const inOrder = (a: Message, b: Message) => a.at - b.at || a.id.localeCompare(b.id)
export const shortHash = (s: string) => Bun.hash(s).toString(36)
export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

export const runKey = (r: Pick<Run, "server" | "thread">) => `${r.server}:${r.thread}`
export const freshLine = (p: Project): Fresh | undefined => (project(p.id) ?? p).fresh?.at(-1)
export const freshId = (p: Project): string => freshLine(p)?.id ?? ""
export const freshAt = (p: Project): number => freshLine(p)?.at ?? 0
export const slimRun = (r: Run, ended = Date.now()): Run => ({
  server: r.server,
  thread: r.thread,
  link: r.link,
  model: r.model,
  ...(r.branch && { branch: r.branch }),
  started: r.started,
  ended,
})

export function canChangeSchedules(notes: Note[]): boolean {
  return !notes.some(guest)
    && !notes.some(otherGodNote)
    && !notes.some(m => !!m.habit || !!m.todo)
    && !notes.some(m => !!m.wake)
}

export function saveForbiddenWhy(notes: Note[], folderOn?: boolean): string | undefined {
  if (ofMembers(notes)) return "only the owner can save there"
  if (notes.some(otherGodNote)) return "notes from another God cannot save"
  if (notes.some(m => !!m.habit)) return "routine notes cannot save"
  if (notes.some(m => !!m.todo)) return "to-do wake notes cannot save"
  if (folderOn === false) return "the folder is turned off"
  return undefined
}

export function readForbiddenWhy(notes: Note[], folderOn?: boolean): string | undefined {
  if (ofMembers(notes)) return "only the owner can have it read"
  if (notes.some(otherGodNote)) return "notes from another God cannot read the folder"
  if (folderOn === false) return "the folder is turned off"
  return undefined
}

export function noSavePromptLine(notes: Note[], folderOn?: boolean): string | undefined {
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
export const folderOf = (p: Project) => isShared(p) ? home.workspaceFolder(p) : undefined

/** Another God hears from here only when the owner names it: in a shared chat the God has read words of members too. */
export const mayTell = (p: Project, notes: Note[], other: Project) =>
  !ofMembers(notes) && (!isShared(p) || notes.some(m => m.text.toLowerCase().includes(other.name.trim().toLowerCase())))

/** Keep queued wakeups intact until automatic work is enabled again. */
export const heldWake = (m: Message) => manualOnly && !!(m.wake || m.todo || (m.habit && !m.manualHabit))
export const openNotes = (p: Project) => all("message").filter(m => m.project === p.id && m.note === "open" && !heldWake(m)).sort(inOrder) as Note[]

/** Only a pickup at the front of the chronological queue yields its slot.
 * Scheduled reminders and other lanes keep their usual precedence. */
export function nextFreshNote(p: Project, open: Note[]): Note | undefined {
  const claimed = new Set(Object.values(p.turns ?? {}).flatMap(t => t.notes))
  const pickups: (Todo & { note: Note })[] = []
  for (const m of open) {
    if ((m.missed ?? 0) >= MISSES || claimed.has(m.id) || (m.state === "failed" && m.coverage)) continue
    if (m.todo) {
      const t = get("todo", m.todo.id)
      if (!t || t.project !== p.id || t.state !== "open" || t.due?.note !== m.id || t.due.why !== m.todo.why) continue
      if (t.pickup === true && m.todo.why === "now") {
        if (m.state === "failed" || (t.when && !("now" in t.when))) continue
        pickups.push({ ...t, note: m })
        continue
      }
    }
    if (!pickups.length || isOwnerNote(m)) return m
  }
  return sortTodos(pickups)[0]?.note
}

export const close = (m: Note, kind: NonNullable<Message["became"]>["kind"], quest?: Quest, why?: string, linkQuest?: string, others: Quest[] = []) =>
  save("message", { ...(get("message", m.id) ?? m), note: "done", state: undefined, soundFailed: undefined, became: { kind, quest: quest?.id, why, ...(others.length && { also: others.map(q => ({ kind, quest: q.id })) }) }, quest: quest?.id ?? linkQuest } as Note)

export function aboutQuestOf(p: Project, m: Note): Quest | undefined {
  if (m.project !== p.id || !m.about || m.wake) return undefined
  const q = get("quest", m.about)
  return q && q.project === p.id ? q : undefined
}

export const setTurn = (p: Project, theirs: boolean, run: Run | undefined, reading: string[] | undefined, carry?: TurnUpdate) => {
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

/** Who wrote it. Where several people write, also their role in this project now. */
export function who(m: Message): string {
  if (m.wake || m.todo) return "Ichor"
  if (m.from === "god") return "You"
  const user = get("user", m.by ?? ""), other = m.by ? project(m.by) : undefined
  if (other) return `The God of ${other.name}`
  const name = user?.name || "Person"
  const role = noteRole(m)
  return role && project(m.project)?.members?.length ? `${name} (${NOTE_ROLE[role]})` : name
}
export const stamp = (at?: number) => at ? `${new Date(at).toISOString().replace("T", " ").slice(0, 16)} UTC` : undefined

export function replyOrigin(p: Project, re: ReplyRef, memberVisible = false) {
  const rawMsg = re.message ? get("message", re.message) : undefined
  // Keep the owner's saved preview of a removed local message for display.
  // Applying a turn still requires the live source.
  const preview = !memberVisible && re.project === p.id && re.message && !rawMsg && !re.quest
  if ((!preview && !localReference(p.id, re)) || (memberVisible && rawMsg && ownerOnlyMessage(rawMsg))) {
    return { origMsg: undefined, origQuest: undefined, who: "Unavailable", shortWho: "Unavailable", when: undefined, rawText: "", mediaIds: [], fileNames: [] }
  }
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

export function todoOrigin(p: Project, m: Note): { todo?: Todo; orig?: Message } {
  if (!m.todo) return {}
  const todo = get("todo", m.todo.id)
  if (todo?.project !== p.id) return {}
  const raw = todo?.from ? get("message", todo.from) : undefined
  const orig = raw && !raw.wake && raw.project === p.id ? raw : undefined
  return { todo, orig }
}

export function noteMedia(p: Project, notes: Note[]): string[] {
  const own = notes.flatMap(m => {
    if (m.todo) {
      const { orig } = todoOrigin(p, m)
      return [...(m.media ?? []), ...(orig?.media ?? []), ...(orig?.re ? replyOrigin(p, orig.re).mediaIds : [])]
    }
    return m.media ?? []
  })
  const quoted = notes.flatMap(m => m.re ? replyOrigin(p, m.re, guest(m)).mediaIds : [])
  return [...new Set([...own, ...quoted])]
}
