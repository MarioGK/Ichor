/** Read-time privacy provenance and sanitization for member-visible quest projections. */
import { exact } from "./reply.ts"
import { hide } from "./secret.ts"
import { all, get } from "./store.ts"
import type { Message, Quest } from "./types.ts"

type BetterEntry = NonNullable<Quest["better"]>[number]
type PrivateNoteSig = { orig: string; todo: string; fromWake: boolean }
type ProjectPrivacyIndex = { words: Set<string>; whys: Set<string>; notes: PrivateNoteSig[] }

const IMPROVED_HEAD = "Improved. These newer words win over everything below that says otherwise:"
const FOLLOW_UP_GOAL = /^(Builds on quest \d+ \("[\s\S]*?"\), which (?:is nearly live|is live|was stopped)\.) What is wanted now:\n([\s\S]+)$/
const REST_WHOLE_GOAL = /(\n\nThe whole wish, to understand it \(what quest (\d+) did is no part of this one\):\n)([\s\S]*)$/
const WAKE_PREFIX = /^To-do \[[^\]]+\]:\s*/

let privateTargets: Set<string> | undefined
let joinedByTarget: Map<string, string[]> | undefined
let copiedByProject: Map<string, ProjectPrivacyIndex> | undefined

export function clearPrivacyCache(kind: "message" | "quest" | "todo") {
  if (kind === "message") {
    privateTargets = undefined
    copiedByProject = undefined
  } else if (kind === "quest") {
    joinedByTarget = undefined
    copiedByProject = undefined
  } else {
    copiedByProject = undefined
  }
}

function pick<T extends object, const K extends keyof T>(x: T, ...keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>
  for (const k of keys) if (x[k] !== undefined) out[k] = x[k]
  return out
}

const isOwners = (m: Message | undefined) =>
  m?.suggest?.kind === "rule" || m?.suggest?.kind === "skill" || !!m?.todo || !!m?.todos || !!m?.todoOnly

/** True for owner-only care cards (rule, skill), to-dos and any reply chain that quotes one. */
export function ownerOnlyMessage(m: Message): boolean {
  if (isOwners(m)) return true
  const visited = new Set<string>([m.id])
  let ref = m.re?.message
  while (ref && !visited.has(ref)) {
    visited.add(ref)
    const target = get("message", ref)
    if (!target) break
    if (isOwners(target)) return true
    ref = target.re?.message
  }
  return false
}

export const isPrivateNote = (m: Message | undefined) => !!m && !m.wake && ownerOnlyMessage(m)
const hasPrivateNoteIds = (notes: readonly string[] | undefined) => !!notes?.some(id => isPrivateNote(get("message", id)))
const cleanWhy300 = (s: string) => hide(s.trim().slice(0, 600)).trim().slice(0, 300)

const composeGoal = (wish: string, better: readonly Pick<BetterEntry, "text">[]) =>
  better.length ? `${IMPROVED_HEAD}\n${[...better].reverse().map(b => `- ${b.text}`).join("\n")}\n\n${wish}`.slice(0, 16_000) : wish

export const joinedGoal = (src: Quest, goal: string) =>
  `Quest ${src.n} ("${src.title}") is now part of this one. It wants:\n${goal}`

function privateQuestTargets(): ReadonlySet<string> {
  if (privateTargets) return privateTargets
  const out = new Set<string>()
  for (const m of all("message")) {
    if (!isPrivateNote(m)) continue
    if (m.became?.quest && (m.became.kind === "quest" || m.became.kind === "steer")) out.add(m.became.quest)
    for (const a of m.became?.also ?? []) {
      if (a.kind === "quest" || a.kind === "steer") out.add(a.quest)
    }
    if (!m.became && m.quest) out.add(m.quest)
  }
  return (privateTargets = out)
}

function joinedSourcesMap(): ReadonlyMap<string, string[]> {
  if (joinedByTarget) return joinedByTarget
  const out = new Map<string, string[]>()
  for (const o of all("quest")) {
    if (o.joined === undefined) continue
    const key = `${o.project}\0${o.joined}`
    const arr = out.get(key)
    if (arr) arr.push(o.id)
    else out.set(key, [o.id])
  }
  return (joinedByTarget = out)
}

function parseWakeTodo(text: string): string {
  const withoutPrefix = text.replace(WAKE_PREFIX, "")
  const whyIdx = withoutPrefix.indexOf("\nWhy now: ")
  const todo = whyIdx >= 0 ? withoutPrefix.slice(0, whyIdx) : withoutPrefix
  return hide(todo).trim()
}

function privateNoteSig(m: Message): PrivateNoteSig | undefined {
  if (!isPrivateNote(m)) return undefined
  if (m.todo) {
    const td = get("todo", m.todo.id)
    const rawOrig = td?.from ? get("message", td.from) : undefined
    const origDoc = rawOrig && !rawOrig.wake && rawOrig.project === m.project ? rawOrig : undefined
    const orig = origDoc ? hide(origDoc.text).trim() : ""
    const todo = td?.text ? hide(td.text).trim() : parseWakeTodo(m.text)
    return orig || todo ? { orig, todo, fromWake: true } : undefined
  }
  const orig = hide(m.text).trim()
  return orig ? { orig, todo: "", fromWake: false } : undefined
}

function matchesTruncatedOrig(text: string, orig: string): boolean {
  if (orig.length < 20) return false
  if (text.length >= 20 && orig.startsWith(text)) return true
  let sep = text.indexOf("\n\n")
  while (sep >= 0) {
    const sub = text.slice(sep + 2)
    if (sub.length >= 20 && orig.startsWith(sub)) return true
    sep = text.indexOf("\n\n", sep + 2)
  }
  return false
}

function matchesPrivateText(text: string, p: PrivateNoteSig, maxLen?: number): boolean {
  const truncated = maxLen !== undefined && text.length >= maxLen - 5
  if (p.orig && p.todo) {
    let at = text.indexOf(p.orig)
    while (at >= 0) {
      if (at === 0 || text.slice(at - 2, at) === "\n\n") {
        const rest = text.slice(at + p.orig.length)
        if (!rest) {
          if (maxLen !== undefined && p.orig.length >= maxLen - at) return true
        } else if (rest.startsWith(`\n${p.todo}`)) {
          const after = rest.slice(1 + p.todo.length)
          if (!after || after.startsWith("\n")) return true
        } else if (truncated && `\n${p.todo}`.startsWith(rest)) {
          return true
        } else if (rest.startsWith("\n[In reply to ") || rest.startsWith("\nQuoted from Ichor:")) {
          if (rest.endsWith(`\n${p.todo}`) || rest.includes(`\n${p.todo}\n`)) return true
          if (truncated) return true
        }
      }
      at = text.indexOf(p.orig, at + 1)
    }
    return truncated && matchesTruncatedOrig(text, p.orig)
  }
  if (!p.orig && p.todo) {
    if (text === p.todo || text.startsWith(`${p.todo}\n`) || text.endsWith(`\n\n${p.todo}`) || text.includes(`\n\n${p.todo}\n`)) return true
    if (p.fromWake && (text.endsWith(`\n${p.todo}`) || text.includes(`\n${p.todo}\n`))) return true
    if (truncated) {
      if (maxLen !== undefined && p.todo.length >= maxLen && text === p.todo.slice(0, maxLen)) return true
      if (p.fromWake) {
        const nl = text.lastIndexOf("\n")
        const tail = nl >= 0 ? text.slice(nl + 1) : text
        if (tail.length >= 8 && p.todo.startsWith(tail)) return true
      }
    }
    return false
  }
  if (p.orig) {
    if (text === p.orig || text.startsWith(`${p.orig}\n`) || text.endsWith(`\n\n${p.orig}`) || text.includes(`\n\n${p.orig}\n`)) return true
    if (truncated && matchesTruncatedOrig(text, p.orig)) return true
  }
  return false
}

const hasDirectPrivateNote = (q: Quest) =>
  hasPrivateNoteIds(q.notes)
  || privateQuestTargets().has(q.id)
  || !!q.better?.some(b => hasPrivateNoteIds(b.notes))

function privateParentQuests(q: Quest): Quest[] {
  const out: Quest[] = []
  const push = (o: Quest | undefined) => { if (o) out.push(o) }
  if (q.part?.from) push(get("quest", q.part.from))
  for (const id of q.joinedFrom ?? []) push(get("quest", id))
  for (const b of q.better ?? []) if (b.from) push(get("quest", b.from))
  for (const id of joinedSourcesMap().get(`${q.project}\0${q.n}`) ?? []) push(get("quest", id))
  const rest = /^Rest of quest (\d+): /.exec(q.title)
  if (rest) {
    const parentN = Number(rest[1])
    if (q.after?.includes(parentN)) push(all("quest").find(o => o.project === q.project && o.n === parentN))
  }
  const restGoal = REST_WHOLE_GOAL.exec(q.wish ?? q.goal)
  if (restGoal) push(all("quest").find(o => o.project === q.project && o.n === Number(restGoal[2])))
  return out
}

function hasProvenancePrivateSource(q: Quest | undefined, visited = new Set<string>()): boolean {
  if (!q || visited.has(q.id)) return false
  visited.add(q.id)
  return hasDirectPrivateNote(q) || privateParentQuests(q).some(parent => hasProvenancePrivateSource(parent, visited))
}

function privateCopiedMap(): ReadonlyMap<string, ProjectPrivacyIndex> {
  if (copiedByProject) return copiedByProject
  const out = new Map<string, ProjectPrivacyIndex>()
  const seenNotes = new Map<string, Set<string>>()
  const referencedNotes = new Set<string>()
  const bucket = (project: string) => {
    let entry = out.get(project)
    if (!entry) out.set(project, entry = { words: new Set(), whys: new Set(), notes: [] })
    return entry
  }
  for (const src of all("quest")) {
    for (const id of src.notes ?? []) referencedNotes.add(id)
    for (const b of src.better ?? []) for (const id of b.notes ?? []) referencedNotes.add(id)
    if (!hasProvenancePrivateSource(src)) continue
    const entry = bucket(src.project)
    const words = src.words ?? []
    if (words.length) {
      const hasPublicStart = !!src.notes?.length && !hasPrivateNoteIds(src.notes) && !FOLLOW_UP_GOAL.test(src.wish ?? src.goal)
      const startK = hasPublicStart ? 2 : 1
      for (let k = startK; k <= words.length; k++) {
        const joined = hide(words.slice(0, k).join("\n\n")).trim().slice(0, 20_000)
        if (!joined) continue
        entry.words.add(joined)
        const why = cleanWhy300(joined)
        if (why) entry.whys.add(why)
      }
    } else if (src.goal.trim()) {
      const joined = hide(src.goal).trim().slice(0, 20_000)
      entry.words.add(joined)
      const why = cleanWhy300(joined)
      if (why) entry.whys.add(why)
    }
  }
  for (const m of all("message")) {
    if (!isPrivateNote(m)) continue
    // Cleanup drops todo.from. A separated join can retain only the first 300
    // characters of that private message, before any to-do words or reply quote.
    if (m.text.length >= 300) bucket(m.project).whys.add(cleanWhy300(m.text))
    const usedInQuest = referencedNotes.has(m.id)
      || !!m.quest
      || (!!m.became?.quest && (m.became.kind === "quest" || m.became.kind === "steer"))
      || !!m.became?.also?.some(a => a.kind === "quest" || a.kind === "steer")
    if (!usedInQuest) continue
    const sig = privateNoteSig(m)
    if (!sig) continue
    let keys = seenNotes.get(m.project)
    if (!keys) seenNotes.set(m.project, keys = new Set())
    const key = `${sig.fromWake ? 1 : 0}\0${sig.orig}\0${sig.todo}`
    if (keys.has(key)) continue
    keys.add(key)
    bucket(m.project).notes.push(sig)
  }
  return (copiedByProject = out)
}

function hasCopiedFromPrivateQuest(q: Quest): boolean {
  const sigs = privateCopiedMap().get(q.project)
  if (!sigs) return false
  if (q.words?.some(w => {
    const cleanW = hide(w).trim().slice(0, 20_000)
    return sigs.words.has(cleanW) || sigs.notes.some(n => matchesPrivateText(cleanW, n))
  })) return true
  if (q.events?.some(e => e.what === "added" && !!e.why && (
    sigs.whys.has(e.why) || sigs.notes.some(n => matchesPrivateText(e.why!, n, 300))
  ))) return true
  return false
}

/** True when any source provenance of `q` is an owner-only note (including closed to-do wakes or previously separated joins), so raw source words stay private. */
export function hasPrivateSource(q: Quest | undefined, visited = new Set<string>()): boolean {
  if (!q || visited.has(q.id)) return false
  visited.add(q.id)
  return hasDirectPrivateNote(q) || hasCopiedFromPrivateQuest(q) || privateParentQuests(q).some(parent => hasPrivateSource(parent, visited))
}

function privateNoteSigsForQuest(q: Quest): PrivateNoteSig[] {
  const out: PrivateNoteSig[] = []
  const seenIds = new Set<string>()
  const addMsg = (m: Message | undefined) => {
    if (!m || seenIds.has(m.id) || !isPrivateNote(m)) return
    seenIds.add(m.id)
    const sig = privateNoteSig(m)
    if (sig) out.push(sig)
  }
  for (const id of q.notes ?? []) addMsg(get("message", id))
  for (const m of all("message")) {
    if (m.project !== q.project) continue
    if (m.quest === q.id || m.became?.quest === q.id || m.became?.also?.some(a => a.quest === q.id)) addMsg(m)
  }
  return out
}

// The old "same" fallback used the note itself, independently of questWords.
function copiedFallback(q: Quest, text: string, title: boolean): boolean {
  return !!q.notes?.some(id => {
    const m = get("message", id)
    if (!m || !isPrivateNote(m) || !m.text) return false
    if (title) return text === m.text.replace(/\s+/g, " ").slice(0, 80).trim()
    return text === m.text.slice(0, 8_000) || text.startsWith(m.text + "\n\nQuest ")
  })
}

export const safeQuestTitle = (q: Quest) => copiedFallback(q, q.title, true) ? "Follow-up quest" : q.title

function stripFollowUpFallback(q: Quest, text: string): string {
  const m = FOLLOW_UP_GOAL.exec(text)
  if (!m) return text
  const tail = m[2]!.trim()
  if (!tail) return text
  const cleanTail = hide(tail).trim()
  const firstWord = q.words?.[0]
  if (firstWord) {
    const cleanFirst = hide(firstWord).trim()
    const isPublicBetterWord = !!q.better?.some(b =>
      b.words === cleanFirst && (!b.notes?.length || !hasPrivateNoteIds(b.notes)) && !b.from
    )
    if (!isPublicBetterWord && cleanFirst.startsWith(cleanTail)) return m[1]!
  }
  if (privateNoteSigsForQuest(q).some(sig => matchesPrivateText(cleanTail, sig, 1_500))) return m[1]!
  return text
}

function sanitizeReplyQuotes(q: Quest, text: string, visited: Set<string>): string {
  if (!text.includes("[In reply to quest ")) return text
  const re = /\[In reply to quest (\d+) "/g
  let out = ""
  let pos = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index
    if (start < pos) continue
    const orig = all("quest").find(o => o.project === q.project && o.n === Number(m[1]))
    if (!orig || visited.has(orig.id) || !hasPrivateSource(orig)) continue
    const prefix = `[In reply to quest ${orig.n} "${orig.title}": `
    if (!text.startsWith(prefix, start)) continue
    const bodyStart = start + prefix.length
    let end = -1
    for (const cand of [orig.goal, orig.wish]) {
      if (!cand) continue
      const raw = exact([orig.title, cand].filter(Boolean).join("\n"), 400).trim()
      for (const variant of [raw, hide(raw).trim()]) {
        if (variant && text.startsWith(`${variant}]`, bodyStart)) {
          end = bodyStart + variant.length + 1
          break
        }
      }
      if (end >= 0) break
    }
    if (end < 0) {
      let depth = 1
      let i = bodyStart
      while (i < text.length && depth > 0) {
        if (text.startsWith("[...]", i)) { i += 5; continue }
        const ch = text[i]
        if (ch === "[") depth++
        else if (ch === "]") depth--
        i++
      }
      end = depth === 0 ? i : text.length
    }
    const nextVisited = new Set(visited)
    nextVisited.add(q.id)
    const origSafe = safeGoalParts(orig, true, visibleBetter(orig, true), nextVisited).goal
    const title = safeQuestTitle(orig)
    const safeQuote = exact([title, origSafe].filter(Boolean).join("\n"), 400).trim()
    const replacement = safeQuote
      ? `[In reply to quest ${orig.n} "${title}": ${safeQuote}]`
      : `[In reply to quest ${orig.n} "${title}"]`
    out += text.slice(pos, start) + replacement
    pos = end
    re.lastIndex = end
  }
  return pos === 0 ? text : out + text.slice(pos)
}

function sanitizeGoalText(q: Quest, text: string, hideSource: boolean, visited: Set<string>): string {
  if (hideSource && copiedFallback(q, text, false)) {
    const stopped = /\n\nQuest (\d+) \("[\s\S]*"\) wanted this and was stopped\.$/.exec(text)
    return stopped ? `Quest ${stopped[1]} was stopped.` : "Follow-up from an owner note."
  }
  let out = hideSource ? stripFollowUpFallback(q, text) : text
  out = sanitizeReplyQuotes(q, out, visited)
  if (hideSource) {
    const rest = REST_WHOLE_GOAL.exec(out)
    if (rest) {
      const parentN = Number(rest[2])
      const parent = all("quest").find(o => o.project === q.project && o.n === parentN)
      if (parent && !visited.has(parent.id) && hasPrivateSource(parent)) {
        const nextVisited = new Set(visited)
        nextVisited.add(q.id)
        const parentSafe = safeGoalParts(parent, true, visibleBetter(parent, true), nextVisited).goal
        out = out.slice(0, rest.index) + rest[1]! + parentSafe
      }
    }
  }
  return out
}

const isCopiedWordsText = (b: BetterEntry) => {
  if (b.from) return false
  const text = b.text.trim()
  const words = b.words.trim()
  return !!text && !!words && words.startsWith(text)
}

const isPrivateBetterText = (b: BetterEntry, hideSource: boolean) => {
  if (!hideSource || !isCopiedWordsText(b)) return false
  if (b.notes?.length && !hasPrivateNoteIds(b.notes)) return false
  if (b.by && get("user", b.by)?.role === "guest") return false
  return true
}

export function visibleBetter(q: Quest, hideSource: boolean): BetterEntry[] | undefined {
  if (!q.better) return undefined
  if (!hideSource) return q.better
  return q.better.filter(b => !isPrivateBetterText(b, true))
}

export function safeGoalParts(
  q: Quest,
  hideSource: boolean,
  keptBetter: BetterEntry[] | undefined,
  visited = new Set<string>(),
): { goal: string; wish?: string; better?: BetterEntry[] } {
  const baseWish = q.wish !== undefined
    ? sanitizeGoalText(q, q.wish, hideSource, visited)
    : undefined
  if (!q.better) {
    const goal = sanitizeGoalText(q, q.goal, hideSource, visited)
    return { goal, ...(baseWish !== undefined && { wish: baseWish }) }
  }
  const rawKept = keptBetter ?? q.better
  const dropped = rawKept.length !== q.better.length
  let changedText = dropped || baseWish !== q.wish
  const mapped: BetterEntry[] = rawKept.map(b => {
    let text = b.text
    if (b.from && !visited.has(b.from)) {
      const src = get("quest", b.from)
      if (src && hasPrivateSource(src)) {
        const nextVisited = new Set(visited)
        nextVisited.add(q.id)
        const srcSafe = safeGoalParts(src, true, visibleBetter(src, true), nextVisited).goal
        // A saved join may contain a shortened, whitespace-collapsed copy of the owner's goal.
        text = joinedGoal({ ...src, title: safeQuestTitle(src) }, srcSafe)
      } else {
        text = sanitizeReplyQuotes(q, text, visited)
      }
    } else {
      text = sanitizeReplyQuotes(q, text, visited)
    }
    if (text !== b.text) changedText = true
    return {
      ...pick(b, "at", "by", "from"),
      text,
      words: hideSource ? "" : sanitizeReplyQuotes(q, b.words, visited),
    }
  })
  let goal = q.goal
  let wish = baseWish
  const improvedFallbackTail = baseWish === undefined && goal.startsWith(IMPROVED_HEAD)
    ? (() => {
        const sep = goal.indexOf("\n\n")
        const rawTail = sep >= 0 ? goal.slice(sep + 2) : ""
        const safeTail = sanitizeGoalText(q, rawTail, hideSource, visited)
        return safeTail !== rawTail ? safeTail : undefined
      })()
    : undefined
  if (changedText || improvedFallbackTail !== undefined) {
    if (baseWish !== undefined) {
      goal = composeGoal(baseWish, mapped)
      wish = mapped.length ? baseWish : undefined
    } else if (goal.startsWith(IMPROVED_HEAD)) {
      const sep = goal.indexOf("\n\n")
      const tail = improvedFallbackTail ?? (sep >= 0 ? goal.slice(sep + 2) : "")
      goal = composeGoal(tail, mapped)
    }
  }
  const better = mapped.length ? mapped : (dropped ? undefined : [])
  return {
    goal,
    ...(wish !== undefined && { wish }),
    ...(better !== undefined && { better }),
  }
}

export function safeQuestWords(q: Quest, hideSource: boolean): string[] | undefined {
  if (hideSource || !q.words) return undefined
  return q.words.map(w => sanitizeReplyQuotes(q, w, new Set()))
}

export function safeQuestEvents(q: Quest, hideAddedWhy: boolean): Quest["events"] {
  if (!q.events) return undefined
  return q.events.map(e => {
    if (e.what !== "added" || e.why === undefined) return e
    if (hideAddedWhy) {
      const { why: _, ...rest } = e
      return rest
    }
    const safeWhy = sanitizeReplyQuotes(q, e.why, new Set())
    return safeWhy === e.why ? e : { ...e, why: safeWhy }
  })
}

export function safeQuestNotes(q: Quest): string[] | undefined {
  if (!q.notes?.length) return undefined
  const kept = q.notes.filter(id => !isPrivateNote(get("message", id)))
  return kept.length ? kept : undefined
}
