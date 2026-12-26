/** Source checks for the text shared with members. Never infer a message id from its words. */
import { all, get } from "./store.ts"
import type { Cite, Message, Quest } from "./types.ts"

const neutral = "Something was added"
const isOwners = (m: Message) =>
  m.suggest?.kind === "rule" || m.suggest?.kind === "skill" || !!m.todo || !!m.todos || !!m.todoOnly

/** A missing reply target cannot vouch for the quote saved with the reply. */
export function ownerOnlyMessage(m: Message): boolean {
  const seen = new Set<string>()
  for (;;) {
    if (isOwners(m) || seen.has(m.id)) return true
    if (!m.re?.message) return false
    seen.add(m.id)
    const parent = get("message", m.re.message)
    if (!parent || parent.wake) return true
    m = parent
  }
}

type Source = { certain: boolean; copied: boolean; title: string; goal: string }
let sources = new WeakMap<Quest, Source>()
let targets: Set<string> | undefined
let numbers: Map<number, Quest> | undefined
let joins: Map<number, string[]> | undefined

export function clearPrivacyCache(kind: "message" | "quest") {
  sources = new WeakMap()
  if (kind === "message") targets = undefined
  else numbers = joins = undefined
}

// Before steers recorded notes, the message could be the only end of the link.
function privateTargets() {
  if (targets) return targets
  targets = new Set()
  for (const m of all("message")) {
    if (m.wake || !ownerOnlyMessage(m)) continue
    if (!m.became && m.quest) targets.add(m.quest)
    for (const a of [m.became, ...(m.became?.also ?? [])]) {
      if (a?.quest && (a.kind === "quest" || a.kind === "steer")) targets.add(a.quest)
    }
  }
  return targets
}

function indexQuests() {
  if (numbers && joins) return { numbers, joins }
  numbers = new Map()
  joins = new Map()
  for (const q of all("quest")) {
    numbers.set(q.n, q)
    if (q.joined !== undefined) joins.set(q.joined, [...(joins.get(q.joined) ?? []), q.id])
  }
  return { numbers, joins }
}

function knownReference(ref: Pick<Cite, "message" | "quest">, project?: string) {
  if (ref.message) {
    const m = get("message", ref.message)
    if (!m || (project && m.project !== project) || m.wake || ownerOnlyMessage(m)) return false
  }
  if (ref.quest) {
    const q = get("quest", ref.quest)
    if (!q || (project && q.project !== project) || !source(q).certain) return false
  }
  return true
}

/** A stored citation can retain both the old title and a passage from the old timeline. */
export function memberCite(c: Cite): Cite {
  return knownReference(c, c.project) ? c : { ...c, where: "Earlier note", text: neutral }
}

function knownNote(id: string, project: string): boolean {
  let m = get("message", id)
  if (!m || ownerOnlyMessage(m)) return false
  while (m) {
    if (m.wake || m.project !== project) return false
    if (m.cites?.some(c => !knownReference(c, project))) return false
    if (m.re?.quest && !knownReference({ quest: m.re.quest }, project)) return false
    m = m.re?.message ? get("message", m.re.message) : undefined
  }
  return true
}

/** Old Again erased the join link, leaving an added event without a corresponding improvement. */
export function hasUnlinkedAddition(q: Quest) {
  if (q.unlinkedAddition) return true
  if (q.wish === undefined && !q.better) return false
  const added = q.events?.filter(e => e.what === "added").length ?? 0
  return added > (q.better?.length ?? 0)
}

function knownSources(q: Quest, inherited: boolean) {
  if (hasUnlinkedAddition(q)) return false
  const parents = new Set([...(q.joinedFrom ?? []), ...(indexQuests().joins.get(q.n) ?? [])])
  if (q.part?.from) parents.add(q.part.from)
  const ids = new Set(q.notes)
  for (const b of q.better ?? []) {
    if (b.from) parents.add(b.from)
    else if (!b.notes?.length) return false
    for (const id of b.notes ?? []) ids.add(id)
  }
  if (!q.notes?.length && (inherited || parents.size || q.joined !== undefined)) return false
  if (privateTargets().has(q.id)) return false
  for (const id of ids) if (!knownNote(id, q.project)) return false
  for (const id of parents) {
    const parent = get("quest", id)
    if (!parent || parent.project !== q.project || !source(parent).certain) return false
  }
  return true
}

// These are the formats emitted by improve, same, add and nextQuest. Only the
// number identifies the parent. Its title can contain quotes or be cut short.
function source(q: Quest): Source {
  const cached = sources.get(q)
  if (cached) return cached
  const fallback = { certain: false, copied: true, title: "Follow-up quest", goal: "Follow-up from an owner note." }
  sources.set(q, fallback) // Cycles are uncertain.
  const base = q.wish ?? q.goal
  const follow = /^(?:Builds on quest|A follow-up to quest|The rest of quest) (\d+)(?= \("| "|, which)/.exec(base)
  const same = /^Follow-up to quest (\d+):/.exec(q.title)
  const near = /\n\nNear(?: to|:) quest (\d+)\b/.exec(base)
  const stopped = /\n\nQuest (\d+) \("[\s\S]*"\) wanted this and was stopped\.$/.exec(base)
  const link = follow ?? same ?? stopped ?? near
  const parent = link && indexQuests().numbers.get(Number(link[1]))
  const prior = parent && parent.project === q.project ? source(parent) : undefined
  const certain = knownSources(q, !!link) && (!link || !!prior?.certain)
  const inheritedTitle = same || (follow && !base.startsWith(`Builds on quest ${follow[1]},`))
  const copied = (!!inheritedTitle && (!prior || prior.copied)) || base.startsWith("To-do [")
    || ((!certain || !q.notes?.length) && base.replace(/\s+/g, " ").startsWith(q.title))
  let goal = base
  if (copied) {
    goal = link ? `Follow-up to quest ${link[1]}.` : fallback.goal
  } else if (!certain && !q.wish && base.startsWith("Improved. These newer words win")) {
    goal = `Quest ${q.n}`
  } else if (!certain && follow) {
    if (base.startsWith("The rest of quest ")) {
      goal = base.split("\n\nThe whole wish, to understand it")[0]!
    } else if (base.startsWith("Builds on quest ")) {
      goal = base.split(" What is wanted now:\n")[0]!
    } else goal = `Follow-up to quest ${follow[1]}.`
  } else if (stopped && !prior?.certain) {
    goal = base.slice(0, stopped.index)
  } else if (near && !prior?.certain) {
    goal = base.slice(0, near.index)
  }
  const result = { certain: certain && !copied, copied, title: copied ? fallback.title : q.title, goal }
  sources.set(q, result)
  return result
}

export const safeQuestTitle = (q: Quest) => source(q).title
export const canCopyQuest = (q: Quest) => source(q).certain

export function memberText(q: Quest) {
  const { certain, title, goal } = source(q)
  const { words, notes, events, better, wish } = q
  if (certain) return {
    title, goal: q.goal, words, notes, events, wish,
    better: better?.map(({ notes: _, ...entry }) => entry),
  }
  return {
    title, goal,
    ...(wish !== undefined && { wish: goal }),
    words: words?.map(() => neutral),
    better: better?.map(({ at, by, from }) => ({ at, by, from, text: neutral, words: "" })),
    events: events?.map(e => e.what === "added" ? { ...e, why: neutral } : e),
  }
}
