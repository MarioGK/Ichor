// Keep the ordinary God queue independent of registry initialization. The
// action domain itself imports shared chat, including prompt construction.
import { policyCandidate } from "./admin-policy-intent.ts"

const coding = /^(?:(?:can|could|would) you (?:please )?)?(?:build|implement|fix|redesign|test|write|create (?:a )?quest|remind|schedule|reschedule|(?:add|edit|update|move|drop) (?:a |the |my )?to-?do)\b/i
const productDefault = /\b(?:by default|opt[- ]?out|opt[- ]?in)\b/i
const topic = /\b(?:fallback|backup models?|quota|switch(?:ing)? models?|model switching|inbox priority|workspace|branch|settings?|preferences?|sounds?|volume|loudness|texto|letras?|fonte|ramo|sons?|reading|font|letters|effects|enter key|voice playback|project owner|promote|demote|(?:setting|order|move|control)\.[\w.-]+)\b/i
export function adminCandidate(text: string) {
  const s = text.trim().replace(/^please\s+/i, "")
  if (!s || coding.test(s)) return false
  if (policyCandidate(text)) return true
  if (/\b(?:to-?do|schedule|reminder|routine)\b/i.test(s) && !/\b(?:order|setting)\./.test(s) &&
    !/^(?:show|inspect|explain|find|compare)\b/i.test(s)) return false
  if (productDefault.test(s) && !/\b(?:setting|order|move|control)\.[\w.-]+/i.test(s) &&
    !/^(?:show|inspect|explain|find|compare|what|how)\b/i.test(s)) return false
  return topic.test(s) || /^(?:make|increase|decrease|enlarge|reduce|adjust|use|prefer|switch)\b/i.test(s) && !!suggestedControl(s) ||
    /^(?:set|change|execute|rename|turn|enable|disable|mute|unmute|show|find|inspect|explain|compare|preview|pause|resume|switch|choose|what|how|can you|why did it switch|what would happen if i changed it|undo that)\b/i.test(s)
}

// A proposal needs a single, unambiguous subject in the current message.
// These are discovery hints, not authority to write or to select a target.
const subjects = [
  ["setting.ichor.look.read", /\b(?:text|font|letters|reading size|letras?|texto|fonte)\b/i],
  ["setting.ichor.look.volume", /\b(?:volume|loudness)\b/i],
  ["setting.god.general.branch", /\b(?:branch|ramo)\b/i],
  ["setting.ichor.you.enter", /\benter\b/i],
  ["setting.ichor.look.strength", /\b(?:effects|animations?|motion)\b/i],
  ["setting.ichor.look.sound", /\b(?:sounds?|sons?)\b/i],
] as const

export function suggestedControl(text: string) {
  const matches = subjects.filter(([, pattern]) => pattern.test(text))
  return matches.length === 1 ? matches[0]![0] : undefined
}
