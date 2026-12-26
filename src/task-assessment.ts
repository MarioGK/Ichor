/**
 * Pure task difficulty and risk assessment: parsing, sensitive-change protection,
 * fast-lane pre-launch assessment, and shared rubric text for planning prompts and Teach trials.
 * No store, no git, no servers.
 */
import { hide } from "./secret.ts"
import { forbiddenPathReason } from "./small.ts"
import type { Task } from "./types.ts"

export type TaskAssessment = { hard: number; risk: "low" | "high"; riskWhy: string }
export type TaskModelSource = "owner" | "rule" | "automatic"
export type TaskAssessInput = { title: string; brief: string; files?: string[]; role?: string }

export const RISK_WHY_MAX = 240

/** Compact task difficulty and risk rubric shared by planning prompts and Teach trials. */
export const ASSESSMENT_GUIDE =
  `Task fields "hard":1-5 (separate from quest "hard"), "risk":"low"|"high", "riskWhy":"short reason <=240 chars" (required, nonblank). ` +
  `Difficulty: 1-2 clear everyday work (lookups, wording, clear small changes, simple tests), 3 intermediate, 4-5 hard. ` +
  `Risk is independent of difficulty: changes to engine control, persistence, security, sign-in, or money are "high" risk even if short; read-only lookups or wording/docs about a subject without changing behavior can be "low" risk.`

function boundReason(text: string): string {
  const cleaned = hide(text).replace(/\s+/g, " ").trim()
  if (cleaned.length <= RISK_WHY_MAX) return cleaned
  return cleaned.slice(0, RISK_WHY_MAX).trimEnd()
}

/** Parses an explicit task assessment, accepting only integer hard 1-5, low/high risk and a nonblank <=240-char reason. */
export function assessmentOf(raw: unknown): TaskAssessment | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.hard !== "number" || !Number.isInteger(rec.hard) || rec.hard < 1 || rec.hard > 5) return undefined
  if (rec.risk !== "low" && rec.risk !== "high") return undefined
  if (typeof rec.riskWhy !== "string") return undefined
  const riskWhy = boundReason(rec.riskWhy)
  if (!riskWhy) return undefined
  return { hard: rec.hard, risk: rec.risk, riskWhy }
}

/** Formats an earlier valid task assessment for replan context, omitting missing or malformed ones. */
export function formatAssessment(t: Pick<Task, "hard" | "risk" | "riskWhy">): string {
  const a = assessmentOf(t)
  return a ? ` [hard ${a.hard}/5, ${a.risk} risk: ${a.riskWhy}]` : ""
}

/** The God marks a quest small. Prose is never evidence that an operation is safe. */
export function assessTask(raw: unknown, task: TaskAssessInput, small?: boolean): TaskAssessment {
  const parsed = assessmentOf(raw)
  const blocked = task.files?.map(forbiddenPathReason).find(Boolean)
  if (blocked) return { hard: parsed?.hard ?? 3, risk: "high", riskWhy: boundReason(blocked) }
  if (parsed) return parsed
  return small
    ? { hard: 1, risk: "low", riskWhy: "The God marked this quest small." }
    : { hard: 3, risk: "high", riskWhy: "No assessment was supplied." }
}
