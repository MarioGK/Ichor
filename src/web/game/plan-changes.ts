/** Pure comparison of a complete plan review with the last review the user opened. */
import type { PlanBrief, PlanDraft, PlanReply, PlanTurn } from "../../plan-draft.ts"
import { hasPlanDecisionFields } from "../../plan-questions.ts"

export type PlanChange = {
  kind: "added" | "revised" | "dropped" | "check"
  title: string
  before?: string
  after?: string
}
export type PlanComparison = { base: number; current: number; changes: PlanChange[] }

type Review = PlanReply & { briefs: PlanBrief[]; proof: string }
type GoalChange = Pick<PlanChange, "kind" | "before" | "after">

const MAX_GOAL_LINES = 120
const MAX_TEXT = 20_000
const CUT = "\n[…cut]"
const WHOLE_PROOF = "Overall proof"

function bound(value: string): string {
  return value.length <= MAX_TEXT ? value : value.slice(0, MAX_TEXT) + CUT
}

function briefKey(brief: PlanBrief): string {
  return brief.project + "\0" + brief.title.toLowerCase()
}

function isReview(reply: PlanReply | undefined): reply is Review {
  if (!reply || typeof reply !== "object" || reply.phase !== "review") return false
  if (hasPlanDecisionFields(reply)) return false
  if (typeof reply.proof !== "string" || !reply.proof.trim()) return false
  if (!Array.isArray(reply.briefs) || !reply.briefs.length || reply.briefs.length > 12) return false
  const keys = new Set<string>()
  for (const [index, brief] of reply.briefs.entries()) {
    if (!brief || typeof brief !== "object") return false
    if (typeof brief.project !== "string" || !brief.project.trim()) return false
    if (typeof brief.title !== "string" || !brief.title.trim()) return false
    if (typeof brief.goal !== "string" || !brief.goal.trim()) return false
    if (typeof brief.proof !== "string" || !brief.proof.trim()) return false
    if (brief.reviewOnly !== undefined && typeof brief.reviewOnly !== "boolean") return false
    if (!Array.isArray(brief.after) || brief.after.some(n => !Number.isInteger(n) || n < 0 || n >= index)) return false
    if (new Set(brief.after).size !== brief.after.length) return false
    const key = briefKey(brief)
    if (keys.has(key)) return false
    keys.add(key)
  }
  return true
}

function lastReview(turns: PlanTurn[]): number | undefined {
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index]?.reply?.phase === "review") return index
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

function addEdge(map: Map<number, Set<number>>, from: number, to: number) {
  const set = map.get(from)
  if (set) set.add(to)
  else map.set(from, new Set([to]))
}

function matchBriefs(before: PlanBrief[], after: PlanBrief[]) {
  const oldToNew = new Map<number, number>()
  const newToOld = new Map<number, number>()
  const oldByKey = new Map<string, number[]>()
  const newByKey = new Map<string, number[]>()
  before.forEach((brief, index) => push(oldByKey, briefKey(brief), index))
  after.forEach((brief, index) => push(newByKey, briefKey(brief), index))
  for (const [key, olds] of oldByKey) {
    const news = newByKey.get(key)
    if (olds.length === 1 && news?.length === 1) {
      oldToNew.set(olds[0]!, news[0]!)
      newToOld.set(news[0]!, olds[0]!)
    }
  }
  const oldLeft = before.map((_, index) => index).filter(index => !oldToNew.has(index))
  const newLeft = after.map((_, index) => index).filter(index => !newToOld.has(index))
  const oldEdges = new Map<number, Set<number>>()
  const newEdges = new Map<number, Set<number>>()
  for (const oldIndex of oldLeft) {
    const old = before[oldIndex]!
    for (const newIndex of newLeft) {
      const next = after[newIndex]!
      if (old.title === next.title || old.goal === next.goal || old.proof === next.proof) {
        addEdge(oldEdges, oldIndex, newIndex)
        addEdge(newEdges, newIndex, oldIndex)
      }
    }
  }
  const seenOld = new Set<number>()
  const seenNew = new Set<number>()
  for (const start of oldLeft) {
    if (seenOld.has(start) || !oldEdges.has(start)) continue
    const olds: number[] = []
    const news: number[] = []
    const queue: [boolean, number][] = [[true, start]]
    seenOld.add(start)
    while (queue.length) {
      const [isOld, index] = queue.pop()!
      if (isOld) {
        olds.push(index)
        for (const next of oldEdges.get(index) ?? []) {
          if (seenNew.has(next)) continue
          seenNew.add(next)
          queue.push([false, next])
        }
      } else {
        news.push(index)
        for (const oldIndex of newEdges.get(index) ?? []) {
          if (seenOld.has(oldIndex)) continue
          seenOld.add(oldIndex)
          queue.push([true, oldIndex])
        }
      }
    }
    // Only a single old and single new brief in the component makes a rename unambiguous.
    if (olds.length === 1 && news.length === 1) {
      oldToNew.set(olds[0]!, news[0]!)
      newToOld.set(news[0]!, olds[0]!)
    }
  }
  return { oldToNew, newToOld }
}

function lines(goal: string): string[] {
  return goal.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
}

function tokens(line: string): string[] {
  return [...new Set(line.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])]
}

function similarity(a: string, b: string): number {
  const left = tokens(a)
  const right = tokens(b)
  if (!left.length || !right.length) return 0
  const words = new Set(left)
  let shared = 0
  for (const word of right) if (words.has(word)) shared++
  return (2 * shared) / (left.length + right.length)
}

function goalChanges(before: string, after: string): GoalChange[] {
  if (before === after) return []
  const oldLines = lines(before)
  const newLines = lines(after)
  // Very long goals stay one bounded change instead of reporting hundreds of lines.
  if (oldLines.length > MAX_GOAL_LINES || newLines.length > MAX_GOAL_LINES) {
    return [{ kind: "revised", before: bound(before), after: bound(after) }]
  }
  const newByText = new Map<string, number[]>()
  newLines.forEach((line, index) => push(newByText, line, index))
  const oldExact = new Array<boolean>(oldLines.length).fill(false)
  const newExact = new Array<boolean>(newLines.length).fill(false)
  for (const [index, line] of oldLines.entries()) {
    const match = newByText.get(line)?.pop()
    if (match !== undefined) {
      oldExact[index] = true
      newExact[match] = true
    }
  }
  const oldLeft = oldLines.map((_, index) => index).filter(index => !oldExact[index])
  const newLeft = newLines.map((_, index) => index).filter(index => !newExact[index])
  const candidates: { oldIndex: number; newIndex: number; score: number }[] = []
  for (const oldIndex of oldLeft) {
    for (const newIndex of newLeft) {
      const score = similarity(oldLines[oldIndex]!, newLines[newIndex]!)
      if (score >= 0.2) candidates.push({ oldIndex, newIndex, score })
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.oldIndex - b.oldIndex || a.newIndex - b.newIndex)
  const pairedOld = new Map<number, number>()
  const pairedNew = new Set<number>()
  for (const candidate of candidates) {
    if (pairedOld.has(candidate.oldIndex) || pairedNew.has(candidate.newIndex)) continue
    pairedOld.set(candidate.oldIndex, candidate.newIndex)
    pairedNew.add(candidate.newIndex)
  }
  const changes: GoalChange[] = []
  for (const [index, line] of oldLines.entries()) {
    if (oldExact[index]) continue
    const match = pairedOld.get(index)
    if (match === undefined) changes.push({ kind: "dropped", before: bound(line) })
    else changes.push({ kind: "revised", before: bound(line), after: bound(newLines[match]!) })
  }
  for (const [index, line] of newLines.entries()) {
    if (!newExact[index] && !pairedNew.has(index)) changes.push({ kind: "added", after: bound(line) })
  }
  return changes
}

function reviewOnly(value: PlanBrief): string {
  return value.reviewOnly ? "Research only" : "Standard"
}

function compareReviews(before: Review, after: Review): PlanChange[] {
  const changes: PlanChange[] = []
  const { oldToNew, newToOld } = matchBriefs(before.briefs, after.briefs)
  const oldTokens = before.briefs.map((_, index) => oldToNew.has(index) ? "m:" + index : "o:" + index)
  const newTokens = after.briefs.map((_, index) => {
    const oldIndex = newToOld.get(index)
    return oldIndex === undefined ? "n:" + index : "m:" + oldIndex
  })
  const oldLabel = (token: string) => {
    const index = Number(token.slice(2))
    return before.briefs[index]!.title
  }
  const newLabel = (token: string) => {
    const index = Number(token.slice(2))
    if (!token.startsWith("m:")) return after.briefs[index]!.title
    const newIndex = oldToNew.get(index)
    return after.briefs[newIndex ?? index]!.title
  }
  const dependencyText = (tokens: string[], label: (token: string) => string) => {
    const names = [...new Set(tokens)].map(label).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
    return names.length ? names.join(", ") : "None"
  }
  for (const [newIndex, brief] of after.briefs.entries()) {
    const oldIndex = newToOld.get(newIndex)
    if (oldIndex === undefined) {
      changes.push({ kind: "added", title: brief.title, after: bound(brief.goal) })
      continue
    }
    const oldBrief = before.briefs[oldIndex]!
    const title = brief.title
    if (oldBrief.title !== brief.title) changes.push({ kind: "revised", title, before: bound(oldBrief.title), after: bound(brief.title) })
    if (oldBrief.project !== brief.project) changes.push({ kind: "revised", title, before: bound(oldBrief.project), after: bound(brief.project) })
    if (!!oldBrief.reviewOnly !== !!brief.reviewOnly) {
      changes.push({ kind: "revised", title, before: reviewOnly(oldBrief), after: reviewOnly(brief) })
    }
    for (const part of goalChanges(oldBrief.goal, brief.goal)) changes.push({ ...part, title })
    const oldDependencies = oldBrief.after.map(index => oldTokens[index]!).sort()
    const newDependencies = brief.after.map(index => newTokens[index]!).sort()
    if (oldDependencies.length !== newDependencies.length || oldDependencies.some((token, index) => token !== newDependencies[index])) {
      changes.push({
        kind: "revised", title,
        before: dependencyText(oldDependencies, oldLabel),
        after: dependencyText(newDependencies, newLabel),
      })
    }
    if (oldBrief.proof !== brief.proof) {
      changes.push({ kind: "check", title, before: bound(oldBrief.proof), after: bound(brief.proof) })
    }
  }
  for (const [oldIndex, brief] of before.briefs.entries()) {
    if (!oldToNew.has(oldIndex)) changes.push({ kind: "dropped", title: brief.title, before: bound(brief.goal) })
  }
  if (before.proof !== after.proof) {
    changes.push({ kind: "check", title: WHOLE_PROOF, before: bound(before.proof), after: bound(after.proof) })
  }
  return changes
}

/**
 * Compare the latest complete review with the review acknowledged before it.
 * The latest complete review compares against compareTurn when it is the reviewed turn,
 * otherwise against reviewedTurn. Missing, invalid or non-review turns yield undefined.
 */
export function planChanges(draft: PlanDraft): PlanComparison | undefined {
  if (!draft || !Array.isArray(draft.turns)) return undefined
  const current = lastReview(draft.turns)
  if (current === undefined) return undefined
  const currentReply = draft.turns[current]?.reply
  if (!isReview(currentReply)) return undefined
  const base = draft.reviewedTurn === current ? draft.compareTurn : draft.reviewedTurn
  if (typeof base !== "number" || !Number.isInteger(base) || base < 0 || base >= draft.turns.length || base > current) return undefined
  const baseReply = draft.turns[base]?.reply
  if (!isReview(baseReply)) return undefined
  if (base === current) return { base, current, changes: [] }
  return { base, current, changes: compareReviews(baseReply, currentReply) }
}
