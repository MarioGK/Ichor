import { clock } from "./ui.tsx"

type TimedCite = {
  where?: string
  message?: string
  project?: string
  turn?: number
  sourceAt?: number
}

export type CiteMessages = readonly { id: string; project: string; at: number }[]

export function validCiteTime(at: unknown): at is number {
  return typeof at === "number" && Number.isInteger(at) && Math.abs(at) <= 8_640_000_000_000_000
}

/** A legacy card can borrow the source time for display and navigation, never for storage. */
export function messageSourceAt(c: TimedCite, messages?: CiteMessages): number | undefined {
  if (!c.message) return
  if (validCiteTime(c.sourceAt)) return c.sourceAt
  if (!c.project) return
  const at = messages?.find(m => m.id === c.message && m.project === c.project)?.at
  return validCiteTime(at) ? at : undefined
}

/** Keep the saved words (including UTC in prompts) separate from the viewer's clock. */
export function citeLabel(c: TimedCite, messages?: CiteMessages): string {
  const label = c.where ?? ""
  if (!label) return label
  const at = c.turn !== undefined ? (c.turn >= 0 ? c.turn : undefined) : messageSourceAt(c, messages)
  if (!validCiteTime(at)) return label
  const source = label.replace(/, (?:[01]\d|2[0-3]):[0-5]\d UTC$/, "")
  return `${source}, ${clock(at)}`
}
