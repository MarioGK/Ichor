import { buildsOnNumbers as parseDependencies } from "./builds-on.ts"
import { ownWords } from "./cut.ts"
import type { Quest, QuestState } from "./types.ts"

export function buildsOnNumbers(q: Pick<Quest, "n" | "title" | "goal" | "words" | "whole">): number[] {
  return parseDependencies({ ...q, words: ownWords(q) })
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
  buildsOn?: number[]
  begun?: boolean
  first?: { at: number; with: number[] }
  firstFor?: number
  archived?: boolean
}

export type FirstGroup<T extends FirstQuest = FirstQuest> = {
  marked?: T
  groupIds: Set<string>
  movedUpIds: Set<string>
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

export function canMarkFirst(q: Pick<Quest, "state">): boolean {
  return q.state !== "pushing" && q.state !== "going" && q.state !== "delivered" && q.state !== "stopped"
}

export function isOpenDep(q: Pick<FirstQuest, "state" | "pushed">): boolean {
  return !isEnded(q.state) && !(q.state === "stuck" && !!q.pushed)
}

export function hasStarted(q: Pick<FirstQuest, "state" | "begun">): boolean {
  if (q.begun) return true
  return q.state === "judging"
    || q.state === "push?"
    || q.state === "pushing"
    || q.state === "going"
    || q.state === "delivered"
    || q.state === "stopped"
}

function canMoveUp(q: Pick<FirstQuest, "state" | "begun">): boolean {
  if (hasStarted(q)) return false
  return q.state === "posted" || q.state === "planning" || q.state === "working"
}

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

export function firstGroup<T extends FirstQuest>(
  quests: readonly T[],
  opts?: { archived?: ReadonlySet<string> },
): FirstGroup<T> {
  const marked = pickFirst(quests, opts)
  if (!marked) {
    return { marked: undefined, groupIds: new Set(), movedUpIds: new Set(), movedUpNums: [] }
  }
  return dependencyGroup(marked, quests, opts)
}

export function dependencyGroup<T extends FirstQuest>(
  marked: T, quests: readonly T[], opts?: { archived?: ReadonlySet<string> },
): FirstGroup<T> {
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
