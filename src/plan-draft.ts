import type { QuestionOption } from "./question-options.ts"
import type { AnswerSuggestion } from "./types.ts"

/** Shared private planning protocol. Only a reviewed brief is ever copied to a quest. */
export const phases = ["ideas", "research", "doubts", "proof", "review"] as const
export type PlanBrief = {
  project: string
  title: string
  reviewOnly?: boolean
  goal: string
  proof: string
  /** Zero-based positions of earlier briefs that must deliver before this one can begin. */
  after: number[]
}
export type PlanDecision = {
  question: string
  /** Concise research summary naming the principal benefit and cost. */
  tradeoff?: string
  /** Explicit editable wording for an ordinary written question only. */
  suggestion?: AnswerSuggestion
  multi?: boolean
  choices?: (QuestionOption & { detail: string; recommended?: boolean })[]
}
export type PlanReply = Partial<PlanDecision> & {
  phase: typeof phases[number]
  text: string
  questions?: PlanDecision[]
  sources?: { title: string; url?: string; finding: string }[]
  briefs?: PlanBrief[]
  /** Private end-to-end acceptance criteria. */
  proof?: string
}
export type PlanTurn = { text: string; media?: string[]; reply?: PlanReply }
export type PlanDraft = {
  id: string
  by: string
  version: number
  updated: number
  projects: string[]
  turns: PlanTurn[]
  /** Zero-based last acknowledged review. Compare newer proposals against this turn. */
  reviewedTurn?: number
  /** Prior acknowledgement, retained when reopening the current reviewed turn. */
  compareTurn?: number
  busy?: boolean
  error?: string
  /** IDs in brief order, only after Start. */
  quests?: string[]
  starting?: boolean
  scopeKey?: string
}
export type PlanResume = { id: string; projects: string[]; question: string; questionCount?: number; updated: number }
/** Private directory preview. The full draft is read again before opening it. */
export type PlanSummary = Omit<PlanResume, "question"> & {
  title: string
  status: "question" | "busy" | "retry" | "review" | "draft" | "starting"
  question?: string
}
export type PlanResult<T extends PlanRequest> =
  T extends { action: "resume"; include: "unfinished" } ? PlanSummary[] :
  T extends { action: "resume" } ? PlanResume[] : T extends { action: "list" } ? PlanDraft[] : PlanDraft

export type PlanRequest =
  | { action: "resume"; include: "unfinished" }
  | { action: "resume"; include?: never }
  | { action: "list" }
  | { action: "get"; id: string; project?: string }
  | { action: "send"; id: string; version: number; projects: string[]; text: string; media?: string[] }
  | { action: "reviewed"; id: string; version: number }
  | { action: "retry"; id: string; version: number }
  | { action: "start"; id: string; version: number; scopeKey?: string }
