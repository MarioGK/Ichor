/** The lasting Leaders of a workspace: who takes a quest, what they know, how they grow, and the tavern where they talk. */
import { refreshFounders } from "./city-places.ts"
import { AVATARS, levelOf, memoryRoom, pointsFor } from "./level.ts"
import { hide, looksSecret } from "./secret.ts"
import { all, get, newId, save } from "./store.ts"
import type { Leader, Memory, Project, Quest, Skill, Tavern } from "./types.ts"

export { levelOf, looksSecret }

export const MOST_LEADERS = 8
export const NOTE = 300
export const SKILLS = 20
export const SKILL = 1_500
// Must equal the number of sigils in src/web/sigils.ts.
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

const SMALL = new Set((
  "a an and are as at be been being but by can could did do does for from had has have he her here him his how if in into is it its just " +
  "may me more most my no not of off on only or our out over same she should so some such than that the their them then there these they this " +
  "those to too under up us very was we were what when where which while who why will with would you your"
).split(" "))
const stems = (text: string) => new Set(
  (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(w => w.length >= 2 && !SMALL.has(w))
    .map(w => w.slice(0, 6)),
)
const nums = (text: string) => [...new Set(text.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/\d+(?:\.\d+)?/g) ?? [])].sort().join(",")
const negated = (text: string) => /\b(?:not|never|cannot)\b|\p{L}n['’]t\b/iu.test(text)

/** Concrete technical references (paths, env vars, dotted identifiers) used to guard and anchor long-note matching. */
const refs = (text: string) => new Set(
  (text.match(/(?:\$[A-Z_][A-Z0-9_]*(?:\/[\w.-]+)*|[A-Z][A-Z0-9]*_[A-Z0-9_]+(?:=[\w.-]+)?|(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+|[a-zA-Z_]\w*\.[a-zA-Z_]\w+(?:\.[a-zA-Z_]\w+)*)/g) ?? [])
    .map(x => x.toLowerCase().replace(/[.,;:!?)]+$/, ""))
    .filter(Boolean),
)
const refMatches = (r: string, other: Set<string>) =>
  other.has(r) || [...other].some(x => x.endsWith(`/${r}`) || r.endsWith(`/${x}`))

/** Whether two notes say essentially the same thing in other words. */
export function alike(a: string, b: string): boolean {
  if (same(a, b)) return true
  if (nums(a) !== nums(b) || negated(a) !== negated(b)) return false
  const RA = refs(a), RB = refs(b)
  let rHit = 0
  for (const r of RA) if (refMatches(r, RB)) rHit++
  if (RA.size > 0 && RB.size > 0 && rHit === 0) return false
  const pathsA = [...RA].filter(x => x.includes("/"))
  const pathsB = [...RB].filter(x => x.includes("/"))
  if (pathsA.some(x => !refMatches(x, RB)) && pathsB.some(x => !refMatches(x, RA))) return false
  const A = stems(a), B = stems(b)
  const min = Math.min(A.size, B.size)
  if (!min) return false
  let hit = 0
  for (const w of A) if (B.has(w)) hit++
  const union = A.size + B.size - hit
  if (min >= 2 && hit === union) return true
  // Reject minimal symmetric word substitutions (e.g. "quest page" vs "history page" in an otherwise identical note).
  const onlyA = A.size - hit, onlyB = B.size - hit
  if (onlyA >= 1 && onlyB >= 1 && onlyA === onlyB && onlyA <= 2) return false
  return (hit >= 3 && hit * 4 >= union * 3)
    || (hit >= 8 && hit * 3 >= union * 2 && hit * 4 >= min * 3)
    || (rHit >= 3 && hit >= 10 && hit * 2 >= min && hit * 3 >= union)
}

export function saveLeaderEdit(previous: Leader, next: Leader): Leader {
  const saved = save("leader", next)
  if (previous.field !== saved.field) {
    const project = get("project", saved.project)
    if (project?.places) {
      const places = refreshFounders(project, all("leader"))
      if (places !== project.places) save("project", { ...project, places })
    }
  }
  return saved
}

/** Updates a Leader's field from its plan, unless the owner named it or the text is unusable. */
export function setField(id: string, raw: unknown): Leader | undefined {
  const l = get("leader", id)
  if (!l || l.named === "owner" || typeof raw !== "string" || /[\r\n\x00-\x1f\x7f]/.test(raw) || looksSecret(raw)) return l
  const s = raw.replace(/\s+/g, " ").trim()
  if (!s || s.length > 30 || s.split(" ").length > 3 || !/\p{L}/u.test(s)) return l
  const field = s[0]!.toUpperCase() + s.slice(1)
  if (field === l.field && l.named === "leader") return l
  return saveLeaderEdit(l, { ...l, field, named: "leader" })
}

// --- Fit by words ---

const COMMON = new Set([
  ...SMALL,
  ..."about add after again all also always any bad because before better change done each every few fix general get got good less let like made make many much must need needs new nothing now old one other own per please put ran report return run saw say see set show still top try two use via want way yes yet output".split(" "),
])
const PLAIN = new Set([
  ...COMMON,
  ..."file work task check verify quest write test update build plan result leader error page code user users".split(" "),
])
const norm = (w: string) =>
  w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y`
  : w.length > 4 && /(?:s|x|z|ch|sh)es$/.test(w) ? w.slice(0, -2)
  : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is") ? w.slice(0, -1)
  : w
const words = (text: string) => [...new Set(
  (text.toLowerCase().match(/\p{L}[\p{L}\p{N}]{2,}/gu) ?? [])
    .filter(w => !PLAIN.has(w))
    .map(norm)
    .filter(w => !PLAIN.has(w)),
)]
const fieldTerms = (text: string) => [...new Set(
  (text.toLowerCase().match(/\p{L}[\p{L}\p{N}]+/gu) ?? [])
    .filter(w => !COMMON.has(w))
    .map(norm)
    .filter(w => !COMMON.has(w)),
)]
const shared = (wanted: Set<string>, text: string) => words(text).filter(w => wanted.has(w)).length
const about = (q: Quest) => new Set(words(`${q.title} ${q.goal} ${(q.words ?? []).join(" ")} ${q.plan?.summary ?? ""}`))
const titleGoal = (q: Quest) => new Set(fieldTerms(`${q.title} ${q.goal}`))

function fieldMatch(field: string, qTerms: Set<string>) {
  const fw = fieldTerms(field)
  if (!fw.length) return { count: 0, clear: false }
  const hits = fw.filter(w => qTerms.has(w))
  if (!hits.length) return { count: 0, clear: false }
  // A single domain-generic word like "quest" or "page" alone must not make a fit unless the whole multi-word field matched.
  if (hits.every(w => PLAIN.has(w)) && (fw.length < 2 || hits.length < fw.length)) return { count: 0, clear: false }
  return { count: hits.length, clear: hits.length * 2 > fw.length }
}

function fit(l: Leader, wanted: Set<string>, qTerms: Set<string>) {
  const fm = fieldMatch(l.field, qTerms)
  const score = fm.count * 8 +
    Math.min(8, l.memory.reduce((n, m) => n + Math.min(2, shared(wanted, m.text)), 0)) +
    Math.min(8, l.skills.reduce((n, s) => n + Math.min(3, shared(wanted, `${s.name} ${s.text}`)), 0))
  return { score, clear: fm.clear }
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
  return save("leader", {
    id: newId(), project: p.id,
    name: names[Math.floor(Math.random() * names.length)] ?? `Leader ${crew.length + 1}`,
    field: "General",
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
  const wanted = about(q), qTerms = titleGoal(q), isHard = hard(q)
  const scored = crew.map(l => ({ l, load: load.get(l.id) ?? 0, ...fit(l, wanted, qTerms) }))
  const best = (list: typeof scored) => list
    .sort((a, b) => b.score - a.score || (isHard ? b.l.level - a.l.level : 0) || (a.l.rested ?? 0) - (b.l.rested ?? 0) || a.l.at - b.l.at)[0]?.l
  const freeFit = best(scored.filter(x => x.load === 0 && x.score > 0))
  if (freeFit) return take(freeFit)
  const busyClear = best(scored.filter(x => x.load === 1 && x.clear))
  if (busyClear) return take(busyClear)
  if (crew.length < MOST_LEADERS) {
    const fresh = best(scored.filter(x => x.load === 0 && same(x.l.field, "General") && !x.l.memory.length && !x.l.skills.length))
    return fresh ? take(fresh) : recruit(p, q, allCrew)
  }
  const least = Math.min(...scored.map(x => x.load))
  return take(best(scored.filter(x => x.load === least))!)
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

const KNOWS_MAX = 2_000

/** Notes and skill names a Leader already has, so the Judge does not repeat them (at most 2,000 characters). */
function leaderKnowledge(l: Leader | undefined): { text: string; notes: string[] } {
  if (!l) return { text: "", notes: [] }
  const ordered = [...l.memory].sort((a, b) => (b.used ?? b.at) - (a.used ?? a.at))
  const uniqueNotes: string[] = []
  for (const m of ordered) {
    const t = m.text.trim()
    if (t && !uniqueNotes.some(x => alike(x, t))) uniqueNotes.push(t)
  }
  const skillNames: string[] = []
  for (const s of l.skills) {
    const name = s.name.trim()
    if (name && !skillNames.some(x => same(x, name))) skillNames.push(name)
  }
  let skillsLine = ""
  if (skillNames.length) {
    let lineText = "Skills:"
    for (const name of skillNames) {
      const add = `${lineText === "Skills:" ? " " : ", "}${name}`
      if (lineText.length + add.length > 500) break
      lineText += add
    }
    if (lineText !== "Skills:") skillsLine = lineText
  }
  const lines: string[] = []
  const notes: string[] = []
  let used = 0
  const reserve = skillsLine ? skillsLine.length + 1 : 0
  const cap = KNOWS_MAX - reserve
  for (const t of uniqueNotes) {
    const s = `- ${t}`
    const need = s.length + (lines.length ? 1 : 0)
    if (used + need > cap) continue
    lines.push(s)
    notes.push(t)
    used += need
  }
  if (skillsLine && used + skillsLine.length + (lines.length ? 1 : 0) <= KNOWS_MAX) lines.push(skillsLine)
  return { text: lines.join("\n"), notes }
}

/** What the Leader of a quest already knows (notes and skill names, at most 2,000 characters). */
export function knows(who: Leader | Quest | undefined): string {
  if (!who) return ""
  const l = "memory" in who ? who : who.hero ? get("leader", who.hero) : undefined
  return leaderKnowledge(l).text
}

/** Short notes, fitting skills and owner's rules for a quest (at most 1,000 characters, no tags). */
export function known(p: Project, q: Quest, opts?: { leader?: Leader; godOnly?: boolean; noLeaderNotes?: boolean }): string {
  const MAX = 1_000
  const l = opts?.leader ?? (q.hero ? get("leader", q.hero) : undefined)
  const wanted = about(q)
  const rank = (list: Memory[]) => list.map(m => ({ m, n: shared(wanted, m.text) })).sort((a, b) => b.n - a.n || b.m.at - a.m.at)

  const godAll = rank(p.memory ?? [])
  const godNew = godAll.filter(x => !x.n).slice(0, 3)

  const noteList: string[] = []
  if (opts?.godOnly) {
    const lAll = rank(l?.memory ?? [])
    const lShown = [...lAll.filter(x => x.n), ...lAll.filter(x => !x.n).slice(0, 3)].map(x => x.m.text)
    for (const { m } of [...godAll.filter(x => x.n), ...godNew]) {
      const t = m.text.trim()
      if (t && !lShown.some(x => alike(x, t)) && !noteList.some(x => alike(x, t))) noteList.push(t)
    }
  } else if (opts?.noLeaderNotes) {
    const already = leaderKnowledge(l).notes
    const lLeft = rank(l?.memory ?? []).filter(x => x.n && !already.some(y => alike(y, x.m.text)))
    const fitBoth = [...godAll.filter(x => x.n), ...lLeft].sort((a, b) => b.n - a.n || b.m.at - a.m.at)
    for (const { m } of [...fitBoth, ...godNew]) {
      const t = m.text.trim()
      if (t && !already.some(x => alike(x, t)) && !noteList.some(x => alike(x, t))) noteList.push(t)
    }
  } else {
    const fitBoth = [...godAll.filter(x => x.n), ...rank(l?.memory ?? []).filter(x => x.n)].sort((a, b) => b.n - a.n || b.m.at - a.m.at)
    for (const { m } of [...fitBoth, ...godNew]) {
      const t = m.text.trim()
      if (t && !noteList.some(x => alike(x, t))) noteList.push(t)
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
  const mergeNote = (target: Memory[], m: Memory) => {
    const i = target.findIndex(x => alike(x.text, m.text))
    if (i < 0) return void target.push(m)
    const old = target[i]!
    const used = old.used && m.used ? Math.max(old.used, m.used) : (old.used ?? m.used)
    target[i] = { ...old, text: m.text.length > old.text.length ? m.text : old.text, ...(used !== undefined && { used }) }
  }
  let memory: Memory[] = []
  for (const m of l.memory.map(m => m === note ? { ...m, used: at } : m)) mergeNote(memory, m)
  const skills: Skill[] = []
  for (const s of l.skills.map(s => meant(s.id, s.name) ? { ...s, tried: s.tried + 1 } : s)) {
    const i = skills.findIndex(x => same(x.name, s.name) || alike(x.text, s.text))
    if (i < 0) skills.push(s)
    else {
      const old = skills[i]!
      skills[i] = { ...old, text: s.text.length > old.text.length ? s.text : old.text, tried: Math.max(old.tried, s.tried) }
    }
  }
  for (const raw of list(learned.memory)) {
    const text = line(raw)
    if (text) mergeNote(memory, { id: newId(), text, from: `quest ${q.n}`, at })
  }
  for (const raw of list(learned.skills)) {
    const name = line(raw?.name, 60), text = block(raw?.text)
    if (!name || !text) continue
    const i = skills.findIndex(s => same(s.name, name) || alike(s.text, text))
    if (i < 0) skills.push({ id: newId(), name, text, tried: 0, at })
    else if (alike(skills[i]!.text, text)) {
      if (text.length > skills[i]!.text.length) skills[i] = { ...skills[i]!, text }
    } else if (skills[i]!.text !== text) {
      skills[i] = { ...skills[i]!, text, tried: 0, at }
    }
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

export const cleanPath = (f: string) =>
  f.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+/g, "/").replace(/\/+$/, "")
export const covers = (a: string, b: string) => a === b || b.startsWith(`${a}/`)
export const touches = (a: string, b: string) => covers(a, b) || covers(b, a)

/** Paths that do not matter for overlap: README*, test/trial folders, conventional test/spec files, and trial/smoke scripts. */
export const IGNORED_PATH: RegExp = new RegExp(
  [
    // Genuine test or trial directories (as whole path components)
    String.raw`(?:^|/)(?:tests?|__tests__|__specs__|trials?)(?:/|$)`,
    // README variants anywhere
    String.raw`(?:^|/)readme(?:\d+)?(?:[._-][^/]*)?$`,
    // Conventional dot-separated .test.*, .spec.*, .trial.*, .smoke.* files anywhere
    String.raw`(?:^|/)[^/]+\.(?:test|spec|trial|smoke)s?\.[^/]+$`,
    // Conventional underscore test/spec files anywhere (*_test.*, *_spec.*, test_*.*)
    String.raw`(?:^|/)(?:[^/]+_(?:test|spec)|test_[^/]+)\.[^/]+$`,
    // Bare test.* or tests.* anywhere (e.g. deploy/tests.ts, deploy/rent/test.sh, test.ts)
    String.raw`(?:^|/)tests?\.[^/]+$`,
    // Root shell tests, without matching hyphenated application modules.
    String.raw`^(?:\./|/)?(?:test-[^/]+|[^/]+-test)\.sh$`,
    // Root-level trial or smoke scripts (e.g. trial.ts, smoke.ts, smoke-test.sh)
    String.raw`^(?:\./|/)?(?:trials?|smoke)(?:[._-](?:test|spec|check)s?)?\.[^/]+$`,
    // Test, spec, trial or smoke scripts under deploy/script/CI/e2e/qa/bin directories
    String.raw`(?:^|/)(?:deploy|scripts?|bin|ci|e2e|qa)(?:/[^/]+)*/(?:[^/]*[._-])?(?:test|spec|trial|smoke)s?(?:[._-][^/]*)?$`,
  ].join("|"),
  "i",
)

/**
 * Whether two plans overlap much, and which paths they share. A folder covers what is in it.
 * Paths that do not matter (README, tests, trial and smoke files) are ignored.
 * Much means: at least 3 shared files, or the shared files are at least half of the smaller plan and at least a quarter of the larger.
 */
export function sharedFiles(a: readonly string[] | undefined, b: readonly string[] | undefined): { much: boolean; files: string[] } {
  const clean = (xs: readonly string[] | undefined) =>
    [...new Set((xs ?? []).map(cleanPath).filter(p => p && p !== "." && !IGNORED_PATH.test(p)))]
  const left = clean(a), right = clean(b)
  if (!left.length || !right.length) return { much: false, files: [] }
  const files = [...new Set([
    ...left.filter(x => right.some(y => covers(y, x))),
    ...right.filter(y => left.some(x => x !== y && covers(x, y))),
  ])]
  const [small, large] = left.length <= right.length ? [left, right] : [right, left]
  const inSmall = small.filter(x => large.some(y => touches(x, y)))
  const inLarge = large.filter(y => small.some(x => touches(x, y)))
  const much = files.length >= 3 || (inSmall.length * 2 >= small.length && (inLarge.length >= 3 || inLarge.length * 4 >= large.length))
  return much ? { much: true, files } : { much: false, files: [] }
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
