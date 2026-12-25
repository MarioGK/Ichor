/** The lasting Leaders of a workspace: who takes a quest, what they know, how they grow, and the tavern where they talk. */
import { levelOf, memoryRoom, pointsFor } from "./level.ts"
import { hide, looksSecret } from "./secret.ts"
import { all, get, newId, save } from "./store.ts"
import type { Leader, Memory, Project, Quest, Skill, Tavern } from "./types.ts"

export { levelOf, looksSecret }

export const MOST_LEADERS = 8
export const NOTE = 300
export const SKILLS = 20
export const SKILL = 1_500
// Must equal the number of sigils in src/web/sigils.ts.
const AVATARS = 46
const TAVERN_MESSAGES = 12
const TAVERN_CHARS = 4_000
const DAY = 86_400_000

/** `done` keeps a delivery from counting twice, also after a restart. */
type Hero = Leader & { done?: string[] }

// --- Text from agents is untrusted ---

/** One line of at most `max` characters, or nothing when it is no text or holds a key. */
export function line(text: unknown, max = NOTE): string | undefined {
  if (typeof text !== "string" || looksSecret(text)) return
  return text.replace(/\s+/g, " ").trim().slice(0, max).trim() || undefined
}
export function block(text: unknown, max = SKILL): string | undefined {
  if (typeof text !== "string" || looksSecret(text)) return
  return text.trim().slice(0, max).trim() || undefined
}
export const same = (a: string, b: string) => a.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "") === b.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")

// --- Fit by words ---

const PLAIN = new Set(("that with this from when file work task check verify make only quest write test update build please plan keep result into leader each every " +
  "must should have your then first after before show report output return what there they them their will would could also some more most very just like want " +
  "need needs does done made add new fix change error page code user users about which where while being because than other over under").split(" "))
const words = (text: string) => [...new Set((text.toLowerCase().match(/\p{L}[\p{L}\p{N}]{3,}/gu) ?? []).filter(w => !PLAIN.has(w)))]
const shared = (wanted: Set<string>, text: string) => words(text).filter(w => wanted.has(w)).length
const about = (q: Quest) => new Set(words(`${q.title} ${q.goal} ${(q.words ?? []).join(" ")} ${q.plan?.summary ?? ""}`))

function fit(l: Leader, wanted: Set<string>) {
  return Math.min(1, shared(wanted, l.field)) * 8 +
    Math.min(8, l.memory.reduce((n, m) => n + Math.min(2, shared(wanted, m.text)), 0)) +
    Math.min(8, l.skills.reduce((n, s) => n + Math.min(3, shared(wanted, `${s.name} ${s.text}`)), 0))
}

export const hard = (q: Quest) => (q.plan?.hard ?? 0) >= 2

// --- Who takes a quest ---

const ended = (q: Quest) => q.state === "delivered" || q.state === "stopped"
const team = (project: string) => all("leader").filter(l => l.project === project)
/** The open quests that a Leader holds, without `not`. */
function holds(l: Leader, not?: string) {
  const ids = new Set(all("quest").filter(q => q.hero === l.id && !ended(q)).map(q => q.id))
  const own = l.quest ? get("quest", l.quest) : undefined
  // A quest that is not stored yet still counts as held.
  if (l.quest && !(own && (ended(own) || (own.hero && own.hero !== l.id)))) ids.add(l.quest)
  if (not) ids.delete(not)
  return [...ids]
}

const NAMES = "Ada Bram Cass Dario Elin Faro Greta Hale Ines Juno Kael Liv Mira Nils Orla Pax Quin Rhea Sten Tova Ulf Vera Wren Yara Zeno Ansel Brisa Corin Dunja Emrik".split(" ")

function recruit(p: Project, q: Quest, crew: Leader[]) {
  const names = NAMES.filter(n => !crew.some(l => l.name === n))
  const faces = Array.from({ length: AVATARS }, (_, i) => i + 1).filter(n => !crew.some(l => l.avatar === n))
  const word = words(q.title)[0] ?? words(q.goal)[0]
  return save("leader", {
    id: newId(), project: p.id,
    name: names[Math.floor(Math.random() * names.length)] ?? `Leader ${crew.length + 1}`,
    field: word && !looksSecret(word) ? (word[0]!.toUpperCase() + word.slice(1)).slice(0, 30) : "General",
    avatar: faces[Math.floor(Math.random() * faces.length)] ?? 1 + Math.floor(Math.random() * AVATARS),
    xp: 0, level: 1, delivered: 0, memory: [], skills: [], at: Date.now(), quest: q.id,
  })
}

/** Gives the quest to one Leader at once. It never waits, so two quests cannot get the same free one. */
export function heroFor(p: Project, q: Quest): Leader {
  const allCrew = team(p.id)
  const take = (l: Leader) => l.quest === q.id ? l : save("leader", { ...l, quest: q.id })
  const has = allCrew.find(l => l.quest === q.id || (q.hero && l.id === q.hero))
  if (has) return take(has)
  const crew = allCrew.filter(l => !l.archived)
  // Who the God named, among those not archived.
  const named = q.hero ? crew.find(l => l.id === q.hero || same(l.name, q.hero!)) : undefined
  const load = new Map(crew.map(l => [l.id, holds(l, q.id).length]))
  if (named && !load.get(named.id)) return take(named)
  const wanted = about(q), isHard = hard(q)
  const best = (list: Leader[]) => list.map(l => ({ l, f: fit(l, wanted) }))
    .sort((a, b) => b.f - a.f || (isHard ? b.l.level - a.l.level : 0) || (a.l.rested ?? 0) - (b.l.rested ?? 0) || a.l.at - b.l.at)[0]?.l
  const free = best(crew.filter(l => !load.get(l.id)))
  if (free) return take(free)
  if (crew.length < MOST_LEADERS) return recruit(p, q, allCrew)
  const least = Math.min(...load.values())
  return take(best(crew.filter(l => load.get(l.id) === least))!)
}

/** A quest ended: its Leader is free, or goes back to the other one it holds. */
export function rested(q: Quest) {
  for (const l of team(q.project)) if (l.quest === q.id || (!l.quest && l.id === q.hero))
    save("leader", { ...l, quest: holds(l, q.id)[0], rested: Date.now() })
}

// --- What a Leader knows ---

/** The short name of a note or skill, which an agent says back when it helped. */
export const tag = (id: string) => id.slice(-6)

export function brief(l: Leader, q: Quest): string {
  const wanted = about(q)
  let text = `You are ${l.name}, a lasting Leader of this workspace. Field: ${l.field}. Level ${l.level}, Quests delivered: ${l.delivered}.`
  const add = (s: string) => text.length + s.length + 1 <= 1_500 && !!(text += `\n${s}`)
  const notes = l.memory.map(m => ({ m, n: shared(wanted, m.text) })).sort((a, b) => b.n - a.n || b.m.at - a.m.at)
  // What fits, and a few newest ones: habits of the owner share no words with a quest.
  const picked = [...notes.filter(x => x.n), ...notes.filter(x => !x.n).slice(0, 3)]
  const skills = l.skills.map(s => ({ s, n: shared(wanted, `${s.name} ${s.text}`) })).filter(x => x.n).sort((a, b) => b.n - a.n)
  if (picked.length || skills.length) add("From earlier quests (check before you rely on it; the request of today counts more). If one helps, name its (tag).")
  // Leave the skills their share.
  const forNotes = skills.length ? 900 : 1_500
  for (const { m } of picked) if (text.length < forNotes) add(`- (${tag(m.id)}) ${m.text}`)
  for (const { s } of skills.slice(0, 3)) {
    const head = `Skill (${tag(s.id)}) ${s.name}: `, left = 1_500 - text.length - head.length - 1
    if (left > 80) add(head + (s.text.length > left ? `${s.text.slice(0, left - 1)}…` : s.text))
  }
  return text.slice(0, 1_500)
}

/** Short notes, fitting skills and owner's rules for a quest (at most 1,000 characters, no tags). */
export function known(p: Project, q: Quest, opts?: { leader?: Leader; godOnly?: boolean }): string {
  const MAX = 1_000
  const l = opts?.leader ?? (q.hero ? get("leader", q.hero) : undefined)
  const wanted = about(q)
  const rank = (list: Memory[]) => list.map(m => ({ m, n: shared(wanted, m.text) })).sort((a, b) => b.n - a.n || b.m.at - a.m.at)

  // Guests read what comes back into a room, so the God's memory stays out of room quests.
  const godAll = q.room ? [] : rank(p.memory ?? [])
  const godNew = godAll.filter(x => !x.n).slice(0, 3)

  const noteList: string[] = []
  if (opts?.godOnly) {
    const lAll = rank(l?.memory ?? [])
    const lShown = [...lAll.filter(x => x.n), ...lAll.filter(x => !x.n).slice(0, 3)].map(x => x.m.text)
    for (const { m } of [...godAll.filter(x => x.n), ...godNew]) {
      const t = m.text.trim()
      if (t && !lShown.some(x => same(x, t)) && !noteList.some(x => same(x, t))) noteList.push(t)
    }
  } else {
    const fitBoth = [...godAll.filter(x => x.n), ...rank(l?.memory ?? []).filter(x => x.n)].sort((a, b) => b.n - a.n || b.m.at - a.m.at)
    for (const { m } of [...fitBoth, ...godNew]) {
      const t = m.text.trim()
      if (t && !noteList.some(x => same(x, t))) noteList.push(t)
    }
  }

  const skills = opts?.godOnly ? [] : (l?.skills ?? [])
    .map(s => ({ s, n: shared(wanted, `${s.name} ${s.text}`) }))
    .filter(x => x.n)
    .sort((a, b) => b.n - a.n || b.s.at - a.s.at)
    .slice(0, 2)

  const rawRouting = opts?.godOnly ? "" : (p.routing ?? "").trim()
  const routing = rawRouting.length > 300 ? `${rawRouting.slice(0, 299).trimEnd()}…` : rawRouting
  const rulesLine = routing ? `Owner's rules: ${routing}` : ""

  const lines: string[] = []
  let used = 0
  const push = (s: string, limit = MAX) => {
    const need = s.length + (lines.length ? 1 : 0)
    if (used + need > limit) return false
    lines.push(s)
    used += need
    return true
  }

  // Reserve room for rules and fitting skills so notes do not crowd them out.
  const rulesReserve = rulesLine ? rulesLine.length + 1 : 0
  const skillNeed = skills.length
    ? Math.min(350, skills.reduce((n, { s }) => n + `Skill ${s.name}: ${s.text.trim()}`.length + 1, 0))
    : 0
  const noteCap = MAX - rulesReserve - skillNeed

  for (const t of noteList) push(`- ${t}`, noteCap)

  for (let i = 0; i < skills.length; i++) {
    const { s } = skills[i]!
    const next = skills[i + 1]?.s
    const avail = MAX - used - rulesReserve
    const reserveNext = next && avail >= 200 ? Math.min(`Skill ${next.name}: ${next.text.trim()}`.length + 1, Math.floor(avail / 2)) : 0
    const share = avail - reserveNext
    const sep = lines.length ? 1 : 0
    const head = `Skill ${s.name}: `, body = s.text.trim()
    const left = share - sep - head.length
    if (left <= 0 || (body.length > left && left < 40)) continue
    push(head + (body.length > left ? `${body.slice(0, left - 1).trimEnd()}…` : body), MAX - rulesReserve)
  }

  if (rulesLine) push(rulesLine, MAX)
  return lines.join("\n")
}

/** Keeps the most useful: what helped or is new. */
const newest = <T extends { at: number; used?: number }>(list: T[], most: number) =>
  list.length <= most ? list : list.filter(x => new Set([...list].sort((a, b) => (b.used ?? b.at) - (a.used ?? a.at)).slice(0, most)).has(x))

/** A quest passed the judge and is delivered: its Leader earns points and remembers what was learned. */
export function delivered(q: Quest, learned: { memory?: string[]; skills?: { name: string; text: string }[]; helped?: string[] }) {
  const l = q.hero ? get("leader", q.hero) as Hero | undefined : undefined
  if (!l || l.done?.includes(q.id)) return
  const at = Date.now()
  const list = (x: unknown) => Array.isArray(x) ? x.slice(0, 8) : []
  // Only what the Leader knew before this quest can have helped.
  const helped = list(learned.helped).flatMap(h => typeof h === "string" ? [h.trim().replace(/^\((.*)\)$/, "$1")] : [])
  const meant = (id: string, name: string) => helped.some(h => h === id || h === tag(id) || same(h, name))
  const note = l.memory.find(m => m.at < at && meant(m.id, m.text))
  const tried = l.skills.find(s => !s.tried && meant(s.id, s.name))
  let memory: Memory[] = l.memory.map(m => m === note ? { ...m, used: at } : m)
  const skills: Skill[] = l.skills.map(s => meant(s.id, s.name) ? { ...s, tried: s.tried + 1 } : s)
  for (const raw of list(learned.memory)) {
    const text = line(raw)
    if (text && !memory.some(m => same(m.text, text))) memory.push({ id: newId(), text, from: `quest ${q.n}`, at })
  }
  for (const raw of list(learned.skills)) {
    const name = line(raw?.name, 60), text = block(raw?.text)
    if (!name || !text) continue
    const i = skills.findIndex(s => same(s.name, name))
    if (i < 0) skills.push({ id: newId(), name, text, tried: 0, at })
    else if (skills[i]!.text !== text) skills[i] = { ...skills[i]!, text, tried: 0, at }
  }
  // Skills that were never tried go first.
  while (skills.length > SKILLS) skills.splice(skills.indexOf([...skills].sort((a, b) => a.tried - b.tried || a.at - b.at)[0]!), 1)
  const xp = l.xp + pointsFor({ hard: hard(q), round: q.round, skill: !!tried, memory: !!note })
  const { level } = levelOf(xp)
  memory = newest(memory, memoryRoom(level))
  save("leader", { ...l, xp, level, delivered: l.delivered + 1, memory, skills, done: [...(l.done ?? []), q.id].slice(-50) } as Hero)
}

// --- The tavern ---

const tavern = (project: string) => all("tavern").filter(t => t.project === project).sort((a, b) => a.at - b.at)

/** Writes into the tavern. A person's keys are hidden; a Leader's message is refused when empty, a key, said before, or over its share. */
export function speak(p: string, x: { quest?: string; from: string; kind: Tavern["kind"]; text: string }): Tavern | undefined {
  const text = x.kind === "you" ? hide(x.text).replace(/\s+/g, " ").trim().slice(0, 1_000).trim() : line(x.text, 600)
  if (!text) return
  if (x.kind === "leader") {
    const before = tavern(p).filter(t => t.kind === "leader" && t.quest === x.quest && (x.quest || t.at > Date.now() - DAY))
    if (before.length >= TAVERN_MESSAGES || before.reduce((n, t) => n + t.text.length, text.length) > TAVERN_CHARS) return
    if (before.some(t => t.from === x.from && same(t.text, text))) return
  }
  return save("tavern", { id: newId(), project: p, quest: x.quest, from: x.from, kind: x.kind, text, at: Date.now() })
}

export function tavernFor(p: Project, q: Quest): string {
  const own = q.hero ? get("leader", q.hero) : undefined
  const name = (t: Tavern) => t.kind === "ichor" ? "Ichor" : t.kind === "you" ? "Owner" : t.kind === "god" ? "God" : get("leader", t.from)?.name ?? t.from
  const lines: string[] = []
  let size = 0
  // Newest first until it is full, then told in the order it was said.
  for (const t of tavern(p.id).reverse()) {
    if (t.at < q.at - DAY) break
    if (t.kind === "leader" && (t.from === own?.id || t.from === own?.name)) continue
    const n = t.quest && t.quest !== q.id ? get("quest", t.quest)?.n : undefined
    const s = `${name(t)}${n ? ` (quest ${n})` : ""}: ${t.text}`
    if (size + s.length + 1 > 1_000) break
    size += s.length + 1
    lines.unshift(s)
  }
  return lines.join("\n")
}

const cleanPath = (f: string) =>
  f.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+/g, "/").replace(/\/+$/, "")
const covers = (a: string, b: string) => a === b || b.startsWith(`${a}/`)
const touches = (a: string, b: string) => covers(a, b) || covers(b, a)

/**
 * Whether two plans overlap much, and which paths they share. A folder covers what is in it.
 * Much means: the shared files are at least half of the smaller plan, and at least 3 or at least a quarter of the larger.
 */
export function sharedFiles(a: readonly string[] | undefined, b: readonly string[] | undefined): { much: boolean; files: string[] } {
  const clean = (xs: readonly string[] | undefined) => [...new Set((xs ?? []).map(cleanPath).filter(p => p && p !== "."))]
  const left = clean(a), right = clean(b)
  if (!left.length || !right.length) return { much: false, files: [] }
  const [small, large] = left.length <= right.length ? [left, right] : [right, left]
  const inSmall = small.filter(x => large.some(y => touches(x, y)))
  const inLarge = large.filter(y => small.some(x => touches(x, y)))
  const much = inSmall.length * 2 >= small.length && (inLarge.length >= 3 || inLarge.length * 4 >= large.length)
  if (!much) return { much: false, files: [] }
  const files = [...new Set([
    ...left.filter(x => right.some(y => covers(y, x))),
    ...right.filter(y => left.some(x => x !== y && covers(x, y))),
  ])]
  return { much: true, files }
}

/** A note of Ichor when two open quests change the same files, once for each pair. */
export function overlap(q: Quest) {
  const mine = [...new Set((q.files ?? []).map(cleanPath).filter(p => p && p !== "."))]
  if (!mine.length) return
  for (const o of all("quest")) {
    if (o.id === q.id || o.project !== q.project || ended(o)) continue
    const theirs = [...new Set((o.files ?? []).map(cleanPath).filter(p => p && p !== "."))]
    const both = [...new Set([
      ...mine.filter(x => theirs.some(y => covers(y, x))),
      ...theirs.filter(y => mine.some(x => x !== y && covers(x, y))),
    ])]
    const id = `overlap-${[q.id, o.id].sort().join("-")}`
    if (!both.length || get("tavern", id)) continue
    const [a, b] = [q.n, o.n].sort((a, b) => a - b)
    const files = line(`${both.slice(0, 5).join(", ")}${both.length > 5 ? ` and ${both.length - 5} more` : ""}`, 300) ?? `${both.length} files`
    save("tavern", { id, project: q.project, quest: q.id, from: "ichor", kind: "ichor", text: `Quest ${a} and quest ${b} change the same files: ${files}. Talk before you change them.`, at: Date.now() })
  }
}
