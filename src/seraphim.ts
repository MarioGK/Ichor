import type { Quest, Run } from "./types.ts"

export type Tried = { did: string; saw: string }
export type CheckAnswer = {
  passed: boolean
  evidence: string[]
  asked: unknown[]
  findings: unknown[]

  tried: Tried[]

  unsure: string[]
}
export type Check = {
  id: string
  kind: "wish" | "risk" | "repo" | "lead"

  what: string
  wishes: number[]
  areas: string[]
  files: string[]
  repo?: string

  repos?: string[]

  weight: number
  state: "waiting" | "busy" | "done" | "lost"
  tries: number

  launch?: number
  run?: Run
  told?: boolean
  answer?: CheckAnswer

  taken?: boolean
  why?: string

  past?: Run[]
}
export type Review = {

  key: string
  commit: string

  commits?: Record<string, string | null>
  notes?: string[]
  round: number
  reviewTask?: number

  mine: number[]

  reuse?: boolean

  first: number
  started: number
  files: number
  lines: number
  checks: Check[]

  part?: CheckAnswer & { thread: string; started: number }

  verdict?: { thread: string; at: number }
  over?: boolean
}

export const reviewOf = (q: Quest): Review | undefined => (q as Quest & { review?: Review }).review

export function reviewCommits(q: Pick<Quest, "repos">): Review["commits"] {
  const ids = Object.keys(q.repos ?? {}).sort()
  if (ids.length) return Object.fromEntries(ids.map(id => [id, q.repos![id]?.commit ?? null]))
}
export const seraphRuns = (q: Quest): Run[] => {

  const last = new Map<string, Run>()
  for (const c of reviewOf(q)?.checks ?? []) for (const r of [...(c.past ?? []), c.run]) if (r) {
    const had = last.get(r.thread)
    if (!had || r.started >= had.started) last.set(r.thread, r)
  }
  return [...last.values()]
}

export function endReview(r: Review, why = "The version changed.", at = Date.now()): { review: Review; busy: Run[] } {
  const busy: Run[] = []
  const checks = r.checks.map(c => {
    if (!c.run || c.run.ended) return c
    busy.push(c.run)
    return { ...c, state: "lost" as const, why, run: { ...c.run, ended: at } }
  })
  return { review: { ...r, over: true, checks }, busy }
}
