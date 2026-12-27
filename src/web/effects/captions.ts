/**
 * Plain-language captions for every quest moment, and how long each stays readable.
 * The caption names what happened, who was involved and the quest, part, counts,
 * decision or safe failure reason when known. It never reads raw diagnostics.
 */
import { eventReason } from "../../status.ts"
import { transitionLabel } from "./transition-label.ts"
import type { MomentDetail } from "./types.ts"

const MAX_NAME = 40
const MAX_TITLE = 72
const MAX_PART_TITLE = 60

const oneLine = (value?: string): string => (value ?? "").replace(/\s+/g, " ").trim()

function clipText(value: string, max: number): string {
  const chars = Array.from(value)
  if (chars.length <= max) return value
  return chars.slice(0, max - 1).join("").trimEnd() + "…"
}

const cap = (value: string): string => value ? value[0]!.toUpperCase() + value.slice(1) : value

export function questPhrase(d: MomentDetail): string {
  const title = clipText(oneLine(d.questTitle), MAX_TITLE)
  if (d.questN !== undefined) return title ? `quest #${d.questN} "${title}"` : `quest #${d.questN}`
  if (title) return `quest "${title}"`
  return ""
}

function partPhrase(d: MomentDetail): string {
  const title = clipText(oneLine(d.taskTitle), MAX_PART_TITLE)
  if (d.taskN !== undefined) return title ? `part ${d.taskN} "${title}"` : `part ${d.taskN}`
  if (title) return `part "${title}"`
  return ""
}

function leaderPhrase(d: MomentDetail): string {
  const name = clipText(oneLine(d.leaderName), MAX_NAME)
  return name ? `Leader ${name}` : ""
}

export function captionFor(d: MomentDetail): string {
  switch (d.name) {
    case "posted": {
      const q = questPhrase(d)
      return `${q ? cap(q) : "A quest"} was posted to the board.`
    }
    case "taken": {
      const who = leaderPhrase(d) || "A Leader"
      return `${who} took ${questPhrase(d) || "a quest"}.`
    }
    case "task": {
      const part = partPhrase(d)
      const q = questPhrase(d)
      const all = q ? `all parts of ${q}` : "all parts of the quest"
      return part ? `${cap(part)} finished, so ${all} are done.` : `${cap(all)} are done.`
    }
    case "judge": {
      const q = questPhrase(d), who = leaderPhrase(d)
      const target = q || "the work"
      return `The Angel started reviewing ${target}${who ? ` from ${who}` : ""}.`
    }
    case "back": {
      const q = questPhrase(d), who = leaderPhrase(d)
      if (d.repairCount) {
        const what = d.repairCount === 1 ? "a problem" : `${d.repairCount} problems`
        return `The Angel found ${what} and sent ${q || "the work"} back${who ? ` to ${who}` : ""} for repairs.`
      }
      return `The Angel sent ${q || "the work"} back${who ? ` to ${who}` : ""} for repairs.`
    }
    case "asks": {
      const q = questPhrase(d)
      const subject = q ? cap(q) : "A quest"
      if (d.decision === "plan") return `${subject} waits for your decision to approve the plan.`
      if (d.decision === "release") return `${subject} waits for your decision to go live.`
      return `${subject} waits for your decision.`
    }
    case "passed": {
      const q = questPhrase(d), who = leaderPhrase(d)
      return `The Angel passed ${q || "the work"}${who ? ` from ${who}` : ""}.`
    }
    case "delivered":
    case "live": {
      const count = d.count ?? 1
      if (count > 1) {
        if (d.report) return `${count} reports were delivered.`
        return d.name === "live" ? `${count} quests went live.` : `${count} quests were delivered.`
      }
      const who = leaderPhrase(d), q = questPhrase(d)
      if (d.report) {
        if (who) return `${who}'s ${q || "quest"} delivered a report.`
        return `${q ? cap(q) : "A quest"} delivered a report.`
      }
      const result = d.name === "live" ? "went live" : "was delivered"
      if (who) return `${who}'s ${q || "quest"} ${result}.`
      return `${q ? cap(q) : "A quest"} ${result}.`
    }
    case "level": {
      const who = leaderPhrase(d)
      const level = d.level
      if (who && level !== undefined) return `${who} reached level ${level}.`
      if (level !== undefined) return `A Leader reached level ${level}.`
      return `${who || "A Leader"} leveled up.`
    }
    case "stuck": {
      const q = questPhrase(d)
      const subject = q ? cap(q) : "A quest"
      const why = oneLine(d.why)
      if (!why) return `${subject} is stuck.`
      const reason = eventReason({ at: 0, what: "stuck", why })
      return reason ? `${subject} is stuck. ${reason}` : `${subject} is stuck.`
    }
    case "wound": {
      const n = d.count ?? 1
      const q = questPhrase(d)
      const where = q ? ` in ${q}` : ""
      return `The Angel found ${n > 1 ? `${n} problems` : "a problem"}${where}.`
    }
    case "healed": {
      const n = d.count ?? 1
      const q = questPhrase(d)
      const where = q ? ` in ${q}` : ""
      return n > 1
        ? `${n} problems the Angel found${where} were fixed.`
        : `A problem the Angel found${where} was fixed.`
    }
    case "vein": {
      const n = d.count ?? 1
      const q = questPhrase(d)
      if (n > 1) return `${n} parts${q ? ` of ${q}` : ""} are done.`
      const part = partPhrase(d)
      if (part && q) return `${cap(part)} of ${q} is done.`
      if (part) return `${cap(part)} is done.`
      return q ? `A part of ${q} is done.` : "A part is done."
    }
    case "streak": {
      const n = d.count ?? 3
      const who = leaderPhrase(d)
      return who
        ? `${who} passed ${n} quests in a row on the first try.`
        : `${n} quests in a row passed on the first try.`
    }
    default: {
      const missing: never = d.name
      throw new Error(`No caption for moment: ${String(missing)}`)
    }
  }
}

export type CaptionParts = { heading?: string; body: string; text: string }

function stripDuplicateHeading(heading: string | undefined, body: string): string {
  if (!heading || !body) return body
  const lowerBody = body.toLowerCase()
  const lowerHeading = heading.toLowerCase()
  if (lowerBody === lowerHeading) return ""
  for (const sep of [": ", " — ", " - "]) {
    if (lowerBody.startsWith(lowerHeading + sep)) {
      return body.slice(heading.length + sep.length).trim()
    }
  }
  return body
}

/** Heading, body and combined reading text for a caption row. */
export function captionParts(d: MomentDetail): CaptionParts {
  const heading = oneLine(transitionLabel(d)) || undefined
  const explanation = oneLine(d.stateExplanation)
  let body = explanation ? stripDuplicateHeading(heading, explanation) : captionFor(d)
  if (explanation) {
    const identity = cap(questPhrase(d))
    if (identity && !body.includes(identity)) body = body ? `${identity} — ${body}` : identity
  }
  const text = heading && body ? `${heading}: ${body}` : heading || body
  return { ...(heading ? { heading } : {}), body, text }
}

/** At least 4 seconds, or 1 second plus 3 words per second for longer text. */
export function captionMs(text: string): number {
  const words = oneLine(text).split(" ").filter(Boolean).length
  return Math.max(4000, 1000 + Math.ceil(words * 1000 / 3))
}
