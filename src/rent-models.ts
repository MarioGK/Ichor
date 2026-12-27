/**
 * Which model runs on a rented machine, and under which name. No login lies there: Claude Code, Codex and OpenCode reach every model through the relay
 * of Ichor. Gemini has its own program on our servers (Antigravity, with a login); there OpenCode runs it, and the level is part of its name.
 */
import { FLASH_ANGEL } from "./model-sets.ts"

const LEVELS: Record<string, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" }

/** The same model as a rented machine knows it, with the effort that this name carries there, or nothing when none of its programs has it. */
export function rentedName(model: string): { model: string; effort?: string } | undefined {
  if (/^(claudeAgent|codex)\//.test(model) || model.split(":")[0] === FLASH_ANGEL) return { model }
  const gemini = /^antigravity\/(gemini-(?:4-(?:neon|hydrogen|carbon|helium)|helium))(?::(low|medium|high|xhigh|max))?$/.exec(model)
  if (!gemini) return
  const name = gemini[1] === "gemini-4-helium" ? "gemini-helium" : gemini[1]
  const effort = LEVELS[gemini[2] ?? ""]
  if (name === "gemini-4-carbon" && effort === "xhigh") return
  return { model: `opencode/cliproxy/${name}${effort ? `-${effort}` : ""}`, effort }
}
export const onRented = (model: string) => rentedName(model)?.model
export const rentedCan = (model?: string) => !model || onRented(model) !== undefined

/** Keep effort only where it selects a distinct proxy model. */
export function probeKey(model: string): string {
  const base = model.split(":")[0]!, level = rentedName(model)?.effort
  return level ? `${base}:${level}` : base
}

/** Models that a workspace wanted on a rented machine without having them in its settings. They are asked there too. */
export const wished = new Map<string, Set<string>>()
type Asked = { rented?: { project?: string; answers?: Record<string, number> } }
// Eligibility callbacks may consult answers(). A synchronous capacity read
// must not schedule a new model probe on a newly arrived rental.
let checkingCapacity = false
export function readModelSupport(check: () => boolean) {
  const previous = checkingCapacity
  checkingCapacity = true
  try { return check() } finally { checkingCapacity = previous }
}

/** Whether this machine has seen the model answer: yes, no, or nobody has asked it yet. */
export function answers(s: Asked, model: string): boolean | undefined {
  if (!rentedCan(model)) return false
  const key = probeKey(model), at = s.rented?.answers?.[key]
  if (at === undefined && !checkingCapacity) { const p = s.rented?.project ?? ""; wished.set(p, (wished.get(p) ?? new Set()).add(key)) }
  return at === undefined ? undefined : at > 0
}
