/** Fast in-memory search over a workspace's messages, quests, tasks, results, tavern and memory. */
import type { Me } from "./auth.ts"
import { guest, scope, scrubEngineText, type Scope } from "./rooms.ts"
import { all, get } from "./store.ts"
import type { Docs, Kind, Leader, Message, Project, Quest, Task, Tavern, User } from "./types.ts"

export type HitKind = "message" | "quest" | "task" | "result" | "tavern" | "memory"
export type Hit = {
  kind: HitKind
  id: string
  project: string
  room?: string
  quest?: string
  n?: number
  /** Present on a Leader's memory or skill so the page can open that Leader directly. */
  leader?: string
  title: string
  text: string
  marks: [number, number][]
  at: number
}

const LIMIT = 40
const BUCKET_TRIM = 256
const SNIPPET_LEN = 160
const NON_ASCII = /[^\x00-\x7f]/
const DIACRITICS = /\p{Diacritic}/gu
const KINDS: readonly HitKind[] = ["quest", "task", "result", "message", "tavern", "memory"]

/** Case- and accent-folded text for substring matching. */
export function fold(s: string): string {
  if (!s) return ""
  if (!NON_ASCII.test(s)) return s.toLowerCase()
  return s.normalize("NFD").replace(DIACRITICS, "").toLowerCase()
}

// --- Per-document normalized text caches (owner only; guests never touch raw caches) ---

const messageCache = new WeakMap<Message, string>()
const tavernCache = new WeakMap<Tavern, string>()
type QuestNorm = { title: string; body: string; combined: string; resultRaw: string; resultNorm: string }
const questCache = new WeakMap<Quest, QuestNorm>()
type TaskNorm = { title: string; body: string; combined: string; summaryNorm: string }
const taskCache = new WeakMap<Task, TaskNorm>()
type ProjectMemNorm = { id: string; text: string; norm: string; at: number }
const projectCache = new WeakMap<Project, ProjectMemNorm[]>()
type LeaderMemNorm = { id: string; text: string; norm: string; at: number }
type LeaderSkillNorm = { id: string; name: string; text: string; normName: string; normBody: string; combined: string; at: number }
const leaderCache = new WeakMap<Leader, { memories: LeaderMemNorm[]; skills: LeaderSkillNorm[] }>()

const shownMessageText = (m: Message) => m.from === "god" ? scrubEngineText(m.text) : m.text

const normMessage = (m: Message) => {
  let n = messageCache.get(m)
  if (n === undefined) messageCache.set(m, n = fold(shownMessageText(m)))
  return n
}

const normTavern = (t: Tavern) => {
  let n = tavernCache.get(t)
  if (n === undefined) tavernCache.set(t, n = fold(t.text))
  return n
}

const questBuilt = (q: Quest) => {
  const b = (q as Quest & { built?: unknown }).built
  return typeof b === "string" ? b.trim() : ""
}

const questBodyRaw = (q: Quest) => [q.goal, ...(q.words ?? []), q.plan?.summary ?? ""].map(s => s.trim()).filter(Boolean).join(" · ")

const normQuest = (q: Quest): QuestNorm => {
  let c = questCache.get(q)
  if (!c) {
    const title = fold(q.title)
    const body = fold(questBodyRaw(q))
    const combined = title && body ? `${title}\n${body}` : title || body
    const built = questBuilt(q)
    const resultRaw = [built, ...(q.evidence ?? []), ...(q.found ?? [])].map(s => s.trim()).filter(Boolean).join(" · ")
    const resultNorm = fold(resultRaw)
    questCache.set(q, c = { title, body, combined, resultRaw, resultNorm })
  }
  return c
}

const taskBodyRaw = (t: Task) => [t.brief, t.done_means ?? ""].map(s => s.trim()).filter(Boolean).join(" · ")

const normTask = (t: Task): TaskNorm => {
  let c = taskCache.get(t)
  if (!c) {
    const title = fold(t.title)
    const body = fold(taskBodyRaw(t))
    const combined = title && body ? `${title}\n${body}` : title || body
    const summaryNorm = fold(t.summary ?? "")
    taskCache.set(t, c = { title, body, combined, summaryNorm })
  }
  return c
}

const normProjectMem = (p: Project): ProjectMemNorm[] => {
  let c = projectCache.get(p)
  if (!c) {
    c = (p.memory ?? []).map(m => ({ id: m.id, text: m.text, norm: fold(m.text), at: m.at }))
    projectCache.set(p, c)
  }
  return c
}

const normLeader = (l: Leader) => {
  let c = leaderCache.get(l)
  if (!c) {
    const memories: LeaderMemNorm[] = l.memory.map(m => ({ id: m.id, text: m.text, norm: fold(m.text), at: m.at }))
    const skills: LeaderSkillNorm[] = l.skills.map(s => {
      const normName = fold(s.name)
      const normBody = fold(s.text)
      const combined = normName && normBody ? `${normName}\n${normBody}` : normName || normBody
      return { id: s.id, name: s.name, text: s.text, normName, normBody, combined, at: s.at }
    })
    leaderCache.set(l, c = { memories, skills })
  }
  return c
}

// --- Matching and snippet extraction ---

type Candidate = {
  kind: HitKind
  id: string
  project: string
  room?: string
  quest?: string
  n?: number
  leader?: string
  title: string
  raw: string
  rank: number
  at: number
}

const cmp = (a: Candidate, b: Candidate) => (b.rank - a.rank) || (b.at - a.at) || b.id.localeCompare(a.id)

function push(bucket: Candidate[], item: Candidate) {
  bucket.push(item)
  if (bucket.length >= BUCKET_TRIM) {
    bucket.sort(cmp)
    bucket.length = LIMIT
  }
}

function hasAll(hay: string, terms: readonly string[]) {
  if (!hay) return false
  for (let i = 0; i < terms.length; i++) if (!hay.includes(terms[i]!)) return false
  return true
}

function titleRank(title: string, combined: string, terms: readonly string[]): number {
  if (!hasAll(combined, terms)) return 0
  if (!title) return 1
  let inTitle = 0
  for (let i = 0; i < terms.length; i++) if (title.includes(terms[i]!)) inTitle++
  if (inTitle === terms.length) return 3
  if (inTitle > 0) return 2
  return 1
}

/** Builds a folded string with exact character index maps back into `clean` (handles NFC and NFD diacritics). */
function foldWithMap(clean: string) {
  let folded = ""
  const toStart: number[] = []
  const toEnd: number[] = []
  for (let i = 0; i < clean.length;) {
    const cp = clean.codePointAt(i)!
    const step = cp > 0xffff ? 2 : 1
    const ch = clean.slice(i, i + step)
    if (NON_ASCII.test(ch) && DIACRITICS.test(ch)) {
      DIACRITICS.lastIndex = 0
      if (toEnd.length) toEnd[toEnd.length - 1] = i + step
      i += step
      continue
    }
    DIACRITICS.lastIndex = 0
    const f = NON_ASCII.test(ch) ? ch.normalize("NFD").replace(DIACRITICS, "").toLowerCase() : ch.toLowerCase()
    for (let j = 0; j < f.length; j++) {
      folded += f[j]
      toStart.push(i)
      toEnd.push(i + step)
    }
    i += step
  }
  return { folded, toStart, toEnd }
}

function snippet(raw: string, terms: readonly string[]): { text: string; marks: [number, number][] } {
  const clean = raw.replace(/\s+/g, " ").trim()
  if (!clean) return { text: "", marks: [] }

  const { folded, toStart, toEnd } = foldWithMap(clean)
  const ranges: [number, number][] = []
  for (const term of terms) {
    if (!term) continue
    let from = 0
    while (from < folded.length) {
      const idx = folded.indexOf(term, from)
      if (idx < 0) break
      const rs = toStart[idx]
      const re = toEnd[idx + term.length - 1]
      if (rs !== undefined && re !== undefined && re > rs) ranges.push([rs, re])
      from = idx + term.length
      // Cap per-term highlight collection so pathological repeated text stays instant.
      if (ranges.length >= 120) break
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])

  // Choose snippet window around the earliest match (or start of text when matched only in title / by quest number).
  let winStart = 0
  let winEnd = clean.length
  if (clean.length > SNIPPET_LEN) {
    const first = ranges[0]
    if (first) {
      winStart = Math.max(0, first[0] - 48)
      if (winStart > 0) {
        const sp = clean.indexOf(" ", winStart)
        if (sp > 0 && sp - winStart <= 16 && sp < first[0]) winStart = sp + 1
      }
      winEnd = Math.min(clean.length, winStart + SNIPPET_LEN)
      if (winEnd < clean.length) {
        const sp = clean.lastIndexOf(" ", winEnd)
        if (sp > first[1] && winEnd - sp <= 16) winEnd = sp
      }
    } else {
      winEnd = SNIPPET_LEN
      const sp = clean.lastIndexOf(" ", winEnd)
      if (sp > SNIPPET_LEN - 20) winEnd = sp
    }
  }

  const prefix = winStart > 0 ? "…" : ""
  const suffix = winEnd < clean.length ? "…" : ""
  const text = `${prefix}${clean.slice(winStart, winEnd)}${suffix}`
  const shift = prefix.length - winStart

  const marks: [number, number][] = []
  for (const [rs, re] of ranges) {
    if (re <= winStart || rs >= winEnd) continue
    const s = Math.max(winStart, rs) + shift
    const e = Math.min(winEnd, re) + shift
    if (e <= s) continue
    const prev = marks[marks.length - 1]
    if (prev && s <= prev[1]) prev[1] = Math.max(prev[1], e)
    else marks.push([s, e])
  }
  return { text, marks }
}

// --- Display helpers ---

function ownerMessageTitle(m: Message, meId: string): string {
  if (m.from === "god") {
    const p = m.project ? get("project", m.project) : undefined
    return m.room && p ? `${p.name}’s God` : "God"
  }
  if (m.by) {
    const p = get("project", m.by)
    if (p) return `${p.name}’s God`
    if (m.by === meId) return "You"
    return get("user", m.by)?.name || "Somebody"
  }
  return "You"
}

function guestMessageTitle(s: Scope, m: Message): string {
  if (m.from === "god") {
    const raw = m.project ? get("project", m.project) : undefined
    const vp = raw ? guest(s, "project", raw) as Project | undefined : undefined
    return vp ? `${vp.name}’s God` : "God"
  }
  if (m.by === s.me.id) return "You"
  if (m.by) {
    const raw = get("user", m.by)
    const vu = raw ? guest(s, "user", raw) as User | undefined : undefined
    return vu?.name || "Somebody"
  }
  return "Somebody"
}

function tavernTitle(t: Tavern, meId: string, leaderNames?: Map<string, string>): string {
  if (t.kind === "ichor") return "Ichor"
  if (t.kind === "you") return t.from === meId ? "You" : get("user", t.from)?.name || "You"
  if (t.kind === "god") return "God"
  return get("leader", t.from)?.name ?? leaderNames?.get(`${t.project}\0${t.from}`) ?? t.from
}

// --- Public search ---

export function search(me: Me, x: { project?: string; room?: string; text: string }): Hit[] {
  const query = fold(x.text.trim())
  if (!query) return []
  const terms = [...new Set(query.split(/\s+/).filter(Boolean))]
  if (!terms.length) return []

  const exactNumMatch = /^(?:q|#|quest\s+)?(\d+)$/.exec(query)
  const exactQuestNum = exactNumMatch ? Number(exactNumMatch[1]) : undefined
  // Also allow "q12 login" to target quest 12 combined with other terms.
  const qToken = terms.find(t => /^q\d+$/.test(t))
  const tokenQuestNum = qToken ? Number(qToken.slice(1)) : undefined
  const otherTerms = qToken ? terms.filter(t => t !== qToken) : terms

  const buckets: Record<HitKind, Candidate[]> = { quest: [], task: [], result: [], message: [], tavern: [], memory: [] }

  const s = me.owner ? undefined : scope(me)
  /** All documents of a kind that this one may see, and only as they may see them. */
  const see = <K extends Kind>(kind: K): Docs[K][] => s ? all(kind).flatMap(d => (guest(s, kind, d) as Docs[K] | undefined) ?? []) : all(kind)
  if (s) {
    // Guest: compute scope once, never inspect raw documents for search text, counts or snippets.
    const allowedRooms = x.room ? (s.rooms.has(x.room) ? new Set([x.room]) : new Set<string>()) : s.rooms
    for (const m of all("message")) {
      if (m.wake) continue
      if (!m.room || !allowedRooms.has(m.room)) continue
      if (x.project && m.project !== x.project) continue
      const v = guest(s, "message", m) as Message | undefined
      if (!v) continue
      if (!hasAll(fold(v.text), terms)) continue
      push(buckets.message, {
        kind: "message",
        id: v.id,
        project: v.project,
        room: v.room,
        quest: v.quest,
        title: guestMessageTitle(s, v),
        raw: v.text,
        rank: 1,
        at: v.at,
      })
    }

    for (const q of all("quest")) {
      // What belongs to a God of theirs is found below, with all of it.
      if (!q.room || !allowedRooms.has(q.room) || s.seen.gods.has(q.project)) continue
      if (x.project && q.project !== x.project) continue
      const v = guest(s, "quest", q) as Quest | undefined
      if (!v) continue
      const titleNorm = fold(v.title)
      const bodyRaw = v.plan?.summary ?? ""
      const bodyNorm = fold(bodyRaw)
      const combined = titleNorm && bodyNorm ? `${titleNorm}\n${bodyNorm}` : titleNorm || bodyNorm
      let rank = 0
      if (exactQuestNum !== undefined && v.n === exactQuestNum) rank = 4
      else if (tokenQuestNum !== undefined && v.n === tokenQuestNum && (!otherTerms.length || hasAll(combined, otherTerms))) rank = 3.5
      else rank = titleRank(titleNorm, combined, terms)
      if (!rank) continue
      push(buckets.quest, {
        kind: "quest",
        id: v.id,
        project: v.project,
        room: v.room,
        quest: v.id,
        n: v.n,
        title: v.title,
        raw: bodyRaw,
        rank,
        at: v.at,
      })
    }
  }
  if (!s || s.seen.gods.size) {
    const scopeRoom = x.room
    const scopeProject = scopeRoom ? undefined : x.project
    const questInScope = new Map<string, Quest>()

    // 1. Messages. Those of rooms are found above for a guest.
    for (const m of s ? [] : all("message")) {
      if (m.wake) continue
      if (scopeRoom ? m.room !== scopeRoom : scopeProject && m.project !== scopeProject) continue
      if (!hasAll(normMessage(m), terms)) continue
      push(buckets.message, {
        kind: "message",
        id: m.id,
        project: m.project,
        ...(m.room && { room: m.room }),
        ...(m.quest && { quest: m.quest }),
        title: ownerMessageTitle(m, me.id),
        raw: shownMessageText(m),
        rank: 1,
        at: m.at,
      })
    }

    // 2. Quests & quest-level results (built, evidence, judge found)
    for (const q of see("quest")) {
      if (s && !s.seen.gods.has(q.project)) continue
      if (scopeRoom ? q.room !== scopeRoom : scopeProject && q.project !== scopeProject) continue
      questInScope.set(q.id, q)
      const nq = normQuest(q)
      let rank = 0
      if (exactQuestNum !== undefined && q.n === exactQuestNum) rank = 4
      else if (tokenQuestNum !== undefined && q.n === tokenQuestNum && (!otherTerms.length || hasAll(nq.combined, otherTerms))) rank = 3.5
      else rank = titleRank(nq.title, nq.combined, terms)
      if (rank) {
        push(buckets.quest, {
          kind: "quest",
          id: q.id,
          project: q.project,
          ...(q.room && { room: q.room }),
          quest: q.id,
          n: q.n,
          title: q.title,
          raw: questBodyRaw(q),
          rank,
          at: q.at,
        })
      }
      if (nq.resultNorm && hasAll(nq.resultNorm, terms)) {
        push(buckets.result, {
          kind: "result",
          id: `quest:${q.id}`,
          project: q.project,
          ...(q.room && { room: q.room }),
          quest: q.id,
          n: q.n,
          title: q.title,
          raw: nq.resultRaw,
          rank: 1,
          at: q.ended ?? q.at,
        })
      }
    }

    // 3. Tasks & task summary results
    for (const t of see("task")) {
      const q = questInScope.get(t.quest)
      if (!q) continue
      const nt = normTask(t)
      const tr = titleRank(nt.title, nt.combined, terms)
      const at = t.run?.ended ?? t.run?.started ?? q.at
      if (tr) {
        push(buckets.task, {
          kind: "task",
          id: t.id,
          project: q.project,
          ...(q.room && { room: q.room }),
          quest: q.id,
          n: q.n,
          title: t.title,
          raw: taskBodyRaw(t),
          rank: tr,
          at,
        })
      }
      if (nt.summaryNorm && hasAll(nt.summaryNorm, terms)) {
        push(buckets.result, {
          kind: "result",
          id: `task:${t.id}`,
          project: q.project,
          ...(q.room && { room: q.room }),
          quest: q.id,
          n: q.n,
          title: t.title,
          raw: t.summary!,
          rank: 1,
          at: t.run?.ended ?? q.ended ?? at,
        })
      }
    }

    // 4. Tavern & Memory belong to workspaces, not rooms.
    if (!scopeRoom) {
      let leaderNames: Map<string, string> | undefined
      for (const t of see("tavern")) {
        if (scopeProject && t.project !== scopeProject) continue
        if (!hasAll(normTavern(t), terms)) continue
        if (t.kind === "leader" && !get("leader", t.from) && !leaderNames) {
          leaderNames = new Map(all("leader").map(l => [`${l.project}\0${l.name}`, l.name]))
        }
        push(buckets.tavern, {
          kind: "tavern",
          id: t.id,
          project: t.project,
          ...(t.quest && { quest: t.quest }),
          title: tavernTitle(t, me.id, leaderNames),
          raw: t.text,
          rank: 1,
          at: t.at,
        })
      }

      const projects = see("project").filter(p => !scopeProject || p.id === scopeProject)
      for (const p of projects) {
        for (const m of normProjectMem(p)) {
          if (!hasAll(m.norm, terms)) continue
          push(buckets.memory, {
            kind: "memory",
            id: m.id,
            project: p.id,
            title: `${p.name}’s memory`,
            raw: m.text,
            rank: 1,
            at: m.at,
          })
        }
      }

      for (const l of see("leader")) {
        if (scopeProject && l.project !== scopeProject) continue
        const nl = normLeader(l)
        for (const m of nl.memories) {
          if (!hasAll(m.norm, terms)) continue
          push(buckets.memory, {
            kind: "memory",
            id: m.id,
            project: l.project,
            leader: l.id,
            title: `${l.name} · Memory`,
            raw: m.text,
            rank: 1,
            at: m.at,
          })
        }
        for (const s of nl.skills) {
          const sr = titleRank(s.normName, s.combined, terms)
          if (!sr) continue
          push(buckets.memory, {
            kind: "memory",
            id: s.id,
            project: l.project,
            leader: l.id,
            title: `${l.name} · ${s.name}`,
            raw: s.text,
            rank: sr,
            at: s.at,
          })
        }
      }
    }
  }

  // Sort each non-empty bucket and select up to LIMIT hits with fair kind mixing.
  for (const k of KINDS) buckets[k].sort(cmp)

  const chosen: Candidate[] = []
  const pos: Record<HitKind, number> = { quest: 0, task: 0, result: 0, message: 0, tavern: 0, memory: 0 }

  // Exact quest number matches always come first.
  while (pos.quest < buckets.quest.length && buckets.quest[pos.quest]!.rank >= 4 && chosen.length < LIMIT) {
    chosen.push(buckets.quest[pos.quest++]!)
  }

  // Round-robin across non-empty kinds so many messages never push out other kinds.
  while (chosen.length < LIMIT) {
    const active = KINDS.filter(k => pos[k] < buckets[k].length)
    if (!active.length) break
    active.sort((a, b) => cmp(buckets[a][pos[a]]!, buckets[b][pos[b]]!))
    for (const k of active) {
      if (chosen.length >= LIMIT) break
      chosen.push(buckets[k][pos[k]++]!)
    }
  }

  // Order the selected hits by rank (quest # first, then title before text) and recency.
  chosen.sort(cmp)

  const highlightTerms = exactQuestNum !== undefined ? terms : otherTerms.length ? otherTerms : terms
  return chosen.map(c => {
    const { text, marks } = snippet(c.raw, highlightTerms)
    return {
      kind: c.kind,
      id: c.id,
      project: c.project,
      ...(c.room !== undefined && { room: c.room }),
      ...(c.quest !== undefined && { quest: c.quest }),
      ...(c.n !== undefined && { n: c.n }),
      ...(c.leader !== undefined && { leader: c.leader }),
      title: c.title,
      text,
      marks,
      at: c.at,
    }
  })
}
