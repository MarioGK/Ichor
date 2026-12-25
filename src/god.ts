/**
 * The God of a workspace and its board. Every message of a person is an open note the moment it arrives, and only
 * a turn of the God that says what became of it closes it. Ichor keeps the board, not the model.
 */
import { defaultZone, MAX_HABITS, setHabit } from "./habits.ts"
import { alike } from "./leaders.ts"
import { limitHit, pick, spent } from "./models.ts"
import * as prompts from "./prompts.ts"
import { act, add, bring, clean, list, patient, post, tellChat, tellRun, type KeptRun } from "./quests.ts"
import { exact, snippet } from "./reply.ts"
import { hide, looksSecret } from "./secret.ts"
import { allowed, place } from "./servers.ts"
import { line as statusLine, say } from "./status.ts"
import { all, get, newId, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Message, Project, Quest, ReplyRef, Run } from "./types.ts"
import { checkWhen, readWhen, sayWhen } from "./when.ts"

if (process.env.ICHOR_DEV && prompts.GOD.length > 1_200) throw new Error(`The fixed part of the God's prompt has ${prompts.GOD.length} characters, more than 1200.`)

const MISSES = 3
const HOPS = 3
/** A turn of the God is short. One that hangs would hold up every later message. */
const TURN_MS = 20 * 60_000
const NOTES_CHARS = 50_000

/** `halls` are the God's threads of the rooms, so that nothing of the owner's chat is in a thread that guests read. */
type Kept = Project & { halls?: Record<string, Run> }
/** `back` is the answer of another God, which is not answered to it again. */
type Note = Message & { back?: boolean }

const project = (id: string) => get("project", id) as Kept | undefined
/** The short name of a note, which the God says back. */
const tag = (id: string) => id.slice(-6)
const guest = (m: Message) => !!m.by && get("user", m.by)?.role === "guest"
const inOrder = (a: Message, b: Message) => a.at - b.at || a.id.localeCompare(b.id)

export function wish(p: Project, m: { id?: string; text: string; by?: string; room?: string; media?: string[]; re?: ReplyRef; hops?: number; back?: boolean; habit?: string }): Message {
  const old = m.id ? get("message", m.id) : undefined
  if (old) return old
  if (project(p.id)?.archived ?? p.archived) throw new Error("This workspace is archived. Bring it back first.")
  return save("message", { id: m.id ?? newId(), project: p.id, from: "you", text: hide(m.text).trim().slice(0, 20_000), by: m.by, room: m.room, media: m.media?.length ? m.media : undefined, ...(m.re && { re: m.re }), hops: m.hops, back: m.back, habit: m.habit, at: Date.now(), note: "open", missed: 0 } as Note)
}

const openNotes = (p: Project) => all("message").filter(m => m.project === p.id && m.note === "open").sort(inOrder) as Note[]

const close = (m: Note, kind: NonNullable<Message["became"]>["kind"], quest?: Quest, why?: string, linkQuest?: string) =>
  save("message", { ...(get("message", m.id) ?? m), note: "done", state: undefined, became: { kind, quest: quest?.id, why }, quest: quest?.id ?? linkQuest } as Note)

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
const stamp = (at?: number) => at ? `${new Date(at).toISOString().replace("T", " ").slice(0, 16)} UTC` : undefined

function replyOrigin(p: Project, room: string | undefined, re: ReplyRef) {
  const rawMsg = re.message ? get("message", re.message) : undefined
  const origMsg = rawMsg && (room ? rawMsg.room === room : rawMsg.project === p.id && !rawMsg.room) ? rawMsg : undefined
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
          ? [origQuest.title, origQuest.built || origQuest.plan?.summary || origQuest.words?.join("\n")].filter(Boolean).join("\n")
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

function formatNote(p: Project, room: string | undefined, m: Note): string {
  const head = `[${tag(m.id)}] ${who(m)}: ${m.text.slice(0, 8_000).replaceAll("\n", "\n    ")}${m.media ? ` (with ${m.media.length} file${m.media.length > 1 ? "s" : ""})` : ""}${m.missed ? " (you left this one out before: deal with it now)" : ""}`
  if (!m.re) return head
  const o = replyOrigin(p, room, m.re)
  const lines = [head, `    Replying to (quoted, not a new wish) — ${o.who}${o.when ? `, ${o.when}` : ""}:`]
  const quoted = exact(o.rawText)
  if (quoted) lines.push(`    > ${quoted.replaceAll("\n", "\n    > ")}`)
  if (o.fileNames.length) lines.push(`    Quoted files: ${o.fileNames.join(", ")}`)
  if (m.re.quest && (!o.origQuest || o.origQuest.project === p.id)) lines.push("    Steer that quest or answer; a new quest only when they clearly ask for something separate.")
  return lines.join("\n")
}

export function formatNotes(p: Project, room: string | undefined, notes: Note[]): string[] {
  return notes.map(m => formatNote(p, room, m))
}

function quests(p: Project, room?: string) {
  const mine = all("quest").filter(q => q.project === p.id && (!room || q.room === room)).sort((a, b) => b.n - a.n)
  const ended = (q: Quest) => q.state === "delivered" || q.state === "stopped"
  const oneLine = (s?: string) => s?.replace(/\s+/g, " ").trim().slice(0, 200) ?? ""
  const byN = new Map(mine.map(q => [q.n, q.title]))
  const tasks = all("task")
  return [...mine.filter(q => !ended(q)).slice(0, 30), ...mine.filter(ended).slice(0, 6)]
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
      return `${q.n}. ${q.title}: ${q.state} (${status})${detail ? ` — ${detail}` : ""}`
    })
}

function stateOf(p: Project, room: string | undefined, notes: Note[], files: string): prompts.GodState {
  return {
    name: p.name, url: p.url, branch: p.branch,
    notes: formatNotes(p, room, notes),
    quests: quests(p, room),
    // What Ichor knows about the owner stays out of rooms.
    memory: room ? [] : (p.memory ?? []).map(m => m.text),
    routines: room ? [] : all("habit").filter(h => h.project === p.id).map(h => `${sayWhen(h.when)} (${h.tz}${h.on ? "" : ", off"}): ${h.text.slice(0, 200)}`),
    routing: room ? undefined : p.routing,
    leaders: all("leader").filter(l => l.project === p.id && !l.archived).map(l => `${l.name} (${l.field})`),
    gods: all("project").filter(x => x.id !== p.id && !x.archived).map(x => x.name),
    room: room ? get("room", room)?.name ?? "a room" : undefined,
    files: files || undefined,
  }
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

const chatOf = (p: Project, room: string | undefined, notes: Note[]) => all("message")
  .filter(m => (room ? m.room === room : m.project === p.id && !m.room) && !notes.some(n => n.id === m.id))
  .sort(inOrder).slice(-30).map(m => `${who(m)}${reHint(p, room, m)}: ${m.text.slice(0, 1_000)}`)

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

async function starting(p: Kept) {
  if (project(p.id)?.archived) return
  settleNotes(p)
  const open = openNotes(p)
  const first = open.find(m => (m.missed ?? 0) < MISSES && (!m.room || !get("room", m.room)?.archived))
  if (!first) return
  const room = first.room
  // All open notes of one place, the ones given up too: a later turn may well understand them.
  let size = 0
  const notes: Note[] = []
  for (const m of [first, ...open.filter(m => m.room === room && m !== first)]) {
    const len = formatNote(p, room, m).length + 1
    if (notes.length && size + len >= NOTES_CHARS) continue
    size += len
    notes.push(m)
  }
  notes.sort(inOrder)
  const ids = notes.map(m => m.id), media = noteMedia(p, room, notes)
  const chosen = pick(p, "god")
  if ("wait" in chosen) return waits(p, first, chosen.wait)

  const old = (room ? p.halls?.[room] : p.god) as KeptRun | undefined
  const server = old && get("server", old.server)
  // It goes on in its old thread when that server still answers, else a new one gets the chat.
  if (old && server?.on && server.load?.online && allowed(p, server) && old.model === chosen.model) {
    let stopped: Run | undefined
    try {
      await tellRun(old, async () => {
        const cur = project(p.id)
        if (!cur || cur.archived || (room && get("room", room)?.archived)) throw new Archived()
        const files = await bring(server, media)
        const after = project(p.id)
        if (!after || after.archived || (room && get("room", room)?.archived)) throw new Archived()
        return prompts.godOn(stateOf(after, room, notes, files))
      }, r => {
        if (project(p.id)?.archived) { stopped = r; return }
        setTurn(p, room, r, ids)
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
  const files = await bring(s, media)
  const now = project(p.id)
  if (!now || now.archived || (room && get("room", room)?.archived)) return
  const title = room ? `${t3.titles.god(now)} · ${get("room", room)?.name ?? "room"} ${room.slice(-4)}` : t3.titles.god(now)
  try {
    const run = await t3.start(s, now, { title, model: chosen.model, base: `origin/${now.branch}`, branch: `ichor/god-${newId().slice(-6)}`, message: prompts.god(stateOf(now, room, notes, files), chatOf(now, room, notes)) })
    if (project(p.id)?.archived) {
      await t3.stop(run).catch(() => {})
      return
    }
    setTurn(p, room, run, ids)
  } catch (e) {
    if (project(p.id)?.archived) return
    if (/limit|quota/i.test(e instanceof Error ? e.message : "")) spent(chosen.model)
    throw e
  }
}

type Answer = { reply?: unknown; asks?: unknown; notes?: unknown; quests?: unknown; steer?: unknown; remember?: unknown; tell?: unknown; routines?: unknown }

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
  if (limitHit(l)) { spent(run.model); return setTurn(now, room, done, undefined) }
  if (l.lost) { waits(now, notes[0]!, l.why ?? "The server is gone."); return setTurn(now, room, undefined, undefined) }
  const a = l.state === "done" ? t3.answer<Answer>(l.text) : undefined
  const left = a ? apply(now, room, notes, a, run) : notes
  setTurn(now, room, done, undefined)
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
    const kind = String(x.became)
    let qn = Number(x.quest)
    if (kind === "steer" && !byNumber(qn)) {
      const rq = reQuestOf(m)
      if (rq) { qn = rq.n; fallbackQuests.add(rq.n) }
    }
    return [{ m, kind, quest: qn, why: clean(x.why, 300) }]
  })
  const wanted = list(a.quests, 10)
  // An answer that names none of these notes is not the answer to them.
  if (!said.length && !wanted.some(q => list(q?.notes, 100).some(noteOf))) return notes

  const closed = new Set<string>()
  const done = (m: Note, kind: NonNullable<Message["became"]>["kind"], q?: Quest, why?: string, linkQuest?: string) => { closed.add(m.id); close(m, kind, q, why, linkQuest) }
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
      ?? post(p, { title, goal, words: from.map(questWords).filter(Boolean), media: noteMedia(p, room, from), room, by, hero: clean(x.leader, 60).replace(/\s*\(.*$/, "") || undefined, notes: from.map(m => m.id) })
    for (const m of from) done(m, "quest", q)
  }

  const singleFallback = fallbackQuests.size === 1 ? [...fallbackQuests][0] : undefined
  const steers = list(a.steer, 20).map(x => {
    let n = Number(x?.quest)
    if (!byNumber(n) && singleFallback !== undefined) n = singleFallback
    return { n, do: String(x?.do), text: clean(x?.text, 4_000) }
  })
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
      else if (s.do === "add") { const text = from.map(questWords).filter(Boolean).join("\n") || s.text; if (text) now = add(now, text, noteMedia(p, room, from)) }
    }
    for (const m of from) done(m, "steer", now)
  }

  for (const s of said) {
    if (closed.has(s.m.id)) continue
    if (s.kind === "answer" && reply) done(s.m, "answer", undefined, undefined, reQuestOf(s.m)?.id ?? s.m.re?.quest)
    else if (s.kind === "dropped" && s.why) done(s.m, "dropped", undefined, s.why)
  }

  const first = notes[0]!
  const fromPerson = notes.some(m => !(m.by && project(m.by)) && !m.back)
  const asks = !fromPerson ? false : typeof a.asks === "boolean" ? a.asks : undefined
  if (reply) save("message", { id: `reply-${first.id}-${run.started}`, project: p.id, room, from: "god", text: reply, ...(asks !== undefined && { asks }), at: Date.now() })

  // Guests do not teach the God about the owner, and do not send it to other workspaces.
  const trusted = !notes.some(guest)
  if (trusted) {
    const now = project(p.id)!
    const memory = [...(now.memory ?? [])]
    let changed = false
    for (const raw of list(a.remember, 5)) {
      const text = clean(raw, 300)
      if (!text || looksSecret(text)) continue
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
