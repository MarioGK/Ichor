/**
 * Pure logic for "This one first": choosing the single active marked quest across all projects,
 * finding its transitive open dependencies without touching `behind`, ordering the group,
 * and computing minimal document updates. No store, no git.
 */
import { ownWords } from "./cut.ts"
import type { Quest, QuestState } from "./types.ts"

const BUILDS_ON_SP = "[ \\t]+"
const BUILDS_ON_OPT_SP = "[ \\t]*"
const BUILDS_ON_WORD = "(?!(?:if|whether|when|while|why|how|where|se|quando|enquanto|porque|como|onde|quests?)(?![\\p{L}\\p{N}]))[\\p{L}\\p{N}'’-]+"
const BUILDS_ON_CUE = [
  `(?:build(?:s|ing)?|built)${BUILDS_ON_SP}(?:on(?:${BUILDS_ON_SP}top${BUILDS_ON_SP}of)?|upon|off(?:${BUILDS_ON_SP}of)?)`,
  `on${BUILDS_ON_SP}top${BUILDS_ON_SP}of`,
  `bas(?:e|es|ed|ing)${BUILDS_ON_SP}(?:(?:this|it)${BUILDS_ON_SP})?(?:on|upon)`,
  `depend(?:s|ing|ed|ent)?${BUILDS_ON_SP}(?:on|upon)`,
  `comes?${BUILDS_ON_SP}after`,
  `follow(?:s|ing)?${BUILDS_ON_SP}up${BUILDS_ON_SP}on`,
  `em${BUILDS_ON_SP}cima${BUILDS_ON_SP}d(?:e|[ao]s?)`,
  `basead[oa]s?${BUILDS_ON_SP}(?:em|n[ao]s?)`,
  `base(?:ar|ia|ie|ando)(?:-se)?${BUILDS_ON_SP}(?:em|n[ao]s?)`,
  `com${BUILDS_ON_SP}base${BUILDS_ON_SP}(?:em|n[ao]s?)`,
  `constr(?:u(?:ir|a|am|o|indo|[ií]d[oa]s?)|[oó](?:i|em))${BUILDS_ON_SP}(?:sobre|em${BUILDS_ON_SP}cima${BUILDS_ON_SP}d(?:e|[ao]s?))`,
  `a${BUILDS_ON_SP}partir${BUILDS_ON_SP}d(?:e|[ao]s?)`,
  `partindo${BUILDS_ON_SP}d(?:e|[ao]s?)`,
  `depend(?:e|em|er|endo|ente|entes)${BUILDS_ON_SP}d(?:e|[ao]s?)`,
  `v(?:em|êm|ir|indo)${BUILDS_ON_SP}(?:depois${BUILDS_ON_SP}d(?:e|[ao]s?)|ap[oó]s)`,
].join("|")
const BUILDS_ON_NUM = "\\d+(?![\\p{L}\\p{N}]|\\.\\d)"
const BUILDS_ON_SEP = `(?:${BUILDS_ON_OPT_SP},${BUILDS_ON_OPT_SP}(?:(?:and|e)${BUILDS_ON_SP})?|${BUILDS_ON_SP}(?:and|e|&|\\+)${BUILDS_ON_SP}|${BUILDS_ON_OPT_SP}[&+]${BUILDS_ON_OPT_SP})`
const BUILDS_ON_ITEM_PREP = `(?:(?:the|a|o|as|os|on|upon|of|from|in|n[ao]s?|d[ao]s?|em)${BUILDS_ON_SP}){0,2}`
const BUILDS_ON_QUEST_ITEM = `${BUILDS_ON_ITEM_PREP}quests?(?:${BUILDS_ON_SP}#?|#)${BUILDS_ON_NUM}`
const BUILDS_ON_HASH_ITEM = `${BUILDS_ON_ITEM_PREP}#${BUILDS_ON_NUM}`
const BUILDS_ON_QUEST_BRIDGE = `(?:${BUILDS_ON_SP}${BUILDS_ON_WORD}){0,4}?`
const BUILDS_ON_HASH_BRIDGE = `(?:(?:${BUILDS_ON_SP}${BUILDS_ON_WORD}){0,3}?${BUILDS_ON_SP}(?:the|a|o|as|os|of|from|d[ao]s?)(?![\\p{L}\\p{N}]))?`
const BUILDS_ON_QUEST_LIST = `quests?(?:${BUILDS_ON_SP}#?|#)${BUILDS_ON_NUM}(?:${BUILDS_ON_SEP}(?:${BUILDS_ON_QUEST_ITEM}|${BUILDS_ON_HASH_ITEM}|#?${BUILDS_ON_NUM}))*`
const BUILDS_ON_HASH_LIST = `#${BUILDS_ON_NUM}(?:${BUILDS_ON_SEP}(?:${BUILDS_ON_QUEST_ITEM}|${BUILDS_ON_HASH_ITEM}))*`
const BUILDS_ON = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${BUILDS_ON_CUE})(?:${BUILDS_ON_QUEST_BRIDGE}${BUILDS_ON_SP}(${BUILDS_ON_QUEST_LIST})|${BUILDS_ON_HASH_BRIDGE}${BUILDS_ON_SP}(${BUILDS_ON_HASH_LIST}))|\\bichor\\/q(\\d+)(?![\\w-])`,
  "giu",
)

/** Earlier quest numbers named in a quest's title, goal or added words. */
export function buildsOnNumbers(q: Pick<Quest, "n" | "title" | "goal" | "words" | "whole">): number[] {
  const text = [q.title, q.goal, ...ownWords(q)].filter(Boolean).join("\n")
  const out = new Set<number>()
  for (const m of text.matchAll(BUILDS_ON)) {
    const raw = m[3] ? [m[3]] : ((m[1] ?? m[2] ?? "").match(/\d+/g) ?? [])
    for (const s of raw) {
      const n = Number(s)
      if (Number.isInteger(n) && n > 0 && n < q.n) out.add(n)
    }
  }
  return [...out].sort((a, b) => a - b)
}

export type FirstQuest = {
  id: string
  n: number
  project: string
  state: QuestState
  pushed?: number
  anyway?: boolean
  small?: boolean
  after?: number[]
  title?: string
  goal?: string
  words?: string[]
  whole?: number
  /** Precomputed buildsOn numbers; when omitted, computed from title/goal/words. */
  buildsOn?: number[]
  /** True when the quest has begun work (hasBegun or `began !== undefined`). */
  begun?: boolean
  first?: { at: number; with: number[] }
  firstFor?: number
  archived?: boolean
}

export type FirstGroup<T extends FirstQuest = FirstQuest> = {
  marked?: T
  /** All open quests in the priority chain (marked quest + transitive open dependencies in the same project). */
  groupIds: Set<string>
  /** Open dependencies that have not begun yet and moved up with the marked quest. */
  movedUpIds: Set<string>
  /** Sorted quest numbers of `movedUpIds`. */
  movedUpNums: number[]
}

export type FirstUpdate = {
  id: string
  first: Quest["first"]
  firstFor: Quest["firstFor"]
}

export type FirstSync<T extends FirstQuest = FirstQuest> = FirstGroup<T> & {
  markedId?: string
  updates: FirstUpdate[]
}

const isEnded = (state: QuestState) => state === "delivered" || state === "stopped"

/** Whether a quest can receive the `first` action: open and not pushing, going, delivered or stopped. */
export function canMarkFirst(q: Pick<Quest, "state">): boolean {
  return q.state !== "pushing" && q.state !== "going" && q.state !== "delivered" && q.state !== "stopped"
}

/** Open dependency rule matching buildOnBlockers and namedBlockers. */
export function isOpenDep(q: Pick<FirstQuest, "state" | "pushed">): boolean {
  return !isEnded(q.state) && !(q.state === "stuck" && !!q.pushed)
}

/** Whether a quest has already begun execution (running or past working). */
export function hasStarted(q: Pick<FirstQuest, "state" | "begun">): boolean {
  if (q.begun) return true
  return q.state === "judging"
    || q.state === "push?"
    || q.state === "pushing"
    || q.state === "going"
    || q.state === "delivered"
    || q.state === "stopped"
}

/** Whether a quest in the dependency chain counts as "moved up" (has not begun and is waiting in line). */
function canMoveUp(q: Pick<FirstQuest, "state" | "begun">): boolean {
  if (hasStarted(q)) return false
  return q.state === "posted" || q.state === "planning" || q.state === "working"
}

/** Picks the single active marked quest across all projects: newest `first.at` wins. */
export function pickFirst<T extends Pick<FirstQuest, "id" | "n" | "project" | "state" | "first" | "archived">>(
  quests: readonly T[],
  opts?: { archived?: ReadonlySet<string> },
): T | undefined {
  let best: T | undefined
  for (const q of quests) {
    if (!q.first || isEnded(q.state) || q.archived || opts?.archived?.has(q.project)) continue
    if (
      !best
      || q.first.at > best.first!.at
      || (q.first.at === best.first!.at && (q.n > best.n || (q.n === best.n && q.id.localeCompare(best.id) > 0)))
    ) {
      best = q
    }
  }
  return best
}

/** Direct open dependencies of `q` within its project from `buildsOn` and `after` (never from `behind`). */
export function directDeps<T extends FirstQuest>(q: T, openByN: ReadonlyMap<number, T>): T[] {
  if (q.small || q.anyway) return []
  const wordsNums = q.buildsOn !== undefined
    ? q.buildsOn
    : (q.title !== undefined || q.goal !== undefined || q.words !== undefined)
      ? buildsOnNumbers({ n: q.n, title: q.title ?? "", goal: q.goal ?? "", words: q.words, whole: q.whole })
      : []
  const out: T[] = []
  const seen = new Set<number>()
  for (const n of wordsNums) {
    if (!Number.isInteger(n) || n <= 0 || n >= q.n || seen.has(n)) continue
    const o = openByN.get(n)
    if (o && !o.small && o.id !== q.id) { seen.add(n); out.push(o) }
  }
  for (const n of q.after ?? []) {
    if (!Number.isInteger(n) || n <= 0 || n === q.n || seen.has(n)) continue
    const o = openByN.get(n)
    if (o && !o.small && o.id !== q.id) { seen.add(n); out.push(o) }
  }
  return out.sort((a, b) => a.n - b.n)
}

/**
 * Resolves the single active marked quest, its transitive open dependency group (guarded against circles),
 * and the subset of dependencies that have not begun and therefore "moved up".
 */
export function firstGroup<T extends FirstQuest>(
  quests: readonly T[],
  opts?: { archived?: ReadonlySet<string> },
): FirstGroup<T> {
  const marked = pickFirst(quests, opts)
  if (!marked) {
    return { marked: undefined, groupIds: new Set(), movedUpIds: new Set(), movedUpNums: [] }
  }
  const openByN = new Map<number, T>()
  for (const o of quests) {
    if (o.project !== marked.project || o.archived || opts?.archived?.has(o.project)) continue
    if (isOpenDep(o)) openByN.set(o.n, o)
  }

  const groupIds = new Set<string>([marked.id])
  const queue: T[] = [marked]
  const movedUp: T[] = []

  while (queue.length) {
    const cur = queue.shift()!
    for (const dep of directDeps(cur, openByN)) {
      if (groupIds.has(dep.id)) continue
      groupIds.add(dep.id)
      queue.push(dep)
      if (canMoveUp(dep)) movedUp.push(dep)
    }
  }

  movedUp.sort((a, b) => a.n - b.n)
  return {
    marked,
    groupIds,
    movedUpIds: new Set(movedUp.map(o => o.id)),
    movedUpNums: movedUp.map(o => o.n),
  }
}

/**
 * Orders quests in the priority group so blockers always come before the quests that wait for them,
 * using `cmp` for independent quests and to break circles cleanly.
 */
export function orderGroup<T extends FirstQuest>(
  members: readonly T[],
  allQuests: readonly T[],
  cmp: (a: T, b: T) => number,
): T[] {
  if (members.length <= 1) return [...members]
  const memberIds = new Set(members.map(m => m.id))
  const byProjectN = new Map<string, Map<number, T>>()
  for (const o of allQuests) {
    if (!isOpenDep(o)) continue
    let map = byProjectN.get(o.project)
    if (!map) { map = new Map(); byProjectN.set(o.project, map) }
    map.set(o.n, o)
  }

  // Build transitive in-group dependency sets so indirect blockers (through an intermediate quest not in `members`)
  // still come before their dependents.
  const depsOf = new Map<string, Set<string>>()
  for (const m of members) {
    const openByN = byProjectN.get(m.project) ?? new Map<number, T>()
    const reachable = new Set<string>()
    const visited = new Set<string>([m.id])
    const stack: T[] = [m]
    while (stack.length) {
      const cur = stack.pop()!
      for (const dep of directDeps(cur, openByN)) {
        if (visited.has(dep.id)) continue
        visited.add(dep.id)
        if (memberIds.has(dep.id)) reachable.add(dep.id)
        stack.push(dep)
      }
    }
    depsOf.set(m.id, reachable)
  }

  const remaining = new Map(members.map(m => [m.id, m]))
  const placed = new Set<string>()
  const out: T[] = []

  while (remaining.size) {
    const ready: T[] = []
    for (const m of remaining.values()) {
      const deps = depsOf.get(m.id)!
      let blocked = false
      for (const d of deps) {
        if (!placed.has(d)) { blocked = true; break }
      }
      if (!blocked) ready.push(m)
    }
    const pool = ready.length ? ready : [...remaining.values()]
    pool.sort(cmp)
    const pick = pool[0]!
    out.push(pick)
    placed.add(pick.id)
    remaining.delete(pick.id)
  }

  return out
}

const sameNums = (a?: readonly number[], b?: readonly number[]) =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i])

const sameFirst = (a: Quest["first"], b: Quest["first"]) =>
  a === b || (!!a && !!b && a.at === b.at && sameNums(a.with, b.with))

/**
 * Computes the exact minimal document updates needed so only one quest across all projects holds `first`,
 * its `first.with` matches unbegun open dependencies, and `firstFor` matches those dependencies.
 * Archived quests are left untouched unless another active mark supersedes them? Wait: only non-archived
 * quests are updated unless they hold a stale mark on an ended quest.
 */
export function syncFirstPlan<T extends FirstQuest>(
  quests: readonly T[],
  opts?: { archived?: ReadonlySet<string> },
): FirstSync<T> {
  const group = firstGroup(quests, opts)
  const marked = group.marked
  const updates: FirstUpdate[] = []

  for (const q of quests) {
    const isArchived = !!(q.archived || opts?.archived?.has(q.project))
    const nextFirst: Quest["first"] = marked && q.id === marked.id
      ? { at: marked.first!.at, with: group.movedUpNums }
      : undefined
    const nextFirstFor: Quest["firstFor"] = marked && group.movedUpIds.has(q.id)
      ? marked.n
      : undefined
    // Do not touch archived quests unless they still carry a mark while another quest is active or ended.
    if (isArchived && q.first === undefined && q.firstFor === undefined) continue
    if (!sameFirst(q.first, nextFirst) || q.firstFor !== nextFirstFor) {
      updates.push({ id: q.id, first: nextFirst, firstFor: nextFirstFor })
    }
  }

  return {
    ...group,
    markedId: marked?.id,
    updates,
  }
}

/**
 * Computes the synchronous updates for `act(q, "first")`:
 * - no-op when disallowed or already the sole active mark with up-to-date `with`/`firstFor`
 * - otherwise sets `first` on `targetId`, removes `first` from every other quest of every project,
 *   and updates `first.with` and `firstFor` in one pass.
 */
export function markFirstPlan<T extends FirstQuest>(
  targetId: string,
  quests: readonly T[],
  now: number,
  opts?: { archived?: ReadonlySet<string> },
): { changed: boolean; markedId?: string; updates: FirstUpdate[] } {
  const target = quests.find(q => q.id === targetId)
  if (!target || !canMarkFirst(target) || target.archived || opts?.archived?.has(target.project)) {
    return { changed: false, updates: [] }
  }
  const current = pickFirst(quests, opts)
  if (current?.id === target.id) {
    // Already the active marked quest: only clean up if there happened to be a duplicate mark in the store.
    const extras = quests.some(q => q.id !== target.id && q.first !== undefined)
    if (!extras) return { changed: false, markedId: target.id, updates: [] }
  }
  let maxAt = now
  for (const q of quests) {
    if (q.first && q.first.at >= maxAt) maxAt = q.first.at + 1
  }
  const nextQuests = quests.map(q =>
    q.id === target.id
      ? { ...q, first: { at: maxAt, with: [] as number[] }, firstFor: undefined }
      : q.first !== undefined
        ? { ...q, first: undefined }
        : q,
  )
  const group = firstGroup(nextQuests, opts)
  const marked = group.marked
  const updates: FirstUpdate[] = []
  for (const q of quests) {
    const nextFirst: Quest["first"] = marked && q.id === marked.id
      ? { at: maxAt, with: group.movedUpNums }
      : undefined
    const nextFirstFor: Quest["firstFor"] = marked && group.movedUpIds.has(q.id)
      ? marked.n
      : undefined
    if (!sameFirst(q.first, nextFirst) || q.firstFor !== nextFirstFor) {
      updates.push({ id: q.id, first: nextFirst, firstFor: nextFirstFor })
    }
  }
  return { changed: updates.length > 0, markedId: marked?.id, updates }
}
