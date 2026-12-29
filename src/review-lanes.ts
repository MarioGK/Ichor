/** Angels that check a part of one review at the same time. What they are, for all who count or show agents. */
import type { Quest, Run } from "./types.ts"

export type LaneAnswer = { passed: boolean; evidence: string[]; asked: unknown[]; findings: unknown[] }
export type Lane = {
  /** The numbers of the wishes it answers for. */
  wishes: number[]
  /** With several repositories: the one it reads. */
  repo?: string
  run: Run
  /** Exactly what it reviews. Anything else makes its answer worthless. */
  key: string
  commit: string
  round: number
  reviewTask?: number
  told?: boolean
  state: "busy" | "done" | "failed"
  answer?: LaneAnswer
  /** Its answer has been used, so that it counts once. */
  taken?: boolean
  why?: string
}

export const lanesOf = (q: Quest): Lane[] => (q as Quest & { lanes?: Lane[] }).lanes ?? []
export const laneRuns = (q: Quest): Run[] => lanesOf(q).map(l => l.run)
