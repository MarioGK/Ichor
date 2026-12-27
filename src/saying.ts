/**
 * What a God says while it is still writing, for everybody who may see the finished message, at the same time.
 * Nothing of it is stored. The God answers with a JSON block: only its "reply" is shown, with keys hidden, also one
 * that is only half written. When the turn is over the pieces go away, and the real message stands in their place.
 */
import type { Me } from "./auth.ts"
import { isOwnerNote } from "./decide.ts"
import { aloud, onSaying, type Saying } from "./hear.ts"
import { ownerOnlyMessage } from "./member.ts"
import { checkQuestChat, view } from "./shared.ts"
import { hide } from "./secret.ts"
import { all, get, listen } from "./store.ts"
import type { Message, Project, Run } from "./types.ts"

/** The God's message is cut there too. */
const MOST = 8_000

/** The value of "reply" in an answer that may end anywhere. `whole` is true when its last quote has been written. */
export function reply(answer: string): { text: string; whole: boolean } | undefined {
  const starts = [...answer.matchAll(/^[ \t]*```(?:json)?[ \t]*\r?\n\s*(?=\{)/gim)]
  const last = starts.at(-1)
  const from = last ? last.index + last[0].length : /^\s*\{/.test(answer) ? answer.indexOf("{") : -1
  if (from < 0) return
  let i = from + 1
  const end = answer.length
  /** From an opening quote to the place after the closing one, or -1 when it is not there yet. */
  const string = (at: number) => {
    for (let j = at + 1; j < end; j++) {
      if (answer[j] === "\\") j++
      else if (answer[j] === '"') return j + 1
    }
    return -1
  }
  while (i < end) {
    while (i < end && /[\s,]/.test(answer[i]!)) i++
    if (answer[i] !== '"') return
    const after = string(i)
    if (after < 0) return
    const name = answer.slice(i + 1, after - 1)
    i = after
    while (i < end && /[\s:]/.test(answer[i]!)) i++
    if (i >= end) return
    if (name === "reply") {
      if (answer[i] !== '"') return
      const close = string(i)
      let raw = close < 0 ? answer.slice(i + 1) : answer.slice(i + 1, close - 1)
      // A sign that is only half there, such as \ or \u00, waits for the rest.
      if (close < 0) raw = raw.replace(/(?<!\\)((?:\\\\)*)\\(?:u[0-9a-f]{0,3})?$/i, "$1")
      try {
        const text = JSON.parse(`"${raw.replace(/[\u0000-\u001f]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`) as string
        return { text: close < 0 ? text.replace(/[\ud800-\udbff]$/, "") : text, whole: close > 0 }
      } catch { return }
    }
    // Over any other value, which is not for people.
    let depth = 0
    for (; i < end; i++) {
      const c = answer[i]!
      if (c === '"') { const past = string(i); if (past < 0) return; i = past - 1 }
      else if (c === "{" || c === "[") depth++
      else if (c === "}" || c === "]") { if (depth-- === 0) return }
      else if (c === "," && depth === 0) break
    }
  }
}

/** What may be shown now. The last word waits until it is whole, because a key is only known as one when it is. */
export function shown(answer: string): string {
  const r = reply(answer)
  if (!r) return ""
  return hide((r.whole ? r.text : r.text.replace(/\S+$/, "")).trim()).trim().slice(0, MOST)
}

type Turn = { key: string; server: string; thread: string; started: number; seen?: number; project: string; other?: string; chat?: Message; text: string }
const turns = new Map<string, Turn>()
type Listener = { me: Me; send(text: string): void; told: Map<string, string> }
const listeners = new Set<Listener>()

function chatNote(m: Message, project: string) {
  return m.project === project && m.questChat && m.ownerOnly && m.note === "open" && m.by && isOwnerNote(m)
    && !m.other && !m.about && !m.todoOnly && !m.todos && !m.notice && !m.question
}

/** Recheck the original author, session and quest for each delta and reconnect. */
function mayHear(me: Me, t: Turn) {
  if (!t.chat) return true
  const m = get("message", t.chat.id)
  if (!m || m.by !== t.chat.by || m.by !== me.id || m.questChat !== t.chat.questChat || !chatNote(m, t.project)) return false
  try { checkQuestChat(me, t.project, m.questChat); return true } catch { return false }
}

function tell(l: Listener, t: Turn) {
  const old = l.told.get(t.key)
  // The same rule as for the finished message, asked each time: whoever is taken out gets nothing more.
  const questChat = t.chat?.questChat
  const m = t.text && mayHear(l.me, t) ? view(l.me, "message", { id: t.key, project: t.project, other: t.other, questChat, ownerOnly: !!questChat, from: "god", text: t.text, at: t.started } as Message) : undefined
  if (!m?.text) { if (old !== undefined) quiet(l, t); return }
  if (m.text === old) return
  let from = 0
  if (old) while (from < old.length && old[from] === m.text[from]) from++
  l.told.set(t.key, m.text)
  l.send(JSON.stringify({ saying: { key: t.key, project: t.project, questChat, at: t.started, from, text: m.text.slice(from) } }))
}
function quiet(l: Listener, t: Turn) {
  if (l.told.delete(t.key)) l.send(JSON.stringify({ saying: { key: t.key, questChat: t.chat?.questChat, end: true } }))
}
const each = (f: (l: Listener) => void) => { for (const l of listeners) try { f(l) } catch (e) { console.error("A page missed what a God says", e) } }

function over(t: Turn) {
  turns.delete(t.thread)
  aloud(t, false)
  each(l => quiet(l, t))
}

/** The turns of a God that may be shown now: not a turn that only wakes it for a stuck quest, and not one between two steps. */
function open(p: Project): Turn[] {
  if (p.archived) return []
  const notes = p.reading?.map(id => get("message", id)) ?? []
  // Only a single direct quest chat has a known private recipient. A routine
  // reply could be a private notice until the complete JSON is available.
  const chat = notes.length === 1 && notes[0] && chatNote(notes[0], p.id) ? notes[0] : undefined
  if (!chat && notes.some(m => !m || m.project !== p.id || m.questChat !== undefined || m.wake || m.habit || ownerOnlyMessage(m))) return []
  // What comes of the words of another God is only for who belongs to that one too, like the finished message.
  const other = notes.find(m => m?.other)?.other
  const runs: [string, Run | undefined][] = [["god", p.god], ["members", p.memberGod]]
  return runs.flatMap(([name, r]) => {
    if (!r || r.ended || r.turn?.pending || (chat && name !== "god")) return []
    if (r.told && r.told.questChat !== chat?.questChat) return []
    return [{ key: `${p.id}-${name}-${r.started}`, server: r.server, thread: r.thread, started: r.started, seen: r.seenCount, project: p.id, other, chat, text: "" }]
  })
}
function follow(p: Project) {
  const now = new Map(open(p).map(t => [t.thread, t]))
  for (const t of [...turns.values()]) if (t.project === p.id) {
    const next = now.get(t.thread)
    if (next?.key !== t.key) over(t)
    else if (next.chat?.id !== t.chat?.id || next.chat?.questChat !== t.chat?.questChat || next.chat?.by !== t.chat?.by) {
      // Unsubscribe, but keep the turn reserved so a changed recipient cannot claim its next words.
      aloud(t, false)
      t.text = ""
    }
  }
  for (const t of now.values()) if (!turns.has(t.thread)) { turns.set(t.thread, t); aloud(t, true) }
}

function said(s: Saying) {
  const t = turns.get(s.thread)
  // The answer of the turn before is no news.
  if (!t || (t.seen !== undefined && s.runs <= t.seen)) return
  const text = shown(s.text)
  if (text === t.text) return
  t.text = text
  each(l => tell(l, t))
}

/** Begins to follow every God. */
export function listenToGods() {
  onSaying(said)
  listen(c => {
    if (c.kind === "project") {
      if ("doc" in c) { follow(c.doc); for (const t of turns.values()) if (t.project === c.doc.id) each(l => tell(l, t)) }
      else for (const t of [...turns.values()]) if (t.project === c.gone) over(t)
    }
  })
  for (const p of all("project")) follow(p)
}

/** A page joins: it gets what is being said now, and then each new piece. */
export function hearGods(me: Me, send: (text: string) => void) {
  const l: Listener = { me, send, told: new Map() }
  listeners.add(l)
  for (const t of turns.values()) tell(l, t)
  return () => { listeners.delete(l) }
}
