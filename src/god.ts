/**
 * The God of a workspace and its board. Every message of a person is an open note the moment it arrives, and only
 * a turn of the God that says what became of it closes it. Ichor keeps the board, not the model.
 */
import { canRun } from "./catalog.ts"
import { defaultZone, MAX_HABITS, setHabit } from "./habits.ts"
import { alike } from "./leaders.ts"
import { godModelLine, limitHit, noServer, pick, spent } from "./models.ts"
import * as prompts from "./prompts.ts"
import { act, add, bring, clean, list, patient, post, tellChat, tellRun, type KeptRun } from "./quests.ts"
import { hide, looksSecret } from "./secret.ts"
import { allowed, place } from "./servers.ts"
import { line as statusLine, say } from "./status.ts"
import { all, get, newId, remove, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Message, Project, Quest, Run } from "./types.ts"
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
    notes: notes.map(m => `[${tag(m.id)}] ${who(m)}: ${m.text.slice(0, 8_000).replaceAll("\n", "\n    ")}${m.media ? ` (with ${m.media.length} file${m.media.length > 1 ? "s" : ""})` : ""}${m.missed ? " (you left this one out before: deal with it now)" : ""}`),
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

const chatOf = (p: Project, room: string | undefined, notes: Note[]) => all("message")
  .filter(m => (room ? m.room === room : m.project === p.id && !m.room) && !notes.some(n => n.id === m.id))
  .sort(inOrder).slice(-30).map(m => `${who(m)}: ${m.text.slice(0, 1_000)}`)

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

/** Notes one line in the workspace's own chat (never a room) when the God's model changes; keeps only the last before the next message. */
export function godModelChanged(p: Project, prev: string | undefined, next: string | undefined) {
  if (!next || prev === next || p.archived) return
  const lastYou = all("message").filter(m => m.project === p.id && !m.room && m.from === "you").sort(inOrder).at(-1)
  const prefix = `model-${p.id}-${lastYou?.id ?? "0"}-`
  for (const m of all("message")) if (m.project === p.id && !m.room && m.id.startsWith(prefix)) remove("message", m.id)
  tellChat(`${prefix}${newId().slice(-8)}`, p.id, godModelLine(next))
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
  const notes = [first, ...open.filter(m => m.room === room && m !== first)].filter(m => (size += Math.min(8_000, m.text.length) + 100) < NOTES_CHARS).sort(inOrder)
  const ids = notes.map(m => m.id), media = notes.flatMap(m => m.media ?? [])
  const chosen = pick(p, "god")
  if ("wait" in chosen) return waits(p, first, chosen.wait)

  const old = (room ? p.halls?.[room] : p.god) as KeptRun | undefined
  const server = old && get("server", old.server)
  const canStay = !!old && !!server?.on && !!server.load?.online && allowed(p, server) && canRun(server, chosen.model)
  // It goes on in its old thread when that server still answers, else a new one gets the chat.
  if (canStay && old.model === chosen.model) {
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
  const s = canStay && old.model !== chosen.model ? server! : place(p, undefined, sv => canRun(sv, chosen.model))
  if ("full" in s) return void (s.full !== "The servers are being measured." && waits(p, first, s.none ? noServer(chosen.model) : s.full))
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
    if (old && old.server !== run.server) void t3.settle(old).catch(() => {})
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
