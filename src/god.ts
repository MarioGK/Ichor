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
import { all, get, newId, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { AbilityKey, Message, Project, Quest, Run, RunTold, SavedFile } from "./types.ts"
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

const normText = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const hasWord = (haystack: string, word: string) => {
  const w = normText(word).trim()
  return w.length >= 2 && new RegExp(`(?<![a-z0-9])${escapeRe(w)}(?![a-z0-9])`).test(haystack)
}
const STOP_WORDS = new Set(["the", "for", "and", "with", "from", "into", "onto", "that", "this", "are", "was", "were", "has", "have", "had", "not", "but", "you", "your", "all", "can", "our", "per", "one", "two", "add", "show", "fix", "use", "new"])
const titleWords = (title: string) =>
  normText(title).split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !STOP_WORDS.has(w))

const STEER_RE = /\b(quest|quests|missao|missoes|aufgabe|aufgaben|tarea|stop|stopp|pause|pausar|pausier|resume|retom|unpause|cancel|cancelar|abbrech|abort|hold|drop|skip|delay|postpone|instead|actually|change|update|modify|also|too|as well|add to|include|pare|parar|continua|continuar|mudar|muda|alterar|altera|tambem|tambien|auch|aender|wait|never\s*mind|scratch that|forget that|it|that|this|them|isso|esse|essa|disso|ele|ela|das|es)\b/
const LEADER_RE = /\b(leader|leaders|lider|lideres|anfuhrer|assign\s+to|give\s+(?:this|it|that)\s+to|hand\s+(?:this|it|that)\s+to|pass\s+(?:this|it|that)\s+to)\b/
const TELL_RE = /\b(other\s+god|another\s+god|god\s+of|other\s+workspace|another\s+workspace|outro\s+deus|deus\s+de|anderer?\s+gott)\b/
const ROUTINE_RE = /\b(every|each|daily|weekly|hourly|monthly|weekdays?|weekends?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|routine|routines|habit|schedule|scheduled|recurring|repeat|repeats|repeating|periodically|cron|todos?\s+os?\s+dias?|toda[s]?\s+(?:a[s]?\s+)?(?:semana|segunda|terca|quarta|quinta|sexta|sabado|domingo)|a\s+cada|rotina|agend|recorrent|jeden|jede[sr]?|taglich|wochentlich|stundlich|cada\s+dia|semanal|diaria)\b/
const REMEMBER_RE = /\b(remember|don'?t\s+forget|do\s+not\s+forget|keep\s+in\s+mind|bear\s+in\s+mind|for\s+future|future\s+reference|going\s+forward|from\s+now\s+on|fyi|note\s+that|take\s+note|just\s+so\s+you\s+know|good\s+to\s+know|good\s+to\s+remember|always|never|rule|policy|convention|constraint|fact|memory|lembr|nao\s+esquec|guarda|anot|de\s+agora\s+em\s+diante|saiba\s+que|sempre|nunca|regra|merk|vergiss\s+nicht|immer|nie|regel|recuerd|no\s+olvid)\b/
const FOLDER_SAVE_RE = /\b(remember\s+how|how\s+we\s+do|how\s+to|save|record|write\s+down|document|skill|skills|instruction|instructions|folder|playbook|checklist|runbook|workflow|process|procedure|guide|steps|convention|style|format|template|when\s+you\s+(?:answer|reply)|from\s+now\s+on|lembr[ae]?\s+como|como\s+(?:a\s+gente\s+|nos\s+)?faz|instruc|habilidad|pasta|salva|anleitung|wie\s+wir|speicher)\b/
const FOLDER_READ_RE = /\b(read(?:ing)?|look\s+up|what\s+did|what\s+was|last\s+plan|past\s+quest|previous\s+quest|earlier\s+quest|plans?|history|archived|delivered|skills?\/|god\/|plans\/)\b/

/** `halls` are the God's threads of the rooms, so that nothing of the owner's chat is in a thread that guests read. */
type Kept = Project & { halls?: Record<string, Run> }
/** `back` is the answer of another God, which is not answered to it again. */
type Note = Message & { back?: boolean }

const project = (id: string) => get("project", id) as Kept | undefined
/** The short name of a note, which the God says back. */
const tag = (id: string) => id.slice(-6)
const guest = (m: Message) => !!m.by && get("user", m.by)?.role === "guest"
const otherGodNote = (m: Note) => !!(m.by && project(m.by)) || !!m.back
const inOrder = (a: Message, b: Message) => a.at - b.at || a.id.localeCompare(b.id)
const shortHash = (s: string) => Bun.hash(s).toString(36)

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
  const list = [...open.slice(0, 30), ...mine.filter(ended).slice(0, 6)]
    .map(q => {
      const why = oneLine(q.why)
      const detail = q.state === "asking" ? oneLine(q.plan?.summary)
        : ["push?", "going", "delivered"].includes(q.state) ? oneLine(q.built) : ""
      return { n: String(q.n), line: `${q.n}. ${q.title}: ${q.state}${why ? ` (${why})` : ""}${detail ? ` — ${detail}` : ""}` }
    })
  return { hasOpen, open, list }
}

const chatOf = (p: Project, room: string | undefined, notes: Note[]) => all("message")
  .filter(m => (room ? m.room === room : m.project === p.id && !m.room) && !notes.some(n => n.id === m.id))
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

  // Send each ability only when both state allows it and this turn's notes need it (at most once per thread).
  const trusted = !notes.some(guest)
  const noteText = normText(notes.map(m => m.text).join("\n"))
  const possible: AbilityKey[] = []
  if (qInfo.hasOpen && (
    STEER_RE.test(noteText)
    || qInfo.open.some(q => hasWord(noteText, String(q.n)) || titleWords(q.title).some(w => hasWord(noteText, w)))
  )) {
    possible.push("steer")
  }
  if (activeLeaders.length > 0 && (
    LEADER_RE.test(noteText)
    || activeLeaders.some(l => hasWord(noteText, l.name))
  )) {
    possible.push("leader")
  }
  const godNames = Object.values(godMap)
  if (godNames.length > 0 && (
    TELL_RE.test(noteText)
    || godNames.some(name => hasWord(noteText, name))
  )) {
    possible.push("tell")
  }
  if (!inRoom && !notes.some(m => !!m.habit) && (
    ROUTINE_RE.test(noteText)
    || notes.some(m => !!readWhen(m.text))
  )) {
    possible.push("routines")
  }
  if (trusted && REMEMBER_RE.test(noteText)) {
    possible.push("remember")
  }
  if (folderOn && (
    FOLDER_SAVE_RE.test(noteText)
    || FOLDER_READ_RE.test(noteText)
    || folder.skills.some(s => hasWord(noteText, s.name) || hasWord(noteText, s.name.replaceAll("-", " ")))
    || (instructions.includes("…(cut; read ") && notes.some(m => m.text.includes("?")))
  )) {
    possible.push("folder")
  }
  if (inRoom) {
    possible.push("room")
  }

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
  // All open notes of one place, the ones given up too: a later turn may well understand them.
  let size = 0
  const notes = [first, ...open.filter(m => m.room === room && m !== first)].filter(m => (size += Math.min(8_000, m.text.length) + 100) < NOTES_CHARS).sort(inOrder)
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
        setTurn(p, room, { ...r, told: nextTold, reads: undefined, saveRetries: undefined }, ids)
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
    setTurn(p, room, { ...run, told: built.told, reads: undefined, saveRetries: undefined }, ids)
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

function parseGodSaves(raw: unknown): ParsedSave[] {
  const out: ParsedSave[] = []
  for (const x of list(raw, 10)) {
    if (!x || typeof x !== "object" || Array.isArray(x)) continue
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
  return out
}

function checkGodSaves(p: Project, raw: unknown): { path: string; error: string; secret?: boolean }[] {
  const whoName = `the God of ${p.name}`
  const refusals: { path: string; error: string; secret?: boolean }[] = []
  for (const entry of parseGodSaves(raw)) {
    const safePath = looksSecret(entry.filePath) ? "(hidden)" : hide(entry.filePath).slice(0, 120)
    if (entry.opErr || !entry.op) {
      refusals.push({ path: safePath, error: entry.opErr ?? "Invalid save." })
      continue
    }
    const res = home.checkSave([entry.op], entry.why, whoName)
    if (!res.ok) refusals.push({ path: safePath, error: hide(res.error), ...(res.secret && { secret: true }) })
  }
  return refusals
}

async function reading(p: Kept) {
  if (p.archived) return
  const notes = (p.reading ?? []).map(id => get("message", id)).filter((m): m is Note => !!m && m.note === "open")
  if (!notes.length) return void save("project", { ...p, reading: undefined })
  const room = notes[0]!.room
  const run = (room ? p.halls?.[room] : p.god) as KeptRun | undefined
  if (!run || run.ended) return void save("project", { ...p, reading: undefined })
  const l = await patient(run)
  const now = project(p.id)
  const same = now && (room ? now.halls?.[room] : now.god)
  if (!now || now.archived || same?.thread !== run.thread || same.started !== run.started) return
  const done: Run = { ...run, link: l.link, ended: Date.now() }
  if (l.state === "busy") {
    if (Date.now() - run.started > TURN_MS) {
      void t3.stop(run).catch(() => {})
      setTurn(now, room, undefined, undefined)
      return miss(now, notes, "the turn took too long")
    }
    if (l.link && l.link !== run.link) setTurn(now, room, { ...run, link: l.link }, now.reading)
    return
  }
  // A model with nothing left and a server that is gone are not the fault of the notes.
  if (limitHit(l)) { spent(run.model); return setTurn(now, room, { ...done, told: undefined, reads: undefined, saveRetries: undefined }, undefined) }
  if (l.lost) { waits(now, notes[0]!, l.why ?? "The server is gone."); return setTurn(now, room, undefined, undefined) }
  const a = l.state === "done" ? t3.answer<Answer>(l.text) : undefined

  // Before applying, if a non-secret folder save would be refused, give the refusal back to the God once so it can fix it or reply honestly.
  const maySaveNow = !room && !notes.some(guest) && !notes.some(otherGodNote) && !notes.some(m => !!m.habit)
  if (a && maySaveNow && home.status().state !== "off" && list(a.save, 10).length > 0) {
    const refusals = checkGodSaves(now, a.save)
    if (refusals.length > 0 && !refusals.some(r => r.secret)) {
      const saveKey = notes.map(m => m.id).sort().join(",")
      const prevRetries = run.saveRetries?.key === saveKey ? run.saveRetries.count : 0
      if (prevRetries < MAX_SAVE_RETRIES) {
        const nextRetries = prevRetries + 1
        let stopped: Run | undefined
        try {
          await tellRun(run, () => prompts.godSaveRefused(refusals, formatNotes(notes), home.workspaceFolder(now)), r => {
            if (project(p.id)?.archived) { stopped = r; return }
            setTurn(now, room, { ...r, link: l.link || r.link, told: run.told, reads: run.reads, saveRetries: { key: saveKey, count: nextRetries } }, notes.map(m => m.id))
          })
          if (stopped) await t3.stop(stopped).catch(() => {})
          return
        } catch (e) {
          if (project(p.id)?.archived) return
          console.error(`The God of ${p.name} could not retry refused save:`, e instanceof Error ? e.message : e)
          // Fall through to apply() so refusal notices are still reported cleanly.
        }
      }
    }
  }

  const left = a ? apply(now, room, notes, a, run) : notes

  // Folder read follow-up turn: only in the owner's own chat, from a trusted non-God note, max 2 turns per note set.
  const mayRead = !room && !notes.some(guest) && !notes.some(otherGodNote)
  const readTargets = a && left.length && mayRead && home.status().state !== "off" ? parseReadTargets(a.read) : []
  if (readTargets.length) {
    const readKey = left.map(m => m.id).sort().join(",")
    const prevCount = run.reads?.key === readKey ? run.reads.count : 0
    if (prevCount < MAX_READ_TURNS) {
      const nextCount = prevCount + 1
      const contents = await home.readForGod(readTargets, prompts.READ_LIMIT)
      const afterRead = project(p.id)
      const stillSame = afterRead && (room ? afterRead.halls?.[room] : afterRead.god)
      if (!afterRead || afterRead.archived || stillSame?.thread !== run.thread || stillSame.started !== run.started) return
      let stopped: Run | undefined
      try {
        await tellRun(run, () => prompts.godRead(contents, formatNotes(left), nextCount >= MAX_READ_TURNS), r => {
          if (project(p.id)?.archived) { stopped = r; return }
          setTurn(afterRead, room, { ...r, link: l.link || r.link, told: run.told, reads: { key: readKey, count: nextCount }, saveRetries: run.saveRetries }, left.map(m => m.id))
        })
        if (stopped) await t3.stop(stopped).catch(() => {})
        return
      } catch (e) {
        if (project(p.id)?.archived) return
        console.error(`The God of ${p.name} could not receive folder contents:`, e instanceof Error ? e.message : e)
        setTurn(afterRead, room, undefined, undefined)
        return
      }
    }
    // More than two read turns for the same notes becomes an ordinary miss and forces full resend next turn.
    setTurn(now, room, { ...done, told: undefined, reads: undefined, saveRetries: undefined }, undefined)
    return miss(now, left, "I asked to read too many times without dealing with it")
  }

  // After an unreadable answer or a left-out note, clear `told` so the next turn sends everything in full again.
  const nextRun: Run = left.length ? { ...done, told: undefined, reads: undefined, saveRetries: undefined } : { ...done, reads: undefined, saveRetries: undefined }
  setTurn(now, room, nextRun, undefined)
  if (left.length) miss(now, left, a ? "I did not deal with it" : l.why ?? "my answer could not be read")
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
  const byTag = new Map(notes.map(m => [tag(m.id), m]))
  const noteOf = (x: unknown) => typeof x === "string" ? byTag.get(x.replace(/[^0-9a-f]/gi, "").slice(-6)) : undefined
  const said = list(a.notes, 100).flatMap(x => { const m = noteOf(x?.id); return m ? [{ m, kind: String(x.became), quest: Number(x.quest), why: clean(x.why, 300) }] : [] })
  const wanted = list(a.quests, 10)
  // An answer that names none of these notes is not the answer to them.
  if (!said.length && !wanted.some(q => list(q?.notes, 100).some(noteOf))) return notes

  const closed = new Set<string>()
  const done = (m: Note, kind: NonNullable<Message["became"]>["kind"], q?: Quest, why?: string) => { closed.add(m.id); close(m, kind, q, why) }
  const reply = clean(a.reply, 8_000)

  const claimed = new Set(wanted.flatMap(x => list(x?.notes, 100).flatMap(id => noteOf(id)?.id ?? [])))
  for (const x of wanted) {
    const title = clean(x?.title, 120), goal = clean(x?.goal, 6_000)
    let from = [...new Set(list(x?.notes, 100).flatMap(id => noteOf(id) ?? []))]
    // It did not say which notes: then those that it calls a quest and that no other quest has.
    if (!from.length) from = notes.length === 1 ? notes : said.filter(s => s.kind === "quest" && !claimed.has(s.m.id)).map(s => s.m)
    if (!title || !goal || !from.length) continue
    for (const m of from) claimed.add(m.id)
    const by = from.find(m => m.by)?.by
    const q = all("quest").find(q => q.project === p.id && q.title === title && (q as Quest & { notes?: string[] }).notes?.some(id => from.some(m => m.id === id)))
      ?? post(p, { title, goal, words: from.map(m => m.text).filter(Boolean), media: [...new Set(from.flatMap(m => m.media ?? []))], room, by, hero: clean(x.leader, 60).replace(/\s*\(.*$/, "") || undefined, notes: from.map(m => m.id) })
    for (const m of from) done(m, "quest", q)
  }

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
      if (s.do === "pause" || s.do === "resume" || s.do === "stop") act(now, s.do)
      // The person's exact words travel with the quest, and the God's only when there are none.
      else if (s.do === "add") { const text = from.map(m => m.text).filter(Boolean).join("\n") || s.text; if (text) now = add(now, text, from.flatMap(m => m.media ?? [])) }
    }
    for (const m of from) done(m, "steer", now)
  }

  for (const s of said) {
    if (closed.has(s.m.id)) continue
    if (s.kind === "answer" && reply) done(s.m, "answer")
    else if (s.kind === "dropped" && s.why) done(s.m, "dropped", undefined, s.why)
  }

  const first = notes[0]!
  // Guests do not teach the God about the owner, do not touch the folder, and do not send it to other workspaces.
  const trusted = !notes.some(guest)
  const maySave = !room && trusted && !notes.some(otherGodNote) && !notes.some(m => !!m.habit)

  // Save to the God's own folder (never in rooms, never from guests, other Gods, or routines).
  const savedFiles: SavedFile[] = []
  const savedTexts: string[] = []
  let refusedSaves = 0
  let replyText = reply
  if (maySave) {
    let saveIdx = 0
    for (const entry of parseGodSaves(a.save)) {
      saveIdx++
      const whoName = `the God of ${p.name}`
      const saveId = `god-${first.id}-${run.started}-${saveIdx}`

      if (entry.opErr || !entry.op) {
        refusedSaves++
        const safePath = looksSecret(entry.filePath) ? "(hidden)" : hide(entry.filePath).slice(0, 120)
        tellChat(`save-bad-${first.id}-${run.started}-${saveIdx}`, p.id, `Could not save ${safePath || "file"}: ${entry.opErr}`)
        continue
      }

      const res = home.queueSave([entry.op], entry.why, whoName, saveId)
      if (!res.ok) {
        refusedSaves++
        const safePath = looksSecret(entry.filePath) ? "(hidden)" : hide(entry.filePath).slice(0, 120)
        tellChat(`save-refused-${first.id}-${run.started}-${saveIdx}`, p.id, `Could not save ${safePath || "file"}: ${hide(res.error)}`)
        continue
      }
      if (entry.rawFile && entry.rawFile !== entry.filePath && replyText.includes(entry.rawFile)) {
        replyText = replyText.replaceAll(entry.rawFile, entry.filePath)
      }
      savedFiles.push({ path: entry.filePath, id: res.id })
      if ("text" in entry.op) savedTexts.push(entry.op.text)
    }
  }

  const fromPerson = notes.some(m => !otherGodNote(m))
  const asks = !fromPerson ? false : typeof a.asks === "boolean" ? a.asks : undefined
  // A refused save must never stand beside a reply claiming it was saved.
  const finalReply = refusedSaves > 0
    ? (savedFiles.length ? `Saved in ${savedFiles.map(s => s.path).join(", ")}.` : "")
    : replyText
  if (finalReply || savedFiles.length) {
    save("message", {
      id: `reply-${first.id}-${run.started}`,
      project: p.id,
      room,
      from: "god",
      text: finalReply,
      ...(asks !== undefined && { asks }),
      ...(savedFiles.length && !room && { saved: savedFiles }),
      at: Date.now(),
    })
  }
  // Kick off background push AFTER saving the reply message so Message.saved can be marked pushed cleanly.
  if (savedFiles.length) home.homeTick()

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
      if (i < 0) { memory.push({ id: newId(), text, from: "the owner", at: Date.now() }); changed = true }
      else if (text.length > memory[i]!.text.length) { memory[i] = { ...memory[i]!, text }; changed = true }
    }
    if (changed) save("project", { ...now, memory: memory.slice(-60) })
  }

  // Routines are made only for the owner, outside of rooms, and never from a message that itself came from a routine.
  if (trusted && !room && !notes.some(m => m.habit)) {
    const ownerId = notes.find(m => m.by && !project(m.by))?.by ?? all("user").find(u => u.role === "owner")?.id ?? "owner"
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
      const existing = all("habit").filter(h => h.project === p.id)
      if (existing.some(h => h.text.toLowerCase() === wishText.toLowerCase() && sayWhen(h.when) === sayWhen(parsed.when))) continue
      if (existing.length >= MAX_HABITS) {
        tellChat(`habit-limit-${first.id}-${idx}`, p.id, `This workspace already has ${MAX_HABITS} routines. Remove one in settings before adding another.`)
        continue
      }
      setHabit({ project: p.id, text: wishText, tz, when: parsed.when, on: true }, ownerId)
    }
  }

  const hops = 1 + Math.max(0, ...notes.map(m => m.hops ?? 0))
  if (trusted) for (const x of list(a.tell, 4)) {
    const other = all("project").find(o => o.id !== p.id && !o.archived && o.name.toLowerCase() === clean(x?.god, 100).toLowerCase())
    const text = clean(x?.text, 4_000)
    if (!other || !text) continue
    if (hops > HOPS) { tellChat(`hops-${first.id}-${other.id}`, p.id, `I did not send this to ${other.name} again, so that we do not talk in circles: ${text}`, { room }); continue }
    tellChat(`tell-${first.id}-${other.id}`, p.id, `To ${other.name}: ${text}`, { room })
    wish(other, { text, by: p.id, hops })
  }
  // What another God asked gets one answer back.
  for (const id of new Set(notes.filter(m => closed.has(m.id) && !m.back && m.by).map(m => m.by!))) {
    const asker = project(id)
    if (asker && !asker.archived && reply && hops <= HOPS && !list(a.tell, 4).some(x => clean(x?.god, 100).toLowerCase() === asker.name.toLowerCase())) wish(asker, { text: reply, by: p.id, hops, back: true })
  }

  return notes.filter(m => !closed.has(m.id))
}
