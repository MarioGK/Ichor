/** Source checks for the text shared with members. Never infer a message id from its words. */
import { fallbackMessage, stopped } from "./leftovers.ts"
import { fitAddText, standsInMarkdown } from "./cite.ts"
import { clean, questFormatter, whole } from "./quest-text.ts"
import { decisionEvent } from "./quest-decision-view.ts"
import { hide } from "./secret.ts"
import { all, get } from "./store.ts"
import type { Cite, Message, Quest } from "./types.ts"

const neutral = "Something was added"
const isOwners = (m: Message) =>
  m.question !== undefined || !!m.ownerOnly || m.suggest?.kind === "rule" || m.suggest?.kind === "skill" || !!m.todo || !!m.todos || !!m.todoOnly

/** A missing reply target cannot vouch for the quote saved with the reply. */
export function ownerOnlyMessage(m: Message): boolean {
  const seen = new Set<string>()
  const pending = [m]
  while (pending.length) {
    const next = pending.pop()!
    if (seen.has(next.id)) continue
    const ancestors = new Set<string>()
    let cur: Message | undefined = next
    while (cur) {
      if (ancestors.has(cur.id) || isOwners(cur) || cur.wake) return true
      if (seen.has(cur.id)) break
      ancestors.add(cur.id)
      seen.add(cur.id)
      for (const id of [cur.about, ...(cur.cites ?? []).map(c => c.message)]) {
        const target = id && get("message", id)
        if (target) pending.push(target)
      }
      if (!cur.re?.message) break
      cur = get("message", cur.re.message)
      if (!cur) return true
    }
  }
  return false
}

type SharedText = Pick<Quest, "title" | "goal" | "wish" | "words" | "notes" | "better" | "events">
let projected = new WeakMap<Quest, SharedText>()
let targets: Map<string, Set<string>> | undefined
let numbers: Map<string, Quest | null> | undefined
const copied = new Map<string, RegExp | undefined>()

export function clearPrivacyCache(kind: "message" | "quest") {
  projected = new WeakMap()
  copied.clear()
  if (kind === "message") targets = undefined
  else numbers = undefined
}

function parent(q: Quest, n: string) {
  if (!numbers) {
    numbers = new Map()
    for (const o of all("quest")) {
      const key = o.project + ":" + o.n
      numbers.set(key, numbers.has(key) ? null : o)
    }
  }
  return numbers.get(q.project + ":" + Number(n)) ?? undefined
}

// Older steers recorded the link on the message alone.
function linked(q: Quest) {
  if (!targets) {
    targets = new Map()
    for (const m of all("message")) {
      for (const a of [m.became, ...(m.became?.also ?? [])]) {
        if (!a?.quest || (a.kind !== "quest" && a.kind !== "steer")) continue
        if (!targets.has(a.quest)) targets.set(a.quest, new Set())
        targets.get(a.quest)!.add(m.id)
      }
    }
  }
  return new Set([...(q.notes ?? []), ...(q.better?.flatMap(b => b.notes ?? []) ?? []), ...(targets.get(q.id) ?? [])])
}

const follow = /^(Builds on quest|A follow-up to quest|The rest of quest) (\d+)(?= \("| "|, which)/
const fallback = "Follow-up quest"

export function canCopyQuest(q: Quest, seen = new Set<string>()): boolean {
  if (seen.has(q.id)) return false
  seen.add(q.id)
  const base = q.wish ?? q.goal
  const message = fallbackMessage(q)
  if (message !== undefined) {
    return [...linked(q)].some(id => get("message", id)?.text === message && knownNote(id, q.project))
  }
  if (q.title === base.replace(/\s+/g, " ").slice(0, 80).trim()) {
    const ids = [...linked(q)]
    if (ids.some(id => {
      const m = get("message", id)
      return !!m && m.text === base && !knownNote(id, q.project)
    })) return false
    // A missing non-wake source whose exact words also became both title and goal cannot be vouched for.
    if (ids.some(id => !get("message", id)) && q.words?.some(w => w === base || w.startsWith(`${base}\n[In reply to `))) return false
  }
  const n = /^Follow-up to quest (\d+):/.exec(q.title)?.[1] ?? follow.exec(base)?.[2]
  if (!n || q.title === fallback || q.title === `Rest of quest ${n}`) return true
  const prior = parent(q, n)
  return !!prior && canCopyQuest(prior, seen)
}

export const safeQuestTitle = (q: Quest) => canCopyQuest(q) ? q.title : fallback
export const questName = (q: Quest, label = "quest") => `${label} ${q.n}${canCopyQuest(q) ? ` ("${q.title}")` : ""}`

/** Old documents can embed an entire fallback title anywhere, including a citation label. */
export function copiedTitles(project: string) {
  if (!copied.has(project)) {
    const titles = all("quest").filter(q => q.project === project && q.title && q.title !== fallback && !canCopyQuest(q))
      .map(q => q.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length)
    copied.set(project, titles.length ? new RegExp(titles.join("|"), "g") : undefined)
  }
  return copied.get(project)
}

function knownReference(ref: Cite, project?: string) {
  if (ref.message) {
    const m = get("message", ref.message)
    if (!m || (project && m.project !== project) || m.wake || ownerOnlyMessage(m)) return false
  }
  if (ref.quest) {
    const q = get("quest", ref.quest)
    if (!q || (project && q.project !== project)) return false
    const view = memberText(q)
    if (ref.part === "asked") {
      const pieces = [view.title, view.goal, view.wish, ...(view.words ?? []), ...(view.better ?? []).flatMap(b => [b.text, b.words])]
      return pieces.some(text => text && standsInMarkdown(ref.text, text))
    }
    if (view.goal !== q.goal || view.title !== q.title || q.better?.some((b, i) => b.words !== view.better?.[i]?.words) || q.words?.some((w, i) => w !== view.words?.[i])
      || q.events?.some((e, i) => e.why !== view.events?.[i]?.why)) return false
  }
  return true
}

export function memberCite(c: Cite): Cite {
  if (!knownReference(c, c.project)) return { ...c, where: "Earlier note", text: neutral }
  const q = c.quest && get("quest", c.quest)
  return q && !canCopyQuest(q) ? { ...c, where: `Quest ${q.n}` } : c
}

export function knownNote(id: string, project: string): boolean {
  let m = get("message", id)
  if (!m || ownerOnlyMessage(m)) return false
  while (m) {
    if (m.wake || m.project !== project) return false
    if (m.cites?.some(c => !knownReference(c, project))) return false
    if (m.re?.quest && get("quest", m.re.quest)?.project !== project) return false
    m = m.re?.message ? get("message", m.re.message) : undefined
  }
  return true
}

// Compare both historical raw quotes and today's member quotes. Only return the rebuilt one.
function formatter(raw: boolean) {
  return questFormatter(m => {
    const re = m.re!
    const q = re.quest ? get("quest", re.quest) : undefined
    const note = re.message ? get("message", re.message) : undefined
    const view = q && (raw ? q : memberText(q))
    const shortWho = q && view ? `quest ${q.n} "${view.title}"`
      : re.from === "god" ? "God" : (re.by && (get("user", re.by)?.name || get("project", re.by)?.name)) || "Person"
    const rawText = view ? [view.title, view.goal].filter(Boolean).join("\n") : note?.text ?? ""
    const fileNames = [...new Set(note?.media ?? q?.media ?? [])].map(id => get("media", id)?.name ?? id)
    return { shortWho, rawText, fileNames }
  })
}

function publicPieces(q: Quest) {
  const words = new Map<string, string>(), events = new Map<string, string>(), changes = new Map<string, string>()
  const add = (raw: string, shown: string) => {
    const stored = (s: string) => hide(s).trim().slice(0, 20_000)
    const added = (s: string) => fitAddText(hide(s).trim())
    words.set(raw, shown)
    words.set(stored(raw), stored(shown))
    words.set(added(raw), added(shown))
    events.set(clean(added(raw), 300), clean(added(shown), 300))
    changes.set(clean(raw, 1_500), clean(shown, 1_500))
  }
  const notes = new Map<string, Message>()
  for (const id of linked(q)) {
    const m = get("message", id)
    if (m && knownNote(id, q.project)) notes.set(id, m)
  }
  const raw = formatter(true), shown = formatter(false)
  const group = (ms: Message[]) => {
    const text = shown.joinQuestWords(ms)
    add(text, text)
    if (ms.some(m => m.re?.quest)) add(raw.joinQuestWords(ms), text)
  }
  for (const m of notes.values()) group([m])
  for (const ids of [q.notes, ...(q.better?.map(b => b.notes) ?? [])]) {
    if (ids && ids.length > 1 && ids.every(id => notes.has(id))) group(ids.map(id => notes.get(id)!))
  }
  // Direct guest quest actions ("change" in asking state, "say" without God sorting) add words without a Message.
  const hasJoin = !!q.joinedFrom?.length || !!q.better?.some(b => b.from) || all("quest").some(o => o.project === q.project && o.joined === q.n)
  const privateBy = new Set<string>()
  for (const id of linked(q)) {
    const m = get("message", id)
    if (m?.by && !notes.has(id)) privateBy.add(m.by)
  }
  for (const e of q.events ?? []) {
    if (e.what !== "added" || !e.why || !e.who) continue
    const user = get("user", e.who)
    if (user?.role !== "guest") continue
    if (!e.direct && (hasJoin || privateBy.has(e.who))) continue
    const notePrefix = `Note from ${(user.name ?? "").replace(/\s+/g, " ").slice(0, 60).trim() || "a member"}: `
    for (const w of q.words ?? []) {
      if (q.better?.some(b => b.words === w)) continue
      const raw = w.startsWith(notePrefix) ? w.slice(notePrefix.length) : w
      if (clean(raw, 300) === e.why) {
        add(w, w)
        if (raw !== w) events.set(clean(raw, 300), clean(raw, 300))
      }
    }
  }
  return { words, events, changes }
}

function isHistoricalExplicit(q: Quest, text: string): boolean {
  if (!q.words?.length || q.words.length >= 30 || q.wordsCut) return false
  if (q.words.some(w => w === text || clean(w, 1_500) === text)) return false
  for (const id of linked(q)) {
    const m = get("message", id)
    if (!m || knownNote(id, q.project)) continue
    if (m.text === text || clean(m.text, 1_500) === text) return false
    const td = m.todo && get("todo", m.todo.id)
    if (td && (td.text === text || clean(td.text, 1_500) === text)) return false
    const orig = td?.from ? get("message", td.from) : undefined
    if (orig && (orig.text === text || clean(orig.text, 1_500) === text)) return false
  }
  return true
}

/** add() can copy the same source words into a task after the last task finished. */
export function memberBrief(q: Quest, brief: string) {
  const prefix = "This was added to the quest after the other tasks:\n"
  if (brief.startsWith(prefix)) return prefix + (publicPieces(q).words.get(brief.slice(prefix.length)) ?? neutral)
  if (q.small && (brief === q.goal || brief === q.wish)) return memberText(q).goal
  return brief
}

function memberWish(q: Quest, changes: Map<string, string>) {
  const base = q.wish ?? q.goal
  const end = stopped.exec(base)
  if (end) {
    const prior = parent(q, end[1]!)
    const name = prior ? questName(prior, "Quest") : `Quest ${end[1]}`
    return canCopyQuest(q) ? `${base.slice(0, end.index)}\n\n${name} wanted this and was stopped.` : `Quest ${end[1]} was stopped.`
  }
  const link = follow.exec(base)
  if (link) {
    const prior = parent(q, link[2]!)
    const name = prior ? questName(prior) : `quest ${link[2]}`
    if (link[1] === "The rest of quest") {
      const head = base.split("\n\nThe whole wish, to understand it")[0]!
      return prior ? `${head}\n\nThe whole wish, to understand it (what quest ${prior.n} did is no part of this one):\n${memberText(prior).goal}` : head
    }
    if (link[1] === "A follow-up to quest") {
      const addition = /, which (is on its way to the main branch|is going live|was taken back|is delivered|is stopped): ([\s\S]*)$/.exec(base)
      const text = addition && changes.get(addition[2]!)
      return text ? `A follow-up to ${name}, which ${addition![1]}: ${text}` : `A follow-up to ${name}.`
    }
    const match = /, which (is nearly live|is live|was delivered|was answered|was stopped)\.(?: (Public instruction|What is wanted now):\n([\s\S]*))?$/.exec(base)
    if (!match) return `Builds on ${name}.`
    const raw = match[3]
    const instruction = match[2] === "Public instruction"
      ? raw
      : raw && (changes.get(raw) ?? (isHistoricalExplicit(q, raw) ? raw : undefined))
    return `Builds on ${name}, which ${match[1]}.` + (instruction ? ` ${match[2]}:\n${instruction}` : "")
  }
  const same = /^Quest (\d+) \("[\s\S]*"\) was stopped\.$/.exec(base)
  if (same) {
    const prior = parent(q, same[1]!)
    return `${prior ? questName(prior, "Quest") : `Quest ${same[1]}`} was stopped.`
  }
  if (!canCopyQuest(q)) return "Follow-up from an owner note."
  const undo = /\n\nWhat quest (\d+) wanted:\n/.exec(base)
  if (undo && base.startsWith("Take out everything that quest ")) {
    const prior = parent(q, undo[1]!)
    const footer = base.lastIndexOf("\n\nFor the one who builds it:")
    const wish = prior ? undo[0] + memberText(prior).goal.slice(0, 1_500) : ""
    return base.slice(0, undo.index) + wish + (footer > undo.index ? base.slice(footer) : "")
  }
  if (!q.wish && base.startsWith("Improved. These newer words win")) return `Quest ${q.n}`
  return base.replace(/^Small things left from quest (\d+)(?: \("[^\n]*"\))?:$/gm, (_, n) => {
    const prior = parent(q, n)
    return `Small things left from ${prior ? questName(prior) : `quest ${n}`}:`
  })
}

export function memberText(q: Quest): SharedText {
  const cached = projected.get(q)
  if (cached) return cached
  projected.set(q, { title: fallback, goal: `Quest ${q.n}` })
  const pieces = publicPieces(q)
  const wish = memberWish(q, pieces.changes)
  const better = q.better?.map(({ notes: _, ...b }) => {
    let text = b.text
    const n = /^Quest (\d+)(?: \("[^\n]*"\))? is now part of this one\./.exec(text)?.[1]
    if (b.from || n) {
      const from = b.from ? get("quest", b.from) : parent(q, n!)
      text = from?.project === q.project
        ? `${questName(from, "Quest")} is now part of this one. It wants:\n${memberText(from).goal}`
        : n ? `Quest ${n} is now part of this one.` : neutral
    } else if (text === clean(b.words, 1_500) || text === b.words) {
      text = pieces.changes.get(text) ?? neutral
    }
    return { ...b, text, words: pieces.words.get(b.words) ?? neutral }
  })
  const result = {
    title: safeQuestTitle(q), goal: q.wish === undefined ? wish : whole(wish, better?.filter(b => b.text !== neutral) ?? []),
    ...(q.wish !== undefined && { wish }),
    words: q.words?.map(w => pieces.words.get(w) ?? neutral),
    notes: q.notes?.filter(id => knownNote(id, q.project)),
    better,
    events: q.events?.map(({ direct: _, ...e }) => {
      if (e.what !== "added") return decisionEvent(e, false)
      if (!e.why) return decisionEvent(e, false, true)
      const why = pieces.events.get(e.why)
      return decisionEvent({ ...e, why: why ?? neutral }, false, why !== e.why)
    }),
  }
  projected.set(q, result)
  return result
}
