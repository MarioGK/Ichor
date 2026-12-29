/** Seraphim: Angels that check one thing each while the Angel of the quest leads. What they are, for all who count or show agents. */
import type { Quest, Run } from "./types.ts"

export type Tried = { did: string; saw: string }
export type CheckAnswer = {
  passed: boolean
  evidence: string[]
  asked: unknown[]
  findings: unknown[]
  /** What it did to break the change, and what happened. */
  tried: Tried[]
  /** What it could not settle. The Angel of the quest has to. */
  unsure: string[]
}
export type Check = {
  id: string
  kind: "wish" | "risk" | "repo" | "lead"
  /** In plain words, for the Angel and for the evidence. */
  what: string
  wishes: number[]
  areas: string[]
  files: string[]
  repo?: string
  /** The individual repositories of a folded check. repo remains the first. */
  repos?: string[]
  /** How much there is to look at. The heaviest begins first. */
  weight: number
  state: "waiting" | "busy" | "done" | "lost"
  tries: number
  /** Starts of this try whose end is not known. It may already run, so nobody else takes the check. */
  launch?: number
  run?: Run
  told?: boolean
  answer?: CheckAnswer
  /** Its answer has been used, so that it counts once. */
  taken?: boolean
  why?: string
  /** Seraphim that gave no usable answer to it. */
  past?: Run[]
}
export type Review = {
  /** Exactly what is reviewed. For anything else every answer is worthless. */
  key: string
  commit: string
  /** Exact repository versions, including unavailable commits. Never substitute the primary. */
  commits?: Record<string, string | null>
  notes?: string[]
  round: number
  reviewTask?: number
  /** The wishes that the Angel of the quest looks at itself. */
  mine: number[]
  /** The earlier reviewed commit is this commit or an ancestor, so its verified observations can be reused. */
  reuse?: boolean
  /** The first number for the branches of this review. */
  first: number
  started: number
  files: number
  lines: number
  checks: Check[]
  /** What the Angel saw in its own part, and in which turn. */
  part?: CheckAnswer & { thread: string; started: number }
  /** The Angel has the evidence of every check and was asked for the one verdict. */
  verdict?: { thread: string; at: number }
  over?: boolean
}

export const reviewOf = (q: Quest): Review | undefined => (q as Quest & { review?: Review }).review
/** Stable under changes in object insertion order, including after a restart. */
export function reviewCommits(q: Pick<Quest, "repos">): Review["commits"] {
  const ids = Object.keys(q.repos ?? {}).sort()
  if (ids.length) return Object.fromEntries(ids.map(id => [id, q.repos![id]?.commit ?? null]))
}
export const seraphRuns = (q: Quest): Run[] => {
  // One Seraph can do several checks in the same thread. It is one agent, as it was last seen.
  const last = new Map<string, Run>()
  for (const c of reviewOf(q)?.checks ?? []) for (const r of [...(c.past ?? []), c.run]) if (r) {
    const had = last.get(r.thread)
    if (!had || r.started >= had.started) last.set(r.thread, r)
  }
  return [...last.values()]
}
/** Marks an active review ended and returns its still-running Seraphim so callers can retire them in the same write. */
export function endReview(r: Review, why = "The version changed.", at = Date.now()): { review: Review; busy: Run[] } {
  const busy: Run[] = []
  const checks = r.checks.map(c => {
    if (!c.run || c.run.ended) return c
    busy.push(c.run)
    return { ...c, state: "lost" as const, why, run: { ...c.run, ended: at } }
  })
  return { review: { ...r, over: true, checks }, busy }
}
