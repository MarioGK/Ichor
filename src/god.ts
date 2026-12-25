/**
 * The God of a workspace and its board. Every message of a person is an open note the moment it arrives, and only
 * a turn of the God that says what became of it closes it. Ichor keeps the board, not the model.
 */
import { canRun } from "./catalog.ts"
import { canMarkFirst, directDeps, isOpenDep } from "./first.ts"
import { defaultZone, MAX_HABITS, setHabit } from "./habits.ts"
import { moves } from "./rights.ts"
import * as home from "./home.ts"
import { alike } from "./leaders.ts"
import { godModelLine, limitHit, noServer, pick, spent } from "./models.ts"
import * as prompts from "./prompts.ts"
import { proofLine } from "./proven.ts"
import { act, bring, clean, list, patient, post, tellChat, tellRun, type KeptRun } from "./quests.ts"
import { exact, snippet } from "./reply.ts"
import { alsoFor, improve, nearLines, naming, postHeld, postNear, stage, twin } from "./same.ts"
import { hide, looksSecret } from "./secret.ts"
import { allowed, place } from "./servers.ts"
import { line as statusLine, openWait, say, stateWord } from "./status.ts"
import { all, get, newId, remove, save } from "./store.ts"
import { applyWakeAnswer, fallbackAsk, formatWakeNote, isWakeActive, writeWakeFiles } from "./stuck.ts"
import * as t3 from "./t3.ts"
import type { AbilityKey, FollowUp, Fresh, Held, Message, PendingFollow, Project, Quest, RefusedSave, ReplyRef, Run, RunTold, RunTurn, SavedFile, TurnDone } from "./types.ts"
import { checkWhen, readWhen, sayWhen } from "./when.ts"

if (process.env.ICHOR_DEV && prompts.GOD.length > prompts.GOD_LIMIT) {
  throw new Error(`The fixed part of the God's prompt has ${prompts.GOD.length} characters, more than ${prompts.GOD_LIMIT}.`)
}
if (process.env.ICHOR_DEV && prompts.abilitiesText(prompts.ABILITIES_ORDER).length > prompts.ABILITIES_LIMIT) {
  throw new Error(`The ability lines have ${prompts.abilitiesText(prompts.ABILITIES_ORDER).length} characters, more than ${prompts.ABILITIES_LIMIT}.`)
}
if (process.env.ICHOR_DEV && (prompts.FIX.includes("\n") || prompts.FIX.length > prompts.FIX_LIMIT)) {
  throw new Error(`FIX must be one line within ${prompts.FIX_LIMIT} characters.`)
}
if (process.env.ICHOR_DEV && prompts.QUEST_PROOF_RULE.length > prompts.QUEST_PROOF_RULE_LIMIT) {
  throw new Error(`The quest proof rule has ${prompts.QUEST_PROOF_RULE.length} characters, more than ${prompts.QUEST_PROOF_RULE_LIMIT}.`)
}

const MISSES = 3
const HOPS = 3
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

/** `halls` are the God's threads of the rooms, so that nothing of the owner's chat is in a thread that guests read. */
type Kept = Project & { halls?: Record<string, Run> }
/** `back` is the answer of another God, which is not answered to it again. */
type Note = Message & { back?: boolean }

const project = (id: string) => get("project", id) as Kept | undefined
/** The short name of a note, which the God says back. */
const tag = (id: string) => id.slice(-6)
const guest = (m: Message) => !!m.by && get("user", m.by)?.role === "guest"
const otherGodNote = (m: Note) => !!(m.by && project(m.by)) || !!m.back
/** Outside rooms, owner notes get a turn of their own and never share a turn with another God, a routine, or a wake note. */
const noteLane = (m: Note) => m.wake ? `wake:${m.id}` : m.room ? `room:${m.room}` : otherGodNote(m) ? "god" : m.habit ? "habit" : guest(m) ? "guest" : "owner"
const inOrder = (a: Message, b: Message) => a.at - b.at || a.id.localeCompare(b.id)
const shortHash = (s: string) => Bun.hash(s).toString(36)

/** Timings for settling old God threads after a fresh start; replaceable in trials. */
export const freshTiming = { retryMs: 10 * 60_000, giveUpMs: 24 * 60 * 60_000 }
const leavingBusy = new Set<string>()
const leavingRetry = new Map<string, number>()
const runKey = (r: Pick<Run, "server" | "thread">) => `${r.server}:${r.thread}`
const freshLine = (p: Project, room?: string): Fresh | undefined =>
  (room ? get("room", room)?.fresh : (project(p.id) ?? p).fresh)?.at(-1)
const freshId = (p: Project, room?: string): string => freshLine(p, room)?.id ?? ""
const freshAt = (p: Project, room?: string): number => freshLine(p, room)?.at ?? 0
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

function readingOfPlace(reading: string[] | undefined, room: string | undefined): boolean {
  if (!reading?.length) return false
  const notes = reading.map(id => get("message", id)).filter((m): m is Message => !!m)
  if (!notes.length) return false
  return room ? notes.some(m => m.room === room) : notes.some(m => !m.room)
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

/** Starts a fresh God conversation for a workspace's own chat or for one room. All synchronous. */
export function startFresh(x: { project?: string; room?: string; after: string; drop?: string[]; forget?: boolean }): Fresh | undefined {
  if (x.project && x.room) throw new Error("Choose a workspace or a room, not both.")
  if (!x.project && !x.room) throw new Error("Choose a workspace or a room.")
  const dropSet = new Set(x.drop ?? [])

  if (x.room) {
    if (x.forget) throw new Error("Memory cannot be forgotten from a room.")
    const r = get("room", x.room)
    if (!r) throw new Error("There is no such room.")
    if (r.archived) throw new Error("This room is archived. Bring it back first.")
    const current = r.fresh?.at(-1)?.id ?? ""
    if (x.after !== current) return undefined

    const placeMsgs = all("message").filter(m => m.room === r.id)
    const newestAt = placeMsgs.reduce((max, m) => Math.max(max, m.at), 0)
    const prevAt = r.fresh?.at(-1)?.at ?? 0
    const at = Math.max(Date.now(), newestAt + 1, prevAt + 1)

    let kept = 0
    for (const m of placeMsgs) {
      if (m.note !== "open" || m.wake) continue
      if (dropSet.has(m.id)) close(m as Note, "dropped", undefined, "Fresh start")
      else {
        kept++
        save("message", { ...(get("message", m.id) ?? m), missed: 0, state: undefined } as Note)
      }
    }

    const line: Fresh = { id: newId(), at, ...(kept > 0 && { kept }) }
    save("room", { ...r, fresh: [...(r.fresh ?? []), line] })

    const laneKey = `room:${r.id}`
    for (const proj of all("project") as Kept[]) {
      const hallRun = proj.halls?.[r.id]
      const clearReading = readingOfPlace(proj.reading, r.id)
      const hasTurn = !!proj.turns?.[laneKey]
      if (!hallRun && !clearReading && !hasTurn) continue

      let halls = proj.halls
      const leaving = [...(proj.leaving ?? [])]
      if (hallRun) {
        const nextHalls = { ...proj.halls }
        delete nextHalls[r.id]
        halls = Object.keys(nextHalls).length ? nextHalls : undefined
        if (!leaving.some(lr => runKey(lr) === runKey(hallRun))) leaving.push(slimRun(hallRun))
      }
      let turns = proj.turns
      if (hasTurn && proj.turns) {
        const nextTurns = { ...proj.turns }
        delete nextTurns[laneKey]
        turns = Object.keys(nextTurns).length ? nextTurns : undefined
      }
      save("project", {
        ...proj,
        halls,
        reading: clearReading ? undefined : proj.reading,
        turns,
        leaving: leaving.length ? leaving : undefined,
      } as Kept)
    }
    return line
  }

  const p = project(x.project!)
  if (!p) throw new Error("There is no such workspace.")
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  const current = p.fresh?.at(-1)?.id ?? ""
  if (x.after !== current) return undefined

  const placeMsgs = all("message").filter(m => m.project === p.id && !m.room)
  const newestAt = placeMsgs.reduce((max, m) => Math.max(max, m.at), 0)
  const prevAt = p.fresh?.at(-1)?.at ?? 0
  const at = Math.max(Date.now(), newestAt + 1, prevAt + 1)

  let kept = 0
  for (const m of placeMsgs) {
    if (m.note !== "open" || m.wake) continue
    if (dropSet.has(m.id)) close(m as Note, "dropped", undefined, "Fresh start")
    else {
      kept++
      save("message", { ...(get("message", m.id) ?? m), missed: 0, state: undefined } as Note)
    }
  }

  for (const t of [p.god?.turn, ...Object.entries(p.turns ?? {}).filter(([k]) => !k.startsWith("room:")).map(([, t]) => t)]) postHeld(p, t)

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
  if (p.god && !leaving.some(lr => runKey(lr) === runKey(p.god!))) leaving.push(slimRun(p.god))

  let turns = p.turns
  if (p.turns) {
    const keptTurns = Object.fromEntries(Object.entries(p.turns).filter(([k]) => k.startsWith("room:")))
    turns = Object.keys(keptTurns).length ? keptTurns : undefined
  }

  const line: Fresh = { id: newId(), at, ...(kept > 0 && { kept }), ...(routineId && { routine: routineId }) }
  save("project", {
    ...p,
    fresh: [...(p.fresh ?? []), line],
    god: undefined,
    reading: readingOfPlace(p.reading, undefined) ? undefined : p.reading,
    turns,
    leaving: leaving.length ? leaving : undefined,
    memory: nextMemory,
  } as Kept)
  return line
}

function saveForbiddenWhy(room: string | undefined, notes: Note[], folderOn?: boolean): string | undefined {
  if (room) return "saving is not allowed in rooms"
  if (notes.some(guest)) return "guests cannot save"
  if (notes.some(otherGodNote)) return "notes from another God cannot save"
  if (notes.some(m => !!m.habit)) return "routine notes cannot save"
  if (folderOn === false) return "the folder is turned off"
  return undefined
}

function readForbiddenWhy(room: string | undefined, notes: Note[], folderOn?: boolean): string | undefined {
  if (room) return "reading the folder is not allowed in rooms"
  if (notes.some(guest)) return "guests cannot read the folder"
  if (notes.some(otherGodNote)) return "notes from another God cannot read the folder"
  if (folderOn === false) return "the folder is turned off"
  return undefined
}

function noSavePromptLine(room: string | undefined, notes: Note[], folderOn?: boolean): string | undefined {
  const why = saveForbiddenWhy(room, notes, folderOn)
  if (!why) return undefined
  const canRead = !readForbiddenWhy(room, notes, folderOn)
  const canRemember = !notes.some(guest)
  const action = canRead ? "save files in the folder" : "read or save files in the folder"
  const rememberHint = canRemember ? ' Plain lasting facts still go into "remember".' : ""
  const questHint = folderOn === false
    ? " If asked to save a file or skill to the folder, answer that the folder is turned off, not by posting a quest."
    : room
      ? " If asked to save a file or skill to the folder, answer that the owner must ask outside a room, not by posting a quest."
      : " If asked to save a file or skill to the folder, answer that the owner must ask for it, not by posting a quest."
  return `Folder files only: this turn may not ${action} (${why}).${rememberHint}${questHint}`
}

export function wish(p: Project, m: { id?: string; text: string; by?: string; room?: string; media?: string[]; re?: ReplyRef; hops?: number; back?: boolean; habit?: string }): Message {
  const old = m.id ? get("message", m.id) : undefined
  if (old) return old
  if (project(p.id)?.archived ?? p.archived) throw new Error("This workspace is archived. Bring it back first.")
  return save("message", { id: m.id ?? newId(), project: p.id, from: "you", text: hide(m.text).trim().slice(0, 20_000), by: m.by, room: m.room, media: m.media?.length ? m.media : undefined, ...(m.re && { re: m.re }), hops: m.hops, back: m.back, habit: m.habit, at: Math.max(Date.now(), freshAt(p, m.room)), note: "open", missed: 0 } as Note)
}

const openNotes = (p: Project) => all("message").filter(m => m.project === p.id && m.note === "open").sort(inOrder) as Note[]

const close = (m: Note, kind: NonNullable<Message["became"]>["kind"], quest?: Quest, why?: string, linkQuest?: string) =>
  save("message", { ...(get("message", m.id) ?? m), note: "done", state: undefined, became: { kind, quest: quest?.id, why }, quest: quest?.id ?? linkQuest } as Note)

/** A note that already made a quest or already travels with one is closed, also when a crash came in between. */
function settleNotes(p: Project) {
  for (const m of openNotes(p)) {
    if (m.wake) {
      if (!isWakeActive(m)) close(m, "dropped", get("quest", m.wake.quest), "Quest is no longer stuck")
      continue
    }
    const q = all("quest").find(q => (q as Quest & { notes?: string[] }).notes?.includes(m.id))
    if (q) close(m, "quest", q)
  }
}

type TurnUpdate = { lane: string; turn: RunTurn | undefined }

const setTurn = (p: Project, room: string | undefined, run: Run | undefined, reading: string[] | undefined, carry?: TurnUpdate) => {
  const now = project(p.id)
  if (!now) return
  let turns = now.turns
  if (carry) {
    const next = { ...now.turns }
    if (carry.turn) next[carry.lane] = carry.turn
    else delete next[carry.lane]
    turns = Object.keys(next).length ? next : undefined
  }
  if (!room) return void save("project", { ...now, god: run, reading, turns })
  const halls = { ...now.halls }
  if (run) halls[room] = run
  else delete halls[room]
  save("project", { ...now, halls, reading, turns } as Kept)
}

// --- What the God is told ---

const who = (m: Message) => m.wake ? "Ichor" : m.from === "god" ? "You" : `${get("user", m.by ?? "")?.name || (m.by && project(m.by) ? `The God of ${project(m.by)!.name}` : "Person")}${guest(m) ? " (member)" : ""}`
const stamp = (at?: number) => at ? `${new Date(at).toISOString().replace("T", " ").slice(0, 16)} UTC` : undefined

function replyOrigin(p: Project, room: string | undefined, re: ReplyRef) {
  const rawMsg = re.message ? get("message", re.message) : undefined
  const origMsg = rawMsg && !rawMsg.wake && (room ? rawMsg.room === room : rawMsg.project === p.id && !rawMsg.room) ? rawMsg : undefined
  const rawQuest = re.quest ? get("quest", re.quest) : undefined
  const origQuest = rawQuest && (room ? rawQuest.room === room : rawQuest.project === p.id) ? rawQuest : undefined

  let whoLabel: string
  let shortWho: string
  if (re.quest) {
    if (origQuest) {
      const tasks = all("task").filter(t => t.quest === origQuest.id)
      const peers = all("quest").filter(o => o.project === origQuest.project && (!room || o.room === room))
      const byN = new Map(peers.map(o => [o.n, o.title]))
      const qp = project(origQuest.project) ?? p
      const st = statusLine(say(origQuest, tasks, {
        guest: !!room,
        ask: qp.push === "ask",
        live: !!qp.live,
        archived: !!qp.archived,
        title: n => byN.get(n),
      }))
      shortWho = `quest ${origQuest.n} "${origQuest.title}"`
      whoLabel = `${shortWho} (${origQuest.state}: ${st})`
    } else {
      shortWho = re.text ? `quest "${re.text}"` : "a quest"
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
  const rawText = origMsg
    ? origMsg.text
    : origQuest
      ? (room
          ? [origQuest.title, origQuest.built || origQuest.plan?.summary].filter(Boolean).join("\n")
          : [origQuest.title, origQuest.goal].filter(Boolean).join("\n"))
      : re.text

  const rawMedia = origMsg?.media ?? origQuest?.media ?? []
  const mediaIds = [...new Set(rawMedia.filter(id => !room || get("media", id)?.room === room))]
  const fileNames = mediaIds.length
    ? mediaIds.map(id => get("media", id)?.name ?? id)
    : !origMsg && !origQuest && re.files
      ? [`${re.files} file${re.files > 1 ? "s" : ""}`]
      : []

  return { origMsg, origQuest, who: whoLabel, shortWho, when, rawText, mediaIds, fileNames }
}

function noteMedia(p: Project, room: string | undefined, notes: Note[]): string[] {
  const own = notes.flatMap(m => m.media ?? [])
  const quoted = notes.flatMap(m => m.re ? replyOrigin(p, room, m.re).mediaIds : [])
  return [...new Set([...own, ...quoted])]
}

function formatNote(p: Project, room: string | undefined, m: Note, wakeDir?: string): string {
  const body = m.wake ? formatWakeNote(m, wakeDir) : m.text.slice(0, 8_000)
  const head = `[${tag(m.id)}] ${who(m)}: ${body.replaceAll("\n", "\n    ")}${m.media ? ` (with ${m.media.length} file${m.media.length > 1 ? "s" : ""})` : ""}${m.missed ? " (you left this one out before: deal with it now)" : ""}`
  if (!m.re || m.wake) return head
  const o = replyOrigin(p, room, m.re)
  const lines = [head, `    Replying to (quoted, not a new wish) — ${o.who}${o.when ? `, ${o.when}` : ""}:`]
  const quoted = exact(o.rawText)
  if (quoted) lines.push(`    > ${quoted.replaceAll("\n", "\n    > ")}`)
  if (o.fileNames.length) lines.push(`    Quoted files: ${o.fileNames.join(", ")}`)
  if (m.re.quest && (!o.origQuest || o.origQuest.project === p.id)) lines.push("    Steer that quest or answer; a new quest only when they clearly ask for something separate.")
  return lines.join("\n")
}

export function formatNotes(p: Project, room: string | undefined, notes: Note[], wakeDir?: string): string[] {
  return notes.map(m => formatNote(p, room, m, wakeDir))
}

function questEntries(p: Project, room?: string) {
  const mine = all("quest").filter(q => q.project === p.id && (!room || q.room === room)).sort((a, b) => b.n - a.n)
  const ended = (q: Quest) => q.state === "delivered" || q.state === "stopped"
  const oneLine = (s?: string) => s?.replace(/\s+/g, " ").trim().slice(0, 200) ?? ""
  const open = mine.filter(q => !ended(q))
  const hasOpen = open.length > 0
  const byN = new Map(mine.map(q => [q.n, q.title]))
  const tasks = all("task")
  const list = [...open.slice(0, 40), ...mine.filter(ended).slice(0, 6)]
    .map(q => {
      const status = statusLine(say(q, tasks, {
        guest: !!room,
        ask: p.push === "ask",
        live: !!p.live,
        archived: !!p.archived,
        title: n => byN.get(n),
      }))
      const detail = q.state === "asking" ? oneLine(q.plan?.summary)
        : ["push?", "going", "delivered"].includes(q.state) ? oneLine(q.built) : ""
      const proof = ["delivered", "going", "push?", "judging"].includes(q.state)
        ? proofLine(q, tasks.filter(t => t.quest === q.id), !!room)
        : ""
      const suggests = q.report?.suggests.map((s, i) => `${i + 1}. ${s.title.slice(0, 60)}${s.quest ? ` (quest ${s.quest})` : ""}`).join("; ")
      return { n: String(q.n), line: `${q.n}. ${q.title}: ${stateWord(q.state)} (${status})${detail ? ` — ${detail}` : ""}${suggests ? ` — suggests: ${suggests}` : proof ? ` — ${proof}` : ""}` }
    })
  return { hasOpen, open, list }
}

function reHint(p: Project, room: string | undefined, m: Message): string {
  if (!m.re) return ""
  let target: string
  if (m.re.quest) {
    const q = get("quest", m.re.quest)
    target = q && (room ? q.room === room : q.project === p.id) ? `quest ${q.n}` : "a quest"
  } else if (m.re.from === "god") {
    target = m.re.project && m.re.project !== p.id ? `The God of ${project(m.re.project)?.name ?? "another workspace"}` : "You"
  } else {
    target = get("user", m.re.by ?? "")?.name || (m.re.by && project(m.re.by) ? `The God of ${project(m.re.by)!.name}` : "Person")
  }
  const bit = snippet(m.re.text, 60)
  return ` (re ${target}${bit ? `: "${bit}"` : m.re.files ? ` [${m.re.files} file${m.re.files > 1 ? "s" : ""}]` : ""})`
}

const chatOf = (p: Project, room: string | undefined, notes: Note[]) => {
  const after = freshAt(p, room)
  return all("message")
    .filter(m => !m.wake && (room ? m.room === room : m.project === p.id && !m.room) && m.at >= after && m.note !== "open" && !notes.some(n => n.id === m.id))
    .sort(inOrder).slice(-30).map(m => `${who(m)}${reHint(p, room, m)}: ${m.text.slice(0, 1_000)}`)
}

export type BuiltTurn = {
  full: boolean
  message: string
  told: RunTold
}

export type TurnCarry = {
  done?: string
  refused?: { path: string; error: string }[]
  readContents?: string
  readLast?: boolean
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

/** Builds either a full prompt (new thread, legacy thread, or after miss) or a delta prompt for a later turn. */
export function buildTurn(
  p: Project,
  room: string | undefined,
  notes: Note[],
  files: string,
  folder: home.FolderSnapshot,
  prevTold: RunTold | undefined,
  carry?: TurnCarry,
  wakeDir?: string,
): BuiltTurn {
  const wakeTurn = notes.length === 1 && !!notes[0]!.wake
  const inRoom = !wakeTurn && !!room
  const roomName = inRoom ? get("room", room)?.name ?? "a room" : undefined
  const qInfo = questEntries(p, inRoom ? room : undefined)
  const questMap: Record<string, string> = {}
  for (const e of qInfo.list) questMap[e.n] = shortHash(e.line)

  // What Ichor knows about the owner stays out of rooms.
  const memMap: Record<string, string> = {}
  if (!inRoom) for (const m of p.memory ?? []) memMap[m.id] = m.text

  const routineMap: Record<string, string> = {}
  if (!inRoom) {
    for (const h of all("habit").filter(h => h.project === p.id)) {
      routineMap[h.id] = `${sayWhen(h.when)} (${h.tz}${h.on ? "" : ", off"}): ${h.text.slice(0, 200)}`
    }
  }

  const routing = inRoom ? "" : (p.routing ?? "").trim()
  const routingHash = routing ? shortHash(routing) : ""

  const activeLeaders = all("leader").filter(l => l.project === p.id && !l.archived)
  const leaderMap: Record<string, string> = {}
  for (const l of activeLeaders) {
    leaderMap[l.id] = `${l.name} (${l.field})`
  }

  const godMap: Record<string, string> = {}
  for (const o of all("project").filter(x => x.id !== p.id && !x.archived)) {
    godMap[o.id] = o.name
  }

  const folderOn = !inRoom && !wakeTurn && folder.on
  const instructions = folderOn ? prompts.formatFolder(folder) : ""
  const folderHash = instructions ? shortHash(instructions) : ""

  // Decide abilities strictly from state, never by guessing at words of the note (sent at most once per thread).
  const trusted = !notes.some(guest)
  const noSave = wakeTurn ? undefined : noSavePromptLine(room, notes, folder.on)
  const maySave = !noSave
  const possible: AbilityKey[] = []
  if (!wakeTurn) {
    if (qInfo.hasOpen) possible.push("steer")
    if (activeLeaders.length > 0) possible.push("leader")
    if (Object.keys(godMap).length > 0) possible.push("tell")
    if (trusted && !inRoom && !notes.some(m => !!m.habit)) possible.push("routines")
    if (trusted) possible.push("remember")
    if (maySave) possible.push("folder")
    if (inRoom) possible.push("room")
  }

  const noteLines = formatNotes(p, room, notes, wakeDir)
  const near = wakeTurn ? [] : nearLines(p, inRoom ? room : undefined, notes)
  const rules = shortHash(prompts.GOD), lines = shortHash(prompts.abilitiesText(prompts.ABILITIES_ORDER))

  if (!prevTold) {
    const told: RunTold = {
      rules, lines,
      abilities: wakeTurn ? [] : [...possible],
      quests: questMap,
      memory: memMap,
      routines: routineMap,
      leaders: leaderMap,
      gods: godMap,
      routing: routingHash,
      folder: wakeTurn ? "" : folderHash,
      ...(roomName !== undefined && { room: roomName }),
    }
    const message = prompts.god({
      name: p.name, url: p.url, branch: p.branch,
      folder: folderOn ? folder.folder : undefined,
      abilities: wakeTurn ? undefined : possible,
      fix: wakeTurn ? prompts.FIX : undefined,
      instructions: instructions || undefined,
      notes: noteLines,
      near,
      quests: qInfo.list.map(e => e.line),
      memory: Object.values(memMap),
      routines: Object.values(routineMap),
      routing: routing || undefined,
      leaders: Object.values(leaderMap),
      gods: Object.values(godMap),
      room: roomName,
      noSave,
      files: files || undefined,
    }, chatOf(p, inRoom ? room : undefined, notes)) + formatTurnCarry(carry)
    return { full: true, message, told }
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

  const changedMemory: string[] = []
  if (!inRoom) {
    for (const [id, text] of Object.entries(memMap)) {
      if (prevTold.memory[id] !== text) changedMemory.push(text)
    }
    for (const [id, oldText] of Object.entries(prevTold.memory)) {
      if (!(id in memMap)) changedMemory.push(`Forgotten: ${oldText}`)
    }
  }

  const changedRoutines: string[] = []
  if (!inRoom) {
    for (const [id, line] of Object.entries(routineMap)) {
      if (prevTold.routines[id] !== line) changedRoutines.push(line)
    }
    for (const [id, oldLine] of Object.entries(prevTold.routines)) {
      if (!(id in routineMap)) changedRoutines.push(`Removed: ${oldLine}`)
    }
  }

  const changedRouting = !inRoom && routingHash !== prevTold.routing ? (routing || "(cleared)") : undefined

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

  const changedInstructions = !inRoom && !wakeTurn && folderHash !== prevTold.folder
    ? (instructions || "(none — instructions cleared or folder turned off)")
    : undefined

  const changedRoom = inRoom && roomName !== prevTold.room ? roomName : undefined

  const told: RunTold = {
    rules: newRules ? rules : prevTold.rules,
    lines: newLines ? lines : prevTold.lines,
    abilities: nextAbilities,
    quests: questMap,
    memory: memMap,
    routines: routineMap,
    leaders: leaderMap,
    gods: godMap,
    routing: routingHash,
    folder: wakeTurn ? prevTold.folder : folderHash,
    ...(roomName !== undefined && { room: roomName }),
  }

  const message = prompts.godOn({
    rules: newRules ? prompts.GOD : undefined,
    near,
    abilities: newAbilities.length ? newAbilities : undefined,
    fix: wakeTurn ? prompts.FIX : undefined,
    instructions: changedInstructions,
    quests: changedQuests.length ? changedQuests : undefined,
    memory: changedMemory.length ? changedMemory : undefined,
    routines: changedRoutines.length ? changedRoutines : undefined,
    routing: changedRouting,
    leaders: changedLeaders.length ? changedLeaders : undefined,
    gods: changedGods.length ? changedGods : undefined,
    room: changedRoom,
    noSave,
    notes: noteLines,
    files: files || undefined,
  }) + formatTurnCarry(carry)
  return { full: false, message, told }
}

// --- A turn ---

export async function godStep(project_: Project) {
  const p = project(project_.id)
  if (!p || p.archived) return
  drainLeaving(p)
  const cur = project(project_.id)
  if (!cur || cur.archived) return
  return cur.reading?.length ? reading(cur) : starting(cur)
}

/** Says once for each waiting message why nothing happens. The message stays on the board. */
function waits(p: Project, m: Note, why: string, owner = false) {
  if (m.wake) return
  tellChat(`waits-${m.id}-${Bun.hash(why).toString(36)}`, p.id, `I cannot read your message yet: ${why.slice(0, 500)} It is safe on my board.`, {
    room: m.room,
    ...(owner && { asks: true, about: m.id }),
  })
}

export function godFailed(p: Project, why: string) {
  const cur = project(p.id)
  if (!cur || cur.archived) return
  const m = openNotes(cur).find(m => (m.missed ?? 0) < MISSES && (!m.room || !get("room", m.room)?.archived))
    ?? nextCarried(cur)?.notes[0]
  if (m) waits(cur, m, why)
}

/** Notes one line in the workspace's own chat (never a room) when the God's model changes; keeps only the last before the next message. */
export function godModelChanged(p: Project, prev: string | undefined, next: string | undefined) {
  if (!next || prev === next || p.archived) return
  const lastYou = all("message").filter(m => m.project === p.id && !m.room && m.from === "you").sort(inOrder).at(-1)
  const prefix = `model-${p.id}-${lastYou?.id ?? "0"}-`
  for (const m of all("message")) if (m.project === p.id && !m.room && m.id.startsWith(prefix)) remove("message", m.id)
  tellChat(`${prefix}${newId().slice(-8)}`, p.id, godModelLine(next))
}

class Archived extends Error {}
class FreshChanged extends Error {}

const emptyFolder = (): home.FolderSnapshot => ({ on: false, skills: [] })
const threadGone = (why?: string) => !!why && /\bthread\b[^\r\n]*(?:no longer available|is gone)/i.test(why)
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

function nextCarried(p: Kept): { lane: string; turn: RunTurn; notes: Note[]; allNotes: Note[]; room: string | undefined; allClosed: boolean } | undefined {
  const entries = Object.entries(p.turns ?? {}).sort((a, b) => a[1].started - b[1].started)
  for (const [lane, turn] of entries) {
    const allNotes = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
    if (!allNotes.length) continue
    const room = allNotes[0]!.room
    if (room && get("room", room)?.archived) continue
    if ((turn.missed ?? 0) >= MISSES) continue
    const open = allNotes.filter(m => m.note === "open")
    if (open.length > 0 && !open.some(m => (m.missed ?? 0) < MISSES)) continue
    return { lane, turn, notes: open.length ? open : allNotes, allNotes, room, allClosed: open.length === 0 }
  }
  return undefined
}

async function buildCarry(
  room: string | undefined,
  allNotes: Note[],
  folder: home.FolderSnapshot,
  carriedTurn: RunTurn | undefined,
  allClosed: boolean,
  noteGuard: TurnDone | undefined,
): Promise<TurnCarry | undefined> {
  if (carriedTurn) {
    const doneText = formatTurnDone(carriedTurn.done)
    const refusedList = carriedTurn.refused.map(r => ({ path: r.path, error: r.error }))
    const readFollow = !room && carriedTurn.follow?.kind === "read" && !readForbiddenWhy(room, allNotes, folder.on) ? carriedTurn.follow : undefined
    const readContents = readFollow ? await home.readForGod(readFollow.targets, prompts.READ_LIMIT) : undefined
    const fixableSave = !carriedTurn.saveStopped && carriedTurn.follow?.kind === "save-refused" && carriedTurn.follow.fixable
    return {
      ...(doneText && { done: doneText }),
      ...(refusedList.length && { refused: refusedList }),
      ...(readContents !== undefined && { readContents, readLast: readFollow?.last }),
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

async function starting(p: Kept) {
  if (project(p.id)?.archived) return
  settleNotes(p)
  const carried = nextCarried(project(p.id) ?? p)
  let room: string | undefined
  let lane: string
  let notes: Note[]
  let allNotes: Note[]
  let first: Note
  let carriedTurn: RunTurn | undefined
  let allClosed = false
  let noteGuard: TurnDone | undefined

  if (carried) {
    room = carried.room
    lane = carried.lane
    notes = carried.notes
    allNotes = carried.allNotes
    first = notes[0]!
    allClosed = carried.allClosed
    carriedTurn = { ...carried.turn, pending: undefined }
  } else {
    const open = openNotes(p)
    const candidate = open.find(m => (m.missed ?? 0) < MISSES && (!m.room || !get("room", m.room)?.archived))
    if (!candidate) return
    first = candidate
    room = first.wake ? undefined : first.room
    lane = noteLane(first)
    // All open notes of one place and lane (owner's notes get a turn of their own; wake notes always alone), the ones given up too.
    let size = 0
    if (first.wake) {
      notes = [first]
    } else {
      notes = []
      for (const m of [first, ...open.filter(m => m !== first && noteLane(m) === lane)]) {
        const len = formatNote(p, room, m).length + 1
        if (notes.length && size + len >= NOTES_CHARS) continue
        size += len
        notes.push(m)
      }
      notes.sort(inOrder)
    }
    allNotes = notes
    for (const m of notes) if (m.done) noteGuard = mergeTurnDone(noteGuard, m.done)
  }

  const ids = notes.map(m => m.id), media = noteMedia(p, room, notes)
  const wakeNote = notes.length === 1 && notes[0]!.wake ? notes[0]! : undefined
  const lineAtStart = freshId(p, room)
  const changed = () => freshId(p, room) !== lineAtStart
  const chosen = pick(p, "god")
  if ("wait" in chosen) {
    const owner = chosen.cause === "owner" && (!chosen.wants || chosen.wants.models.some(m => m.until === undefined))
    return waits(p, first, chosen.wait, owner)
  }

  const old = (room ? p.halls?.[room] : p.god) as KeptRun | undefined
  const server = old && get("server", old.server)
  const canStay = !!old && !!server?.on && !!server.load?.online && allowed(p, server) && canRun(server, chosen.model)
  // It goes on in its old thread when that server still answers, else a new one gets the chat.
  if (canStay && old.model === chosen.model) {
    let stopped: Run | undefined
    let leftRun: Run | undefined
    try {
      let nextTold: RunTold | undefined
      await tellRun(old, async () => {
        if (changed()) throw new FreshChanged()
        const cur = project(p.id)
        if (!cur || cur.archived || (room && get("room", room)?.archived)) throw new Archived()
        const [files, folder, wakeDir] = await Promise.all([
          bring(server, media),
          room || wakeNote ? Promise.resolve(emptyFolder()) : home.snapshotFor(cur),
          wakeNote ? writeWakeFiles(server, cur, wakeNote) : Promise.resolve(undefined),
        ])
        if (changed()) throw new FreshChanged()
        const carry = await buildCarry(room, allNotes, folder, carriedTurn, allClosed, noteGuard)
        if (changed()) throw new FreshChanged()
        const after = project(p.id)
        if (!after || after.archived || (room && get("room", room)?.archived)) throw new Archived()
        const current = await t3.refresh(server, after, old.branch)
        if (changed()) throw new FreshChanged()
        const built = buildTurn(after, room, notes, files, folder, old.told, carry, wakeDir)
        nextTold = built.told
        return current ? built.message : built.message + t3.OLD_COPY
      }, r => {
        if (changed()) { leftRun = r; return }
        if (project(p.id)?.archived || (room && get("room", room)?.archived)) { stopped = r; return }
        setTurn(p, room, { ...r, told: nextTold, turn: carriedTurn }, ids, carriedTurn ? { lane, turn: carriedTurn } : undefined)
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
      console.error(`The God of ${p.name} did not get its old thread:`, e instanceof Error ? e.message : e)
      setTurn(p, room, undefined, undefined)
    }
  }
  const s = canStay && old.model !== chosen.model ? server! : place(p, undefined, chosen.model, sv => canRun(sv, chosen.model))
  if ("full" in s) return void (s.full !== "The servers are being measured." && waits(p, first, s.none ? noServer(chosen.model) : s.full, s.cause === "owner"))
  const [files, folder, wakeDir] = await Promise.all([
    bring(s, media),
    room || wakeNote ? Promise.resolve(emptyFolder()) : home.snapshotFor(p),
    wakeNote ? writeWakeFiles(s, p, wakeNote) : Promise.resolve(undefined),
  ])
  if (changed()) return
  const carry = await buildCarry(room, allNotes, folder, carriedTurn, allClosed, noteGuard)
  if (changed()) return
  const now = project(p.id)
  if (!now || now.archived || (room && get("room", room)?.archived)) return
  const built = buildTurn(now, room, notes, files, folder, undefined, carry, wakeDir)
  const baseTitle = room ? `${t3.titles.god(now)} · ${get("room", room)?.name ?? "room"} ${room.slice(-4)}` : t3.titles.god(now)
  const title = lineAtStart
    ? (room ? `${baseTitle.slice(0, 120 - 8).trimEnd()} #${lineAtStart.slice(-6)}` : t3.titles.god(now, lineAtStart))
    : baseTitle
  try {
    const run = await t3.start(s, now, { title, model: chosen.model, base: `origin/${now.branch}`, branch: `ichor/god-${newId().slice(-6)}`, message: built.message })
    if (changed()) {
      addLeaving(p.id, run)
      return
    }
    if (project(p.id)?.archived || (room && get("room", room)?.archived)) {
      await t3.stop(run).catch(() => {})
      return
    }
    setTurn(p, room, { ...run, told: built.told, turn: carriedTurn }, ids, carriedTurn ? { lane, turn: carriedTurn } : undefined)
    if (old && old.server !== run.server) void t3.settle(old).catch(() => {})
  } catch (e) {
    if (changed() || project(p.id)?.archived) return
    if (/limit|quota/i.test(e instanceof Error ? e.message : "")) spent(chosen.model, e instanceof Error ? e.message : "")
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
  remember?: unknown
  tell?: unknown
  routines?: unknown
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

function formatRefusedLine(r: RefusedSave, room?: string): string {
  if (r.forbidden) return room ? `Not saved: ${r.error}.` : `Not saved to the folder: ${r.error}.`
  return r.path ? `Not saved (${r.path}): ${r.error}` : `Not saved to the folder: ${r.error}`
}

function formatTurnDone(done: TurnDone): string {
  const lines: string[] = []
  for (const q of done.quests ?? []) lines.push(`- Quest ${q.n}: ${q.title}`)
  for (const s of done.steers ?? []) lines.push(`- Steered quest ${s.quest} (${s.do})`)
  for (const f of done.saved ?? []) lines.push(`- Saved: ${f.path}`)
  for (const r of done.remember ?? []) lines.push(`- Remembered: ${r}`)
  for (const h of done.routines ?? []) lines.push(`- Routine: ${h}`)
  for (const t of done.tell ?? []) lines.push(`- Told ${t.god}: ${t.text.slice(0, 120)}`)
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
    ...(done.saveKeys?.length && { saveKeys: [...done.saveKeys] }),
    ...(done.remember?.length && { remember: [...done.remember] }),
    ...(done.routines?.length && { routines: [...done.routines] }),
    ...(done.tell?.length && { tell: [...done.tell] }),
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

  const tell = [...(a?.tell ?? [])]
  for (const t of b?.tell ?? []) {
    if (!tell.some(x => x.god.toLowerCase() === t.god.toLowerCase() && (x.text === t.text || alike(x.text, t.text)))) tell.push(t)
  }
  if (tell.length) out.tell = tell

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
      }
  for (const id of base.notes) {
    const m = get("message", id) as Note | undefined
    if (m?.done) base.done = mergeTurnDone(base.done, dedupGuard(m.done))
  }
  return base
}

function flushTurnNotices(p: Project, room: string | undefined, turn: RunTurn, notes: Note[]) {
  const first = get("message", turn.notes[0]!) ?? notes[0]!
  const saved = (turn.done.saved ?? []).map(s => ({ ...s, ...home.saveState(s.id) }))
  if (saved.length && !room) {
    const id = `reply-${first.id}-${turn.started}`
    if (!get("message", id)) {
      save("message", { id, project: p.id, from: "god", text: `Saved in ${saved.map(s => s.path).join(", ")}.`, saved, at: Math.max(Date.now(), freshAt(p, room)) })
    }
  }
  for (let i = 0; i < turn.refused.length; i++) {
    const r = turn.refused[i]!
    const prefix = r.malformed ? "save-bad" : "save-refused"
    tellChat(`${prefix}-${first.id}-${turn.started}-${i + 1}`, p.id, formatRefusedLine(r, room), { room })
  }
  if (turn.readStopped) {
    tellChat(`read-failed-${first.id}-${turn.started}`, p.id, `Could not read from the folder (${turn.readStopped}).`, { room })
  }
}

function failTurn(
  p: Kept,
  room: string | undefined,
  lane: string,
  turn: RunTurn,
  notes: Note[],
  why: string,
  nextRun: Run | undefined,
) {
  const openLeft = notes.filter(m => (get("message", m.id) ?? m).note === "open")
  if (openLeft.length) miss(p, openLeft, why)
  const nextMissed = (turn.missed ?? 0) + 1
  const openStillActive = openLeft.some(m => ((get("message", m.id) as Note | undefined)?.missed ?? 0) < MISSES)
  const givenUp = nextMissed >= MISSES || (openLeft.length > 0 && !openStillActive)
  const cleanTurn: RunTurn = { ...turn, pending: undefined, missed: nextMissed }

  if (givenUp) {
    postHeld(p, turn, room)
    flushTurnNotices(p, room, cleanTurn, notes)
    if (openLeft.length) {
      saveNoteGuards(openLeft, cleanTurn.done)
    } else {
      const first = (get("message", cleanTurn.notes[0]!) as Note | undefined) ?? notes[0]
      if (first) {
        tellChat(
          `unanswered-${first.id}-${cleanTurn.started}`,
          p.id,
          `I could not answer the question in "${oneLine(first.text).slice(0, 200)}" (${oneLine(why).slice(0, 200)}). Ask it again.`,
          { room },
        )
      }
    }
    setTurn(p, room, nextRun, undefined, { lane, turn: undefined })
    return
  }

  // Keep the turn record with the open/waiting notes so the next try continues from it.
  setTurn(p, room, nextRun, undefined, { lane, turn: cleanTurn })
}

async function sendFollowUp(p: Kept, room: string | undefined, run: KeptRun, link: string, lineAtStart: string): Promise<void> {
  const changed = () => freshId(p, room) !== lineAtStart
  const turn = run.turn
  const pending = turn?.pending
  if (!turn || !pending) return
  const follow = pending.follow
  const allTurnNotes = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  const nextNotes = pending.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  const notesForPrompt = nextNotes.length ? nextNotes : allTurnNotes
  const lane = noteLane(allTurnNotes[0] ?? notesForPrompt[0]!)
  const folderReady = home.status().state !== "off"
  const noSaveNow = noSavePromptLine(room, allTurnNotes, folderReady)
  const doneText = formatTurnDone(turn.done)
  const contents = follow.kind === "read" ? await home.readForGod(follow.targets, prompts.READ_LIMIT) : ""
  if (changed()) { addLeaving(p.id, run); return }
  const afterRead = project(p.id)
  const stillSame = afterRead && (room ? afterRead.halls?.[room] : afterRead.god)
  if (!afterRead || afterRead.archived || (room && get("room", room)?.archived) || stillSame?.thread !== run.thread || stillSame.started !== run.started) return
  const refusedList = turn.refused.map(r => ({ path: r.path, error: r.error }))
  const canRemember = !allTurnNotes.some(guest)
  let stopped: Run | undefined
  let leftRun: Run | undefined
  try {
    await tellRun(run, () => {
      if (changed()) throw new FreshChanged()
      const promptNotes = formatNotes(afterRead, room, notesForPrompt)
      if (follow.kind === "read") {
        return prompts.godRead(contents, promptNotes, follow.last, noSaveNow, {
          ...(doneText && { done: doneText }),
          ...(refusedList.length && { refused: refusedList }),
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
      if (project(p.id)?.archived || (room && get("room", room)?.archived)) { stopped = r; return }
      const clearedTurn: RunTurn = { ...turn, follow, pending: undefined }
      setTurn(afterRead, room, { ...r, link: link || r.link, told: run.told, turn: clearedTurn }, notesForPrompt.map(m => m.id), { lane, turn: clearedTurn })
    })
    if (leftRun) { addLeaving(p.id, leftRun); return }
    if (stopped) await t3.stop(stopped).catch(() => {})
  } catch (e) {
    if (e instanceof FreshChanged || changed()) {
      addLeaving(p.id, leftRun ?? run)
      return
    }
    if (project(p.id)?.archived) return
    const errMsg = e instanceof Error ? e.message : String(e)
    console.error(`The God of ${p.name} could not send follow-up turn:`, errMsg)
    const cur = project(p.id)
    const curRun = cur && (room ? cur.halls?.[room] : cur.god)
    if (!cur || cur.archived || curRun?.thread !== run.thread || curRun.started !== run.started) return
    const serverGone = !get("server", run.server) || /\bserver\b[^\r\n]*is gone/i.test(errMsg)
    if (serverGone) {
      if (notesForPrompt[0]) waits(cur, notesForPrompt[0], errMsg)
      const carried: RunTurn = { ...turn, follow, pending: undefined }
      setTurn(cur, room, undefined, undefined, { lane, turn: carried })
      return
    }
    const gone = threadGone(errMsg)
    const timedOut = Date.now() - (pending.at ?? run.started) > TURN_MS
    if (gone || timedOut) {
      failTurn(cur, room, lane, { ...turn, follow }, notesForPrompt, errMsg, undefined)
      return
    }
    const tries = (pending.tries ?? 0) + 1
    const nextPending: PendingFollow = { ...pending, tries, retryAt: Date.now() + Math.min(15_000, tries * 1_500) }
    const turnWithPending: RunTurn = { ...turn, follow, pending: nextPending }
    setTurn(cur, room, { ...run, link: link || run.link, turn: turnWithPending }, notesForPrompt.map(m => m.id), { lane, turn: turnWithPending })
    if (tries >= MISSES && notesForPrompt[0]) waits(cur, notesForPrompt[0], errMsg)
  }
}

async function reading(p: Kept) {
  if (p.archived) return
  const rawNotes = (p.reading ?? []).map(id => get("message", id)).filter((m): m is Note => !!m)
  if (!rawNotes.length) return void save("project", { ...p, reading: undefined })
  const room = rawNotes[0]!.room
  const lineAtStart = freshId(p, room)
  const changed = () => freshId(p, room) !== lineAtStart
  let run = (room ? p.halls?.[room] : p.god) as KeptRun | undefined
  if (!run || run.ended) return void save("project", { ...p, reading: undefined })
  // Fresh turns read only open notes; follow-up turns keep notes that closed as quest/steer while waiting for their answer.
  const notes = run.turn ? rawNotes : rawNotes.filter(m => m.note === "open")
  if (!notes.length) return void save("project", { ...p, reading: undefined })
  const lane = noteLane((run.turn?.notes[0] ? (get("message", run.turn.notes[0]) as Note | undefined) : undefined) ?? notes[0]!)

  let l: t3.Look & { lost?: boolean }
  if (run.turn?.pending) {
    const pending = run.turn.pending
    const pendingAt = pending.at ?? run.started
    if (pending.retryAt && Date.now() < pending.retryAt && Date.now() - pendingAt <= TURN_MS) return
    let look: t3.Look & { lost?: boolean }
    try {
      look = await t3.look(run)
    } catch (e) {
      look = { state: "failed", text: "", link: run.link, why: e instanceof Error ? e.message : String(e), lost: true }
    }
    if (changed()) { addLeaving(p.id, run); return }
    const now = project(p.id)
    const same = now && (room ? now.halls?.[room] : now.god)
    if (!now || now.archived || same?.thread !== run.thread || same.started !== run.started) return
    if (look.state === "unknown") {
      if (Date.now() - pendingAt > TURN_MS) {
        failTurn(now, room, lane, { ...run.turn, follow: pending.follow }, notes, look.why ?? "the turn took too long", undefined)
      }
      return
    }
    if (look.state === "busy") {
      // Follow-up already reached T3 before restart and is currently running; clear pending without sending again.
      const clearedTurn: RunTurn = { ...run.turn, follow: pending.follow, pending: undefined }
      setTurn(now, room, { ...run, link: look.link || run.link, started: Date.now(), ended: undefined, seen: pending.seen, seenCount: pending.runCount, turn: clearedTurn }, pending.notes, { lane, turn: clearedTurn })
      return
    }
    const sentAlready = (pending.runCount !== undefined && look.runCount !== undefined && look.runCount > pending.runCount)
      || (look.state === "done" && !!look.text && (!pending.seen || shortHash(look.text) !== pending.seen))
    if (look.state === "done" && !sentAlready) {
      // Previous answer is still the latest in T3: send the persisted follow-up without applying the first answer again.
      await sendFollowUp(now, room, run, look.link || run.link, lineAtStart)
      return
    }
    if (look.state === "failed" && !sentAlready) {
      if (look.lost) {
        if (notes[0]) waits(now, notes[0], look.why ?? "The server is gone.")
        const carried: RunTurn = { ...run.turn, follow: pending.follow, pending: undefined }
        setTurn(now, room, undefined, undefined, { lane, turn: carried })
        return
      }
      failTurn(now, room, lane, { ...run.turn, follow: pending.follow }, notes, look.why ?? "the follow-up thread is gone", undefined)
      return
    }
    // Follow-up already ran and finished before restart: clear pending and process its answer directly.
    const clearedTurn: RunTurn = { ...run.turn, follow: pending.follow, pending: undefined }
    run = { ...run, link: look.link || run.link, turn: clearedTurn }
    setTurn(now, room, run, pending.notes, { lane, turn: clearedTurn })
    l = look
  } else {
    l = await patient(run, false)
  }

  if (changed()) { addLeaving(p.id, run); return }
  const now = project(p.id)
  const same = now && (room ? now.halls?.[room] : now.god)
  if (!now || now.archived || same?.thread !== run.thread || same.started !== run.started) return
  const done: Run = { ...run, link: l.link, ended: Date.now() }
  if (l.state === "busy") {
    if (Date.now() - run.started > TURN_MS) {
      void t3.stop(run).catch(() => {})
      if (run.turn) {
        failTurn(now, room, lane, run.turn, notes, "the turn took too long", undefined)
        return
      }
      setTurn(now, room, undefined, undefined)
      return miss(now, notes.filter(m => (get("message", m.id) ?? m).note === "open"), "the turn took too long")
    }
    if (l.link && l.link !== run.link) setTurn(now, room, { ...run, link: l.link }, now.reading)
    return
  }
  // A model with nothing left and a server that is gone are not the fault of the notes.
  if (limitHit(l)) {
    spent(run.model, `${l.why ?? ""} ${l.text}`)
    const carried = run.turn ? { ...run.turn, pending: undefined } : undefined
    return setTurn(now, room, { ...done, told: undefined, turn: undefined }, undefined, carried ? { lane, turn: carried } : undefined)
  }
  if (l.lost) {
    waits(now, notes[0]!, l.why ?? "The server is gone.")
    const carried = run.turn ? { ...run.turn, pending: undefined } : undefined
    return setTurn(now, room, undefined, undefined, carried ? { lane, turn: carried } : undefined)
  }
  const a = l.state === "done" ? t3.answer<Answer>(l.text) : undefined
  if (!a) {
    const why = l.why ?? "my answer could not be read"
    const gone = l.state === "failed" && threadGone(l.why)
    const nextRun = gone ? undefined : { ...done, told: undefined, turn: undefined }
    if (run.turn) {
      failTurn(now, room, lane, run.turn, notes, why, nextRun)
      return
    }
    const openLeft = notes.filter(m => (get("message", m.id) ?? m).note === "open")
    setTurn(now, room, nextRun, undefined)
    if (openLeft.length) miss(now, openLeft, why)
    return
  }

  // Wake turns only consider "fix" and "reply"; every other field is ignored so agent text cannot steer the God.
  const wakeNote = notes.length === 1 && notes[0]!.wake ? notes[0]! : undefined
  if (wakeNote) {
    const res = applyWakeAnswer(now, wakeNote, a)
    if (res.ok) {
      setTurn(now, room, { ...done, turn: undefined }, undefined, { lane, turn: undefined })
    } else {
      setTurn(now, room, { ...done, told: undefined, turn: undefined }, undefined, { lane, turn: undefined })
      miss(now, [wakeNote], res.why)
    }
    return
  }

  const res = applyStep(now, room, notes, a, run, true)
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
    setTurn(now, room, runWithPending, pending.notes, { lane, turn: turnWithPending })
    if (res.newlySaved) home.homeTick()
    if (changed()) { addLeaving(p.id, runWithPending); return }
    const fresh = project(p.id)
    if (fresh && !fresh.archived) await sendFollowUp(fresh, room, runWithPending, l.link || run.link, lineAtStart)
    return
  }

  if (res.unhandled) {
    if (res.newlySaved) home.homeTick()
    const why = res.missWhy ?? "I did not deal with it"
    if (run.turn) {
      failTurn(now, room, lane, res.turn, notes, why, { ...done, told: undefined, turn: undefined })
      return
    }
    setTurn(now, room, { ...done, told: undefined, turn: undefined }, undefined)
    if (res.left.length) miss(now, res.left, why)
    return
  }

  // After a left-out note, keep dedup guards on open notes and clear `told` so the next turn sends everything in full again.
  if (res.left.length) saveNoteGuards(res.left, res.turn.done)
  const nextRun: Run = res.left.length ? { ...done, told: undefined, turn: undefined } : { ...done, turn: undefined }
  setTurn(now, room, nextRun, undefined, { lane, turn: undefined })
  if (res.left.length) miss(now, res.left, res.missWhy ?? "I did not deal with it")
}

function miss(p: Project, notes: Note[], why: string) {
  for (const m of notes) {
    const now = get("message", m.id) as Note | undefined
    if (now?.note !== "open") continue
    const missed = (now.missed ?? 0) + 1
    save("message", { ...now, missed, state: missed >= MISSES ? "failed" : undefined })
    if (now.wake) {
      if (missed >= MISSES) fallbackAsk(now.wake.quest, now.wake.n)
      continue
    }
    if (missed === MISSES) tellChat(`missed-${m.id}`, p.id, `I could not deal with this message in ${MISSES} tries (${why.slice(0, 200)}): "${m.text.slice(0, 200)}". It stays open on my board. Say it again in other words.`, { room: m.room })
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
export function apply(p: Project, room: string | undefined, notes: Note[], a: Answer, run: Run): Note[] {
  return applyStep(p, room, notes, a, run, false).left
}

function applyStep(
  p: Project,
  room: string | undefined,
  notes: Note[],
  a: Answer,
  run: Run,
  followCapable: boolean,
): { left: Note[]; turn: RunTurn; follow?: FollowUp; nextNotes: Note[]; newlySaved: boolean; missWhy?: string; unhandled?: boolean } {
  const turn = cloneTurn(run, notes)
  const allTurnNotes = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  const notePool = allTurnNotes.length ? allTurnNotes : notes
  const byTag = new Map(notePool.map(m => [tag(m.id), m]))
  const noteOf = (x: unknown) => typeof x === "string" ? byTag.get(x.replace(/[^0-9a-f]/gi, "").slice(-6)) : undefined
  const byNumber = (n: number) => all("quest").find(q => q.n === n && q.project === p.id && (!room || q.room === room))
  const reQuestOf = (m: Note) => {
    if (!m.re?.quest) return undefined
    const q = get("quest", m.re.quest)
    return q && q.project === p.id && (!room || q.room === room) ? q : undefined
  }
  const questWords = (m: Note) => {
    if (!m.re) return m.text
    const o = replyOrigin(p, room, m.re)
    const qText = exact(o.rawText, 400).trim()
    const quote = qText
      ? `[In reply to ${o.shortWho}: ${qText}]`
      : o.fileNames.length
        ? `[In reply to ${o.shortWho}: ${o.fileNames.join(", ")}]`
        : `[In reply to ${o.shortWho}]`
    return m.text ? `${m.text}\n${quote}` : quote
  }

  const fallbackQuests = new Set<number>()
  const said = list(a.notes, 100).flatMap(x => {
    const m = noteOf(x?.id)
    if (!m) return []
    const kind = String(x.became).split(":")[0]!.trim()
    let qn = Number(x.quest)
    if (kind === "steer" && !byNumber(qn)) {
      const rq = reQuestOf(m)
      if (rq) { qn = rq.n; fallbackQuests.add(rq.n) }
    }
    return [{ m, kind, quest: qn, why: clean(x.why, 300) }]
  })
  const wanted = list(a.quests, 10)
  const readTargets = parseReadTargets(a.read)
  const hasSave = hasSaveAttempt(a.save)
  const reply = hide(clean(a.reply, 8_000))
  const hasOpenNow = notes.some(m => (get("message", m.id) ?? m).note === "open")
  const namesNote = said.length > 0 || wanted.some(q => list(q?.notes, 100).some(noteOf))
  const afterRead = turn.follow?.kind === "read" || turn.follow?.kind === "read-refused"
  // An answer with a save or read (or a final reply for already-closed notes) is still applied.
  if (!namesNote && !hasSave && !readTargets.length && (hasOpenNow || !reply)) {
    return { left: notes.filter(m => (get("message", m.id) ?? m).note === "open"), turn, nextNotes: notes, newlySaved: false, unhandled: true }
  }

  const first = notePool[0] ?? notes[0]!
  const closed = new Set<string>(notePool.filter(m => (get("message", m.id) ?? m).note === "done").map(m => m.id))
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

  // Guests do not put quests first, teach the God about the owner, touch the folder, or send it to other workspaces.
  const trusted = !notePool.some(guest)
  const firstResults: { ok: boolean; text: string; quest?: number }[] = []

  // What the God is asked about once: a quest near to an open one, words for one that takes no more, and a promise that nobody keeps.
  const ask: string[] = [], held: Held[] = []
  const askable = followCapable && !turn.asked && !readTargets.length && !hasSave
  const several = (m: Note) => new Set(said.filter(s => s.m === m && s.kind !== "dropped" && s.kind !== "answer").map(s => `${s.kind} ${s.quest}`)).size > 1 || wanted.filter(x => list(x?.notes, 100).some(id => noteOf(id) === m)).length + new Set(list(a.steer, 20).map(x => Number(x?.quest))).size > 1
  const since = run.started
  const over = (q: Quest) => (q.state === "delivered" || q.state === "stopped") && (q.ended ?? 0) >= since

  // 1. Apply quests at once and guard against duplicates across steps.
  let questFirstUsed = (turn.done.steers ?? []).some(ds => ds.do === "first")
  const claimed = new Set(wanted.flatMap(x => list(x?.notes, 100).flatMap(id => noteOf(id)?.id ?? [])))
  for (const x of wanted) {
    const title = clean(x?.title, 120), goal = clean(x?.goal, 6_000)
    let from = [...new Set(list(x?.notes, 100).flatMap(id => noteOf(id) ?? []))]
    // It did not say which notes: then those that it calls a quest and that no other quest has.
    if (!from.length) from = notes.length === 1 ? notes : said.filter(s => s.kind === "quest" && !claimed.has(s.m.id)).map(s => s.m)
    if (!title || !goal || !from.length) continue
    for (const m of from) claimed.add(m.id)
    const dup = (turn.done.quests ?? []).find(dq =>
      dq.notes.some(id => from.some(m => m.id === id)) && (dq.title.toLowerCase() === title.toLowerCase() || alike(dq.title, title))
    )
    const existing = dup
      ? all("quest").find(q => q.project === p.id && q.n === dup.n)
      : all("quest").find(q => q.project === p.id && (q.title === title || alike(q.title, title)) && (q as Quest & { notes?: string[] }).notes?.some(id => from.some(m => m.id === id)))
    const by = from.find(m => m.by)?.by
    const made: Held = { title, goal, words: from.map(questWords).filter(Boolean), media: noteMedia(p, room, from), by, hero: clean(x.leader, 60).replace(/\s*\(.*$/, "") || undefined, notes: from.map(m => m.id), near: 0 }
    const near = existing || turn.asked ? undefined : twin(p, room, made)
    if (near && askable) {
      held.push({ ...made, near: near.n })
      ask.push(`Your quest "${title}" looks the same as quest ${near.n} "${near.title}" (${near.goal.replace(/\s+/g, " ").slice(0, 300)}). ${stage(near) === "late" ? `Quest ${near.n} is nearly live and takes no more: when it is about the same, send this quest again and say in its goal that it builds on quest ${near.n}.` : `When it is: "steer" quest ${near.n}, or "same" when it has all of it.`} When it is something else, send this quest again and say in "why" in one sentence what is different.`)
      continue
    }
    const before = turn.held?.find(h => h.notes.some(n => made.notes.includes(n)) && (wanted.length === 1 || alike(h.title, title)))
    if (before) turn.held = turn.held!.filter(h => h !== before)
    const q = existing ?? (before ? postNear(p, { ...made, near: before.near }, room, said.find(s => made.notes.includes(s.m.id))?.why) : post(p, { ...made, goal: naming(p, room, made, said.find(s => s.kind === "quest" && from.includes(s.m) && s.quest > 0)?.quest), room }))
    if (!existing) {
      turn.done.quests = [...(turn.done.quests ?? []), { n: q.n, title: q.title, notes: from.map(m => m.id) }]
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
    for (const m of from) doneNote(m, "quest", q)
  }

  // 2. Apply steers at once and guard against duplicates across steps.
  const replyQuests = new Set(notePool.flatMap(m => { const rq = reQuestOf(m); return rq ? [rq.n] : [] }))
  const singleFallback = fallbackQuests.size === 1
    ? [...fallbackQuests][0]
    : replyQuests.size === 1 ? [...replyQuests][0] : undefined
  const steers = list(a.steer, 20).map(x => {
    let n = Number(x?.quest)
    if (!byNumber(n) && singleFallback !== undefined) n = singleFallback
    return { n, do: String(x?.do), text: clean(x?.text, 4_000) }
  })
  for (const n of new Set([...steers.map(s => s.n), ...said.filter(s => s.kind === "steer").map(s => s.quest)])) {
    const q = byNumber(n)
    if (!q) continue
    const from = [...new Set(said.filter(s => s.kind === "steer" && s.quest === n && (!closed.has(s.m.id) || get("message", s.m.id)?.became?.quest !== q.id)).map(s => s.m))]
    const alreadyClosedSteer = from.length === 0 && said.some(s => s.kind === "steer" && s.quest === n && closed.has(s.m.id))
    const todo = steers.filter(s => s.n === n)
    if (!todo.length) todo.push({ n, do: "add", text: "" })
    let now: Quest = q
    for (const s of todo) {
      // Of a message with several wishes only the part that is meant goes in.
      const steerText = s.do === "add" ? (from.length && !(s.text && from.some(several)) ? from.map(questWords).filter(Boolean).join("\n") : s.text) || from.map(questWords).join("\n") : undefined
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
      if (already) continue
      if (s.do === "pause" || s.do === "resume" || s.do === "stop") {
        // Whoever may not do it with a button may not have the God do it either.
        const what = s.do
        if ((from.length ? from : notePool).some(m => guest(m) && !moves(now, m.by!).includes(what))) {
          tellChat(`may-not-${first.id}-${n}-${what}`, p.id, `Quest ${n} goes on: only the owner, or whoever wished for it, can ${what} it.`, { room })
          continue
        }
        act(now, s.do)
        turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: s.do, notes: from.map(m => m.id) }]
      } else if (s.do === "first") {
        if (alreadyClosedSteer) continue
        if (!trusted) {
          turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: "first", notes: from.map(m => m.id) }]
          firstResults.push({ ok: false, text: OWNER_ONLY_FIRST, quest: n })
        } else if (!canMarkFirst(now)) {
          turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: "first", notes: from.map(m => m.id) }]
          firstResults.push({ ok: false, text: cannotFirstReason(p, now), quest: n })
        } else {
          act(now, "first")
          now = get("quest", now.id) ?? now
          turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: "first", notes: from.map(m => m.id) }]
          firstResults.push({ ok: true, text: firstStatusSentence(p, now), quest: n })
        }
      } else if (s.do === "add" && steerText) {
        // The person's exact words travel with the quest, and the God's only when there are none.
        now = improve(now, { text: steerText, change: s.text, media: noteMedia(p, room, from), by: from.find(m => m.by)?.by })
        turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: "add", text: steerText, notes: from.map(m => m.id) }]
      }
    }
    for (const m of from) doneNote(m, "steer", now)
  }

  // The same as a quest that is there. A quest that nobody does is no answer: then it is asked once more, and after that made.
  // Its reply says that somebody does it, and that is untrue: then Ichor says what is.
  let instead: string | undefined
  for (const s of said) if (s.kind === "same") {
    const q = byNumber(s.quest)
    if (q && q.state !== "stopped" && !(over(q) && askable)) {
      doneNote(s.m, "same", q)
      alsoFor(q, s.m.by)
    } else if (askable) {
      ask.push(!q ? `There is no quest ${s.quest}. Say which one has it, or make a new quest.` : q.state === "stopped" ? `Quest ${q.n} was stopped, so nobody does it. Make a new quest that names quest ${q.n}.` : `Quest ${q.n} went live while you were deciding. Say that it is live, or make a new quest when it lacks something.`)
    } else if (!closed.has(s.m.id)) {
      const made = post(p, { title: s.m.text.replace(/\s+/g, " ").slice(0, 80), goal: `${s.m.text}${q ? `\n\nQuest ${q.n} ("${q.title}") wanted this and was stopped.` : ""}`, words: [questWords(s.m)], media: noteMedia(p, room, [s.m]), room, by: s.m.by, notes: [s.m.id] })
      doneNote(s.m, "quest", made)
      instead = `Nobody was doing this yet, so it is quest ${made.n} now.`
    }
  }
  if (turn.asked && turn.held?.length) {
    // It dealt with them, or said nothing of them: then the quest is made after all, so that no wish is lost.
    for (const h of turn.held) if (!said.some(s => h.notes.includes(s.m.id) && (s.kind === "steer" || s.kind === "same") && byNumber(s.quest)) && !steers.some(s => s.do === "add" && s.n === h.near)) {
      const q = postNear(p, h, room)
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

  const folderReady = home.status().state !== "off"
  const forbiddenWhy = saveForbiddenWhy(room, notePool)

  // 4. Apply good folder saves at once (one refused file never holds back the good files).
  type NewlySavedInfo = { file: SavedFile; replaces?: string; rawReplaces?: string; textHash?: string; lineHashes?: string[] }
  const newlySaved: SavedFile[] = []
  const newlySavedInfo: NewlySavedInfo[] = []
  const newlyRefused: RefusedSave[] = []
  const savedTexts: string[] = []
  let replyText = instead ?? reply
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
    if (changed) save("project", { ...now, memory: memory.slice(-60) })
  }

  // 6. Apply routines at once (owner outside rooms, never from a routine, deduplicated).
  if (trusted && !room && !notePool.some(m => m.habit)) {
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
    }
  }

  // 7. Apply tell to other Gods at once (deduplicated across steps).
  const hops = 1 + Math.max(0, ...notePool.map(m => m.hops ?? 0))
  if (trusted) for (const x of list(a.tell, 4)) {
    const other = all("project").find(o => o.id !== p.id && !o.archived && o.name.toLowerCase() === clean(x?.god, 100).toLowerCase())
    const text = clean(x?.text, 4_000)
    if (!other || !text) continue
    if ((turn.done.tell ?? []).some(dt => dt.god.toLowerCase() === other.name.toLowerCase() && (dt.text === text || alike(dt.text, text)))) continue
    if (hops > HOPS) { tellChat(`hops-${first.id}-${other.id}`, p.id, `I did not send this to ${other.name} again, so that we do not talk in circles: ${text}`, { room }); continue }
    tellChat(`tell-${first.id}-${other.id}`, p.id, `To ${other.name}: ${text}`, { room })
    const tellNoteId = `tell-${Bun.hash(`${first.id}:${other.id}:${text}`).toString(16).padStart(16, "0")}`
    wish(other, { id: tellNoteId, text, by: p.id, hops })
    turn.done.tell = [...(turn.done.tell ?? []), { god: other.name, text }]
  }

  // 8. Decide whether a follow-up turn in the same thread must follow.
  const noReadNow = readForbiddenWhy(room, notePool, folderReady)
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
    follow = { kind: "near", what: ask }
  }

  if (follow) {
    // Hold back "answer" closure, in-between replies, and Not saved lines until the last turn.
    const openAfter = notes.filter(m => !closed.has(m.id))
    const nextNotes = openAfter.length ? openAfter : notes
    return { left: openAfter, turn, follow, nextNotes, newlySaved: newlySaved.length > 0 }
  }

  // An answer after a granted or refused read without a reply did not deal with the question yet.
  if (followCapable && afterRead && !reply && !readFailedWhy) {
    const openAfter = notes.filter(m => !closed.has(m.id))
    return {
      left: openAfter,
      turn,
      nextNotes: openAfter.length ? openAfter : notes,
      newlySaved: newlySaved.length > 0,
      unhandled: true,
      missWhy: turn.follow?.kind === "read-refused"
        ? "I did not reply after the folder read was refused"
        : "I did not reply after reading the folder",
    }
  }

  // 9. Final turn: close "answer" notes (never close as answered when a refused save stripped the reply), emit final reply, Not saved lines, read failure notice, and answer back.
  const saveStrippedReply = followCapable && newlyRefused.length > 0
  if (!saveStrippedReply) {
    for (const s of said) {
      if (closed.has(s.m.id)) continue
      if (s.kind === "answer" && (reply || (turn.done.saved?.length ?? 0) > 0 || turn.refused.length > 0 || !!readFailedWhy || firstResults.length > 0)) {
        doneNote(s.m, "answer", undefined, undefined, reQuestOf(s.m)?.id ?? s.m.re?.quest)
      }
    }
  }

  const allSaved = turn.done.saved ?? []
  const newlySavedIds = new Set(newlySaved.map(s => s.id))
  const savedWithState = allSaved.map(s => newlySavedIds.has(s.id) ? s : { ...s, ...home.saveState(s.id) })

  const firstRefusal = firstResults.find(r => !r.ok)
  const firstOk = [...firstResults].reverse().find(r => r.ok)
  const onlyFirstSteer = !turn.done.quests?.length
    && !allSaved.length
    && !turn.done.remember?.length
    && !turn.done.routines?.length
    && !turn.done.tell?.length
    && !(turn.done.steers ?? []).some(s => s.do !== "first")
    && !said.some(s => s.kind === "answer" || s.kind === "dropped" || s.kind === "same")
  const replacedByFirst = !!firstRefusal || (!!firstOk && onlyFirstSteer)

  const fromPerson = notePool.some(m => !otherGodNote(m))
  const asks = fromPerson && !replacedByFirst && a.asks === true
  const answers = asks
    ? [...new Set(list(a.answers, 10).map(x => clean(x, 30).replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 2)
    : []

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
    : newlyRefused.length > 0
      ? (allSaved.length ? `Saved in ${allSaved.map(s => s.path).join(", ")}.` : "")
      : withFirstReply

  const replyId = `reply-${first.id}-${turn.started}`
  if ((finalReply || savedWithState.length) && !get("message", replyId)) {
    save("message", {
      id: replyId,
      project: p.id,
      room,
      from: "god",
      text: finalReply,
      asks,
      ...(answers.length > 0 && { answers }),
      ...(savedWithState.length && !room && { saved: savedWithState }),
      at: Math.max(Date.now(), freshAt(p, room)),
    })
  }
  const refusalLines = turn.refused.map(r => formatRefusedLine(r, room))
  for (let i = 0; i < refusalLines.length; i++) {
    const r = turn.refused[i]!
    const prefix = r.malformed ? "save-bad" : "save-refused"
    tellChat(`${prefix}-${first.id}-${turn.started}-${i + 1}`, p.id, refusalLines[i]!, { room })
  }
  const readFailedLine = readFailedWhy ? `Could not read from the folder (${readFailedWhy}).` : undefined
  if (readFailedLine) {
    tellChat(`read-failed-${first.id}-${turn.started}`, p.id, readFailedLine, { room })
  }
  // Kick off background push AFTER saving the reply message so Message.saved can be marked pushed cleanly.
  if (newlySaved.length) home.homeTick()

  // What another God asked gets one answer back at the end of the turn.
  const extraLines = [...refusalLines, ...(readFailedLine ? [readFailedLine] : [])]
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
