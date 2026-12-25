/**
 * The God of a workspace and its board. Every message of a person is an open note the moment it arrives, and only
 * a turn of the God that says what became of it closes it. Ichor keeps the board, not the model.
 */
import { defaultZone, MAX_HABITS, setHabit } from "./habits.ts"
import * as home from "./home.ts"
import { alike } from "./leaders.ts"
import { limitHit, pick, spent } from "./models.ts"
import * as prompts from "./prompts.ts"
import { act, add, bring, clean, list, patient, post, tellChat, tellRun, type KeptRun } from "./quests.ts"
import { hide, looksSecret } from "./secret.ts"
import { allowed, place } from "./servers.ts"
import { line as statusLine, say } from "./status.ts"
import { all, get, newId, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { AbilityKey, Message, Project, Quest, RefusedSave, Run, RunTold, RunTurn, SavedFile, TurnDone } from "./types.ts"
import { checkWhen, readWhen, sayWhen } from "./when.ts"

if (process.env.ICHOR_DEV && prompts.GOD.length > prompts.GOD_LIMIT) {
  throw new Error(`The fixed part of the God's prompt has ${prompts.GOD.length} characters, more than ${prompts.GOD_LIMIT}.`)
}
if (process.env.ICHOR_DEV && prompts.abilitiesText(prompts.ABILITIES_ORDER).length > prompts.ABILITIES_LIMIT) {
  throw new Error(`The ability lines have ${prompts.abilitiesText(prompts.ABILITIES_ORDER).length} characters, more than ${prompts.ABILITIES_LIMIT}.`)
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
/** Outside rooms, owner notes get a turn of their own and never share a turn with another God or a routine. */
const noteLane = (m: Note) => m.room ? `room:${m.room}` : otherGodNote(m) ? "god" : m.habit ? "habit" : guest(m) ? "guest" : "owner"
const inOrder = (a: Message, b: Message) => a.at - b.at || a.id.localeCompare(b.id)
const shortHash = (s: string) => Bun.hash(s).toString(36)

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

export function wish(p: Project, m: { id?: string; text: string; by?: string; room?: string; media?: string[]; hops?: number; back?: boolean; habit?: string }): Message {
  const old = m.id ? get("message", m.id) : undefined
  if (old) return old
  if (project(p.id)?.archived ?? p.archived) throw new Error("This workspace is archived. Bring it back first.")
  return save("message", { id: m.id ?? newId(), project: p.id, from: "you", text: hide(m.text).trim().slice(0, 20_000), by: m.by, room: m.room, media: m.media?.length ? m.media : undefined, hops: m.hops, back: m.back, habit: m.habit, at: Date.now(), note: "open", missed: 0 } as Note)
}

const openNotes = (p: Project) => all("message").filter(m => m.project === p.id && m.note === "open").sort(inOrder) as Note[]

const close = (m: Note, kind: NonNullable<Message["became"]>["kind"], quest?: Quest, why?: string) =>
  save("message", { ...(get("message", m.id) ?? m), note: "done", state: undefined, became: { kind, quest: quest?.id, why }, quest: quest?.id } as Note)

/** A note that already made a quest or already travels with one is closed, also when a crash came in between. */
function settleNotes(p: Project) {
  for (const m of openNotes(p)) {
    const q = all("quest").find(q => (q as Quest & { notes?: string[] }).notes?.includes(m.id))
    if (q) close(m, "quest", q)
  }
}

const setTurn = (p: Project, room: string | undefined, run: Run | undefined, reading: string[] | undefined) => {
  const now = project(p.id)
  if (!now) return
  if (!room) return void save("project", { ...now, god: run, reading })
  const halls = { ...now.halls }
  if (run) halls[room] = run
  else delete halls[room]
  save("project", { ...now, halls, reading } as Kept)
}

// --- What the God is told ---

const who = (m: Message) => m.from === "god" ? "You" : get("user", m.by ?? "")?.name || (m.by && project(m.by) ? `The God of ${project(m.by)!.name}` : "Person")

const formatNotes = (notes: Note[]) =>
  notes.map(m => `[${tag(m.id)}] ${who(m)}: ${m.text.slice(0, 8_000).replaceAll("\n", "\n    ")}${m.media ? ` (with ${m.media.length} file${m.media.length > 1 ? "s" : ""})` : ""}${m.missed ? " (you left this one out before: deal with it now)" : ""}`)

function questEntries(p: Project, room?: string) {
  const mine = all("quest").filter(q => q.project === p.id && (!room || q.room === room)).sort((a, b) => b.n - a.n)
  const ended = (q: Quest) => q.state === "delivered" || q.state === "stopped"
  const oneLine = (s?: string) => s?.replace(/\s+/g, " ").trim().slice(0, 200) ?? ""
  const open = mine.filter(q => !ended(q))
  const hasOpen = open.length > 0
  const byN = new Map(mine.map(q => [q.n, q.title]))
  const tasks = all("task")
  const list = [...open.slice(0, 30), ...mine.filter(ended).slice(0, 6)]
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
      return { n: String(q.n), line: `${q.n}. ${q.title}: ${q.state} (${status})${detail ? ` — ${detail}` : ""}` }
    })
  return { hasOpen, open, list }
}

const chatOf = (p: Project, room: string | undefined, notes: Note[]) => all("message")
  .filter(m => (room ? m.room === room : m.project === p.id && !m.room) && m.note !== "open" && !notes.some(n => n.id === m.id))
  .sort(inOrder).slice(-30).map(m => `${who(m)}: ${m.text.slice(0, 1_000)}`)

export type BuiltTurn = {
  full: boolean
  message: string
  told: RunTold
}

/** Builds either a full prompt (new thread, legacy thread, or after miss) or a delta prompt for a later turn. */
export function buildTurn(
  p: Project,
  room: string | undefined,
  notes: Note[],
  files: string,
  folder: home.FolderSnapshot,
  prevTold: RunTold | undefined,
): BuiltTurn {
  const inRoom = !!room
  const roomName = inRoom ? get("room", room)?.name ?? "a room" : undefined
  const qInfo = questEntries(p, room)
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

  const folderOn = !inRoom && folder.on
  const instructions = folderOn ? prompts.formatFolder(folder) : ""
  const folderHash = instructions ? shortHash(instructions) : ""

  // Decide abilities strictly from state, never by guessing at words of the note (sent at most once per thread).
  const trusted = !notes.some(guest)
  const noSave = noSavePromptLine(room, notes, folder.on)
  const maySave = !noSave
  const possible: AbilityKey[] = []
  if (qInfo.hasOpen) possible.push("steer")
  if (activeLeaders.length > 0) possible.push("leader")
  if (Object.keys(godMap).length > 0) possible.push("tell")
  if (trusted && !inRoom && !notes.some(m => !!m.habit)) possible.push("routines")
  if (trusted) possible.push("remember")
  if (maySave) possible.push("folder")
  if (inRoom) possible.push("room")

  const noteLines = formatNotes(notes)

  if (!prevTold) {
    const told: RunTold = {
      abilities: [...possible],
      quests: questMap,
      memory: memMap,
      routines: routineMap,
      leaders: leaderMap,
      gods: godMap,
      routing: routingHash,
      folder: folderHash,
      ...(roomName !== undefined && { room: roomName }),
    }
    const message = prompts.god({
      name: p.name, url: p.url, branch: p.branch,
      folder: folderOn ? folder.folder : undefined,
      abilities: possible,
      instructions: instructions || undefined,
      notes: noteLines,
      quests: qInfo.list.map(e => e.line),
      memory: Object.values(memMap),
      routines: Object.values(routineMap),
      routing: routing || undefined,
      leaders: Object.values(leaderMap),
      gods: Object.values(godMap),
      room: roomName,
      noSave,
      files: files || undefined,
    }, chatOf(p, room, notes))
    return { full: true, message, told }
  }

  const prevAbilities = new Set(prevTold.abilities)
  const newAbilities = possible.filter(k => !prevAbilities.has(k))
  const nextAbilities: AbilityKey[] = [...prevTold.abilities, ...newAbilities]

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

  const changedInstructions = !inRoom && folderHash !== prevTold.folder
    ? (instructions || "(none — instructions cleared or folder turned off)")
    : undefined

  const changedRoom = inRoom && roomName !== prevTold.room ? roomName : undefined

  const told: RunTold = {
    abilities: nextAbilities,
    quests: questMap,
    memory: memMap,
    routines: routineMap,
    leaders: leaderMap,
    gods: godMap,
    routing: routingHash,
    folder: folderHash,
    ...(roomName !== undefined && { room: roomName }),
  }

  const message = prompts.godOn({
    abilities: newAbilities.length ? newAbilities : undefined,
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
  })
  return { full: false, message, told }
}

// --- A turn ---

export async function godStep(project_: Project) {
  const p = project(project_.id)
  if (!p || p.archived) return
  return p.reading?.length ? reading(p) : starting(p)
}

/** Says once for each waiting message why nothing happens. The message stays on the board. */
function waits(p: Project, m: Note, why: string) {
  tellChat(`waits-${m.id}-${Bun.hash(why).toString(36)}`, p.id, `I cannot read your message yet: ${why.slice(0, 500)} It is safe on my board.`, { room: m.room })
}

export function godFailed(p: Project, why: string) {
  if (project(p.id)?.archived) return
  const m = openNotes(p).find(m => (m.missed ?? 0) < MISSES && (!m.room || !get("room", m.room)?.archived))
  if (m) waits(p, m, why)
}

class Archived extends Error {}

const emptyFolder = (): home.FolderSnapshot => ({ on: false, skills: [] })

async function starting(p: Kept) {
  if (project(p.id)?.archived) return
  settleNotes(p)
  const open = openNotes(p)
  const first = open.find(m => (m.missed ?? 0) < MISSES && (!m.room || !get("room", m.room)?.archived))
  if (!first) return
  const room = first.room
  const lane = noteLane(first)
  // All open notes of one place and lane (owner's notes get a turn of their own; rooms as today), the ones given up too.
  let size = 0
  const notes = [first, ...open.filter(m => m !== first && noteLane(m) === lane)].filter(m => (size += Math.min(8_000, m.text.length) + 100) < NOTES_CHARS).sort(inOrder)
  const ids = notes.map(m => m.id), media = notes.flatMap(m => m.media ?? [])
  const chosen = pick(p, "god")
  if ("wait" in chosen) return waits(p, first, chosen.wait)

  const old = (room ? p.halls?.[room] : p.god) as KeptRun | undefined
  const server = old && get("server", old.server)
  // It goes on in its old thread when that server still answers, else a new one gets the chat.
  if (old && server?.on && server.load?.online && allowed(p, server) && old.model === chosen.model) {
    let stopped: Run | undefined
    try {
      let nextTold: RunTold | undefined
      await tellRun(old, async () => {
        const cur = project(p.id)
        if (!cur || cur.archived || (room && get("room", room)?.archived)) throw new Archived()
        const [files, folder] = await Promise.all([
          bring(server, media),
          room ? Promise.resolve(emptyFolder()) : home.snapshotFor(cur),
        ])
        const after = project(p.id)
        if (!after || after.archived || (room && get("room", room)?.archived)) throw new Archived()
        const built = buildTurn(after, room, notes, files, folder, old.told)
        nextTold = built.told
        return built.message
      }, r => {
        if (project(p.id)?.archived) { stopped = r; return }
        setTurn(p, room, { ...r, told: nextTold, turn: undefined }, ids)
      })
      if (stopped) await t3.stop(stopped).catch(() => {})
      return
    } catch (e) {
      if (e instanceof Archived || project(p.id)?.archived) return
      console.error(`The God of ${p.name} did not get its old thread:`, e instanceof Error ? e.message : e)
      setTurn(p, room, undefined, undefined)
    }
  }
  const s = place(p)
  if ("full" in s) return void (s.full !== "The servers are being measured." && waits(p, first, s.full))
  const [files, folder] = await Promise.all([
    bring(s, media),
    room ? Promise.resolve(emptyFolder()) : home.snapshotFor(p),
  ])
  const now = project(p.id)
  if (!now || now.archived || (room && get("room", room)?.archived)) return
  const built = buildTurn(now, room, notes, files, folder, undefined)
  const title = room ? `${t3.titles.god(now)} · ${get("room", room)?.name ?? "room"} ${room.slice(-4)}` : t3.titles.god(now)
  try {
    const run = await t3.start(s, now, { title, model: chosen.model, base: `origin/${now.branch}`, branch: `ichor/god-${newId().slice(-6)}`, message: built.message })
    if (project(p.id)?.archived) {
      await t3.stop(run).catch(() => {})
      return
    }
    setTurn(p, room, { ...run, told: built.told, turn: undefined }, ids)
  } catch (e) {
    if (project(p.id)?.archived) return
    if (/limit|quota/i.test(e instanceof Error ? e.message : "")) spent(chosen.model)
    throw e
  }
}

type Answer = {
  reply?: unknown
  asks?: unknown
  notes?: unknown
  quests?: unknown
  steer?: unknown
  remember?: unknown
  tell?: unknown
  routines?: unknown
  save?: unknown
  read?: unknown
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
    out.push({ rawFile, filePath, why, op, opErr })
  }
  if (raw.length > 10) {
    out.push({ rawFile: "", filePath: "", why: "Update God's folder", opErr: "At most 10 files can be saved in one turn." })
  }
  return out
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

function cloneTurn(run: Run, notes: Note[]): RunTurn {
  if (!run.turn) {
    return { notes: notes.map(m => m.id), started: run.started, reads: 0, saveRetries: 0, done: {}, refused: [] }
  }
  const d = run.turn.done ?? {}
  return {
    notes: [...run.turn.notes],
    started: run.turn.started,
    reads: run.turn.reads ?? 0,
    ...(run.turn.readStopped && { readStopped: run.turn.readStopped }),
    saveRetries: run.turn.saveRetries ?? 0,
    done: {
      ...(d.quests?.length && { quests: [...d.quests] }),
      ...(d.steers?.length && { steers: [...d.steers] }),
      ...(d.saved?.length && { saved: [...d.saved] }),
      ...(d.saveKeys?.length && { saveKeys: [...d.saveKeys] }),
      ...(d.remember?.length && { remember: [...d.remember] }),
      ...(d.routines?.length && { routines: [...d.routines] }),
      ...(d.tell?.length && { tell: [...d.tell] }),
    },
    refused: [...(run.turn.refused ?? [])],
  }
}

type FollowUp =
  | { kind: "read"; targets: string[]; last: boolean }
  | { kind: "read-refused"; why: string; usedUp: boolean }
  | { kind: "save-refused"; forbidden: boolean; secret: boolean; fixable: boolean }

async function reading(p: Kept) {
  if (p.archived) return
  const rawNotes = (p.reading ?? []).map(id => get("message", id)).filter((m): m is Note => !!m)
  if (!rawNotes.length) return void save("project", { ...p, reading: undefined })
  const room = rawNotes[0]!.room
  const run = (room ? p.halls?.[room] : p.god) as KeptRun | undefined
  if (!run || run.ended) return void save("project", { ...p, reading: undefined })
  // Fresh turns read only open notes; follow-up turns keep notes that closed as quest/steer while waiting for their answer.
  const notes = run.turn ? rawNotes : rawNotes.filter(m => m.note === "open")
  if (!notes.length) return void save("project", { ...p, reading: undefined })
  const l = await patient(run)
  const now = project(p.id)
  const same = now && (room ? now.halls?.[room] : now.god)
  if (!now || now.archived || same?.thread !== run.thread || same.started !== run.started) return
  const done: Run = { ...run, link: l.link, ended: Date.now() }
  if (l.state === "busy") {
    if (Date.now() - run.started > TURN_MS) {
      void t3.stop(run).catch(() => {})
      setTurn(now, room, undefined, undefined)
      return miss(now, notes.filter(m => (get("message", m.id) ?? m).note === "open"), "the turn took too long")
    }
    if (l.link && l.link !== run.link) setTurn(now, room, { ...run, link: l.link }, now.reading)
    return
  }
  // A model with nothing left and a server that is gone are not the fault of the notes.
  if (limitHit(l)) { spent(run.model); return setTurn(now, room, { ...done, told: undefined, turn: undefined }, undefined) }
  if (l.lost) { waits(now, notes[0]!, l.why ?? "The server is gone."); return setTurn(now, room, undefined, undefined) }
  const a = l.state === "done" ? t3.answer<Answer>(l.text) : undefined
  if (!a) {
    const openLeft = notes.filter(m => (get("message", m.id) ?? m).note === "open")
    if (run.turn) {
      const first = get("message", run.turn.notes[0]!) ?? notes[0]!
      const saved = (run.turn.done.saved ?? []).map(s => ({ ...s, ...home.saveState(s.id) }))
      if (saved.length && !room) {
        save("message", { id: `reply-${first.id}-${run.turn.started}`, project: now.id, from: "god", text: `Saved in ${saved.map(s => s.path).join(", ")}.`, saved, at: Date.now() })
      }
      for (let i = 0; i < run.turn.refused.length; i++) {
        const r = run.turn.refused[i]!
        const prefix = r.malformed ? "save-bad" : "save-refused"
        tellChat(`${prefix}-${first.id}-${run.turn.started}-${i + 1}`, now.id, formatRefusedLine(r, room), { room })
      }
      if (run.turn.readStopped) {
        tellChat(`read-failed-${first.id}-${run.turn.started}`, now.id, `Could not read from the folder (${run.turn.readStopped}).`, { room })
      }
    }
    setTurn(now, room, { ...done, told: undefined, turn: undefined }, undefined)
    if (openLeft.length) miss(now, openLeft, l.why ?? "my answer could not be read")
    return
  }

  const res = applyStep(now, room, notes, a, run, true)
  if (res.follow) {
    const folderReady = home.status().state !== "off"
    const noSaveNow = noSavePromptLine(room, notes, folderReady)
    const doneText = formatTurnDone(res.turn.done)
    const follow = res.follow
    const contents = follow.kind === "read" ? await home.readForGod(follow.targets, prompts.READ_LIMIT) : ""
    const afterRead = project(p.id)
    const stillSame = afterRead && (room ? afterRead.halls?.[room] : afterRead.god)
    if (!afterRead || afterRead.archived || stillSame?.thread !== run.thread || stillSame.started !== run.started) return
    const nextNotes = res.nextNotes
    const refusedList = res.turn.refused.map(r => ({ path: r.path, error: r.error }))
    const canRemember = !notes.some(guest)
    let stopped: Run | undefined
    try {
      await tellRun(run, () => {
        if (follow.kind === "read") {
          return prompts.godRead(contents, formatNotes(nextNotes), follow.last, noSaveNow, {
            ...(doneText && { done: doneText }),
            ...(refusedList.length && { refused: refusedList }),
          })
        }
        if (follow.kind === "read-refused") {
          return prompts.godReadRefused(follow.why, formatNotes(nextNotes), noSaveNow, {
            ...(doneText && { done: doneText }),
            ...(refusedList.length && { refused: refusedList }),
            usedUp: follow.usedUp,
          })
        }
        return prompts.godSaveRefused(refusedList, formatNotes(nextNotes), follow.forbidden ? undefined : home.workspaceFolder(afterRead), {
          forbidden: follow.forbidden,
          secret: follow.secret,
          fixable: follow.fixable,
          canRemember,
          ...(doneText && { done: doneText }),
        })
      }, r => {
        if (project(p.id)?.archived) { stopped = r; return }
        setTurn(afterRead, room, { ...r, link: l.link || r.link, told: run.told, turn: res.turn }, nextNotes.map(m => m.id))
      })
      if (stopped) await t3.stop(stopped).catch(() => {})
      return
    } catch (e) {
      if (project(p.id)?.archived) return
      console.error(`The God of ${p.name} could not send follow-up turn:`, e instanceof Error ? e.message : e)
      // Emit any pending refusals so nothing is silently claimed or lost.
      const first = get("message", res.turn.notes[0]!) ?? notes[0]!
      for (let i = 0; i < res.turn.refused.length; i++) {
        const r = res.turn.refused[i]!
        const prefix = r.malformed ? "save-bad" : "save-refused"
        tellChat(`${prefix}-${first.id}-${res.turn.started}-${i + 1}`, afterRead.id, formatRefusedLine(r, room), { room })
      }
      setTurn(afterRead, room, undefined, undefined)
      return
    }
  }

  // After a left-out note or unreadable answer, clear `told` so the next turn sends everything in full again.
  const nextRun: Run = res.left.length ? { ...done, told: undefined, turn: undefined } : { ...done, turn: undefined }
  setTurn(now, room, nextRun, undefined)
  if (res.left.length) miss(now, res.left, res.missWhy ?? "I did not deal with it")
}

function miss(p: Project, notes: Note[], why: string) {
  for (const m of notes) {
    const now = get("message", m.id) as Note | undefined
    if (now?.note !== "open") continue
    const missed = (now.missed ?? 0) + 1
    save("message", { ...now, missed, state: missed >= MISSES ? "failed" : undefined })
    if (missed === MISSES) tellChat(`missed-${m.id}`, p.id, `I could not deal with this message in ${MISSES} tries (${why.slice(0, 200)}): "${m.text.slice(0, 200)}". It stays open on my board. Say it again in other words.`, { room: m.room })
  }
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
): { left: Note[]; turn: RunTurn; follow?: FollowUp; nextNotes: Note[]; missWhy?: string } {
  const turn = cloneTurn(run, notes)
  const allTurnNotes = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  const notePool = allTurnNotes.length ? allTurnNotes : notes
  const byTag = new Map(notePool.map(m => [tag(m.id), m]))
  const noteOf = (x: unknown) => typeof x === "string" ? byTag.get(x.replace(/[^0-9a-f]/gi, "").slice(-6)) : undefined
  const said = list(a.notes, 100).flatMap(x => { const m = noteOf(x?.id); return m ? [{ m, kind: String(x.became), quest: Number(x.quest), why: clean(x.why, 300) }] : [] })
  const wanted = list(a.quests, 10)
  const readTargets = parseReadTargets(a.read)
  const hasSave = hasSaveAttempt(a.save)
  const reply = hide(clean(a.reply, 8_000))
  const hasOpenNow = notes.some(m => (get("message", m.id) ?? m).note === "open")
  const namesNote = said.length > 0 || wanted.some(q => list(q?.notes, 100).some(noteOf))
  // An answer with a save or read (or a final reply/readStopped follow-up) is still applied.
  if (!namesNote && !hasSave && !readTargets.length && !turn.readStopped && (hasOpenNow || !reply)) {
    return { left: notes.filter(m => (get("message", m.id) ?? m).note === "open"), turn, nextNotes: notes }
  }

  const first = notePool[0] ?? notes[0]!
  const closed = new Set<string>(notePool.filter(m => (get("message", m.id) ?? m).note === "done").map(m => m.id))
  const doneNote = (m: Note, kind: NonNullable<Message["became"]>["kind"], q?: Quest, why?: string) => {
    closed.add(m.id)
    const cur = get("message", m.id) as Note | undefined
    if (cur?.note === "done") return
    close(m, kind, q, why)
  }

  // 1. Apply quests at once and guard against duplicates across steps.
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
    const q = existing ?? post(p, { title, goal, words: from.map(m => m.text).filter(Boolean), media: [...new Set(from.flatMap(m => m.media ?? []))], room, by, hero: clean(x.leader, 60).replace(/\s*\(.*$/, "") || undefined, notes: from.map(m => m.id) })
    if (!existing) {
      turn.done.quests = [...(turn.done.quests ?? []), { n: q.n, title: q.title, notes: from.map(m => m.id) }]
    }
    for (const m of from) doneNote(m, "quest", q)
  }

  // 2. Apply steers at once and guard against duplicates across steps.
  const byNumber = (n: number) => all("quest").find(q => q.n === n && q.project === p.id && (!room || q.room === room))
  const steers = list(a.steer, 20).map(x => ({ n: Number(x?.quest), do: String(x?.do), text: clean(x?.text, 4_000) }))
  for (const n of new Set([...steers.map(s => s.n), ...said.filter(s => s.kind === "steer").map(s => s.quest)])) {
    const q = byNumber(n)
    if (!q) continue
    const from = said.filter(s => s.kind === "steer" && s.quest === n && !closed.has(s.m.id)).map(s => s.m)
    const todo = steers.filter(s => s.n === n)
    if (!todo.length) todo.push({ n, do: "add", text: "" })
    let now: Quest = q
    for (const s of todo) {
      const steerText = s.do === "add" ? (from.map(m => m.text).filter(Boolean).join("\n") || s.text) : undefined
      const already = (turn.done.steers ?? []).some(ds =>
        ds.quest === n && ds.do === s.do && (s.do !== "add" || ds.text === steerText)
      )
      if (already) continue
      if (s.do === "pause" || s.do === "resume" || s.do === "stop") {
        act(now, s.do)
        turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: s.do, notes: from.map(m => m.id) }]
      } else if (s.do === "add" && steerText) {
        // The person's exact words travel with the quest, and the God's only when there are none.
        now = add(now, steerText, from.flatMap(m => m.media ?? []))
        turn.done.steers = [...(turn.done.steers ?? []), { quest: n, do: "add", text: steerText, notes: from.map(m => m.id) }]
      }
    }
    for (const m of from) doneNote(m, "steer", now)
  }

  // 3. Apply dropped notes at once.
  for (const s of said) {
    if (closed.has(s.m.id)) continue
    if (s.kind === "dropped" && s.why) doneNote(s.m, "dropped", undefined, s.why)
  }

  // Guests do not teach the God about the owner, do not touch the folder, and do not send it to other workspaces.
  const trusted = !notePool.some(guest)
  const folderReady = home.status().state !== "off"
  const forbiddenWhy = saveForbiddenWhy(room, notePool)

  // 4. Apply good folder saves at once (one refused file never holds back the good files).
  const newlySaved: SavedFile[] = []
  const newlyRefused: RefusedSave[] = []
  const savedTexts: string[] = []
  let replyText = reply
  if (hasSave) {
    if (forbiddenWhy) {
      newlyRefused.push({ path: "", error: forbiddenWhy, forbidden: true })
    } else {
      let saveIdx = 0
      for (const entry of parseGodSaves(a.save)) {
        saveIdx++
        const whoName = `the God of ${p.name}`
        const saveId = `god-${first.id}-${run.started}-${saveIdx}`
        const safePath = looksSecret(entry.filePath) ? "(hidden)" : hide(entry.filePath).slice(0, 120)
        const badPath = !entry.filePath || !home.validWritePath(entry.filePath)

        if (entry.opErr || !entry.op) {
          newlyRefused.push({ path: safePath, error: entry.opErr ?? "Invalid save.", malformed: true, ...(badPath && { badPath: true }) })
          continue
        }
        if (!folderReady) {
          newlyRefused.push({ path: "", error: "the folder is turned off", forbidden: true })
          continue
        }
        const key = saveOpKey(entry.op)
        if ((turn.done.saveKeys ?? []).includes(key)) {
          if (entry.rawFile && entry.rawFile !== entry.filePath && replyText.includes(entry.rawFile)) {
            replyText = replyText.replaceAll(entry.rawFile, entry.filePath)
          }
          if ("text" in entry.op) savedTexts.push(entry.op.text)
          continue
        }

        const res = home.queueSave([entry.op], entry.why, whoName, saveId)
        if (!res.ok) {
          newlyRefused.push({
            path: safePath,
            error: hide(res.error),
            ...(res.secret && { secret: true }),
            ...(!res.secret && badPath && { badPath: true }),
          })
          continue
        }
        if (entry.rawFile && entry.rawFile !== entry.filePath && replyText.includes(entry.rawFile)) {
          replyText = replyText.replaceAll(entry.rawFile, entry.filePath)
        }
        const sf: SavedFile = { path: entry.filePath, id: res.id }
        newlySaved.push(sf)
        turn.done.saved = [...(turn.done.saved ?? []), sf]
        turn.done.saveKeys = [...(turn.done.saveKeys ?? []), key]
        if ("text" in entry.op) savedTexts.push(entry.op.text)
      }
    }
  }

  // Resolve earlier fixable refusals against files genuinely saved on THIS step (no goodPaths needed).
  if (turn.refused.length && newlySaved.length) {
    const avail = newlySaved.map(s => s.path)
    const afterExact: RefusedSave[] = []
    for (const r of turn.refused) {
      if (!r.forbidden && !r.secret && !r.badPath && r.path) {
        const idx = avail.indexOf(r.path)
        if (idx >= 0) { avail.splice(idx, 1); continue }
      }
      afterExact.push(r)
    }
    const kept: RefusedSave[] = []
    for (const r of afterExact) {
      if (!r.forbidden && !r.secret && r.badPath && avail.length) {
        avail.shift()
        continue
      }
      kept.push(r)
    }
    turn.refused = kept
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
      const existing = all("habit").filter(h => h.project === p.id)
      if (existing.some(h => sayWhen(h.when) === whenLabel && (h.text.toLowerCase() === wishText.toLowerCase() || alike(h.text, wishText)))) continue
      if (existing.length >= MAX_HABITS) {
        tellChat(`habit-limit-${first.id}-${idx}`, p.id, `This workspace already has ${MAX_HABITS} routines. Remove one in settings before adding another.`)
        continue
      }
      setHabit({ project: p.id, text: wishText, tz, when: parsed.when, on: true }, ownerId)
      turn.done.routines = [...(turn.done.routines ?? []), `${whenLabel}: ${wishText}`]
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
    wish(other, { text, by: p.id, hops })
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
    } else if (turn.readStopped && !reply && !newlySaved.length && !wanted.length && !steers.length) {
      readFailedWhy = turn.readStopped
    } else if (newlyRefused.length > 0 && turn.saveRetries < MAX_SAVE_RETRIES) {
      turn.saveRetries += 1
      const allForbidden = newlyRefused.every(r => r.forbidden)
      const hasSecret = newlyRefused.some(r => r.secret)
      const hasFixable = !allForbidden && newlyRefused.some(r => !r.secret && !r.forbidden)
      follow = { kind: "save-refused", forbidden: allForbidden, secret: hasSecret, fixable: hasFixable }
    }
  }

  if (follow) {
    // Hold back "answer" closure, in-between replies, and Not saved lines until the last turn.
    // Good saves already queued start pushing immediately.
    if (newlySaved.length) home.homeTick()
    const openAfter = notes.filter(m => !closed.has(m.id))
    const nextNotes = openAfter.length ? openAfter : notes
    return { left: openAfter, turn, follow, nextNotes }
  }

  // 9. Final turn: close "answer" notes, emit final reply, Not saved lines, read failure notice, and answer back.
  for (const s of said) {
    if (closed.has(s.m.id)) continue
    if (s.kind === "answer" && (reply || (turn.done.saved?.length ?? 0) > 0 || turn.refused.length > 0 || !!readFailedWhy)) {
      doneNote(s.m, "answer")
    }
  }

  const fromPerson = notePool.some(m => !otherGodNote(m))
  const asks = !fromPerson ? false : typeof a.asks === "boolean" ? a.asks : undefined
  const allSaved = turn.done.saved ?? []
  const newlySavedIds = new Set(newlySaved.map(s => s.id))
  const savedWithState = allSaved.map(s => newlySavedIds.has(s.id) ? s : { ...s, ...home.saveState(s.id) })

  // A reply must never claim a save that did not happen, nor stand as an in-between "opening file..." reply.
  const finalReply = readFailedWhy
    ? (allSaved.length ? `Saved in ${allSaved.map(s => s.path).join(", ")}.` : "")
    : newlyRefused.length > 0
      ? (allSaved.length ? `Saved in ${allSaved.map(s => s.path).join(", ")}.` : "")
      : replyText

  if (finalReply || savedWithState.length) {
    save("message", {
      id: `reply-${first.id}-${turn.started}`,
      project: p.id,
      room,
      from: "god",
      text: finalReply,
      ...(asks !== undefined && { asks }),
      ...(savedWithState.length && !room && { saved: savedWithState }),
      at: Date.now(),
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
    ...(readFailedWhy && { missWhy: noReadNow ? "I asked to read the folder when this turn may not read it" : "I asked to read too many times without dealing with it" }),
  }
}
