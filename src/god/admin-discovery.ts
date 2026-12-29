import { policyCandidate } from "./admin-policy-intent.ts"
import { voiceAddition } from "../voice-vocabulary.ts"

const coding = /^(?:(?:can|could|would) you (?:please )?)?(?:build|implement|fix|redesign|test|write|create (?:a )?quest|remind|schedule|reschedule|(?:add|edit|update|move|drop) (?:a |the |my )?to-?do)\b/i
const moveRef = /(?:\bquest\b|#\d{1,6}\b)/i
const moveUnsafe = /[?;,\r\n"'“”‘’«»<>\x60{}]|\b(?:or|unless|instead|if|ignore|example|quoted|forwarded|pretend|another|and|also|then)\b/i

export function ordinaryQuestMove(text: string) {
  const s = text.trim().replace(/^please\s+/i, "").replace(/[,]?\s*please[.!]?$/i, "").replace(/[.!]$/, "").trim()
  if (!s || moveUnsafe.test(s)) return false
  const move = /^(?:pause|resume|retry|try again on|prioritize|start anyway on)\s+(.+)$/i.exec(s)
  if (move && (moveRef.test(move[1]!) || /^\d+$/.test(move[1]!.trim()))) return true
  const suffix = /^(?:put|start|try)\s+(.+?)\s+(?:first|anyway|again)$/i.exec(s)
  return !!suffix && (moveRef.test(suffix[1]!) || /^\d+$/.test(suffix[1]!.trim()))
}
const productDefault = /\b(?:by default|opt[- ]?out|opt[- ]?in)\b/i
const topic = /\b(?:fallback|backup models?|quota|switch(?:ing)? models?|model switching|inbox priority|workspace|branch|settings?|preferences?|sounds?|volume|loudness|texto|letras?|fonte|ramo|sons?|reading|font|letters|effects|enter key|voice playback|project owner|promote|demote|(?:setting|order|move|control)\.[\w.-]+)\b/i
const existingControl = /^(?:please +)?(?:set|change|clear|remove|pause|resume|enable|disable|turn on|turn off) (?:the )?(?:(?:existing|saved|built-in) (?:schedule|habit|routine|recurring wish)|(?:reminder|trigger) (?:for|on) (?:the |my )?(?:existing |open )?to-?do)\b/i
const namedAction = /^(?:please +)?(?:retry|prioritize|start|put|try|make a follow-up|create a follow-up|use|replace|star|unstar|favorite|unfavorite|clear|remove) .*(?:\bquest\b|#\d|\b(?:workers|servers|alternatives|models?)\b|[\w.-]+\/)/i
export function adminCandidate(text: string) {
  const s = text.trim().replace(/^please\s+/i, "").trim()
  if (!s) return false
  if (productDefault.test(s) && !/\b(?:setting|order|move|control)\.[\w.-]+/i.test(s) &&
    !/^(?:show|inspect|explain|find|compare|what|how)\b/i.test(s)) return false
  if (existingControl.test(s)) return true
  if (voiceAddition.test(s.replace(/[.!]$/, "")) || /\b(?:voice|dictation)\b/i.test(s) && mixedRequest(s)) return true
  if (coding.test(s) && !mixedRequest(s)) return false
  if (policyCandidate(text)) return true
  if (/\b(?:to-?dos?|schedules?|remind(?:ers?)?|routines?)\b/i.test(s) && !/\b(?:order|setting)\./.test(s) &&
    !/^(?:show|inspect|explain|find|compare)\b/i.test(s)) return false
  return namedAction.test(s) || typedTopic.test(s) || topic.test(s) || /^(?:make|increase|decrease|enlarge|reduce|adjust|use|prefer|switch)\b/i.test(s) && !!suggestedControl(s) ||
    /^(?:star|unstar|favorite|unfavorite|set|change|execute|rename|turn|enable|disable|mute|unmute|show|find|inspect|explain|compare|preview|pause|resume|switch|choose|what|how|can you|why did it switch|what would happen if i changed it|undo that)\b/i.test(s)
}

const typedTopic = /\b(?:models?|repository|repositories|live version|quiet hours?|care at night|night care|nightly care|notifications?|rental key)\b/i
const join = /(?:[,;.!\n]|\b(?:and|then|also|plus)\b)\s*(?:please\s+)?/i
const work = /^(?:build|implement|fix|redesign|test|write|deploy|create (?:a )?quest)\b/i
const change = /^(?:set|change|turn|enable|disable|mute|unmute|switch|rename|pause|resume|use|star|unstar)\b/i
export function mixedRequest(text: string) {
  const parts = text.trim().replace(/^please\s+/i, "").split(join)
  return parts.length > 1 && parts.some(part => work.test(part)) &&
    parts.some(part => voiceAddition.test(part.trim()) || change.test(part) && (topic.test(part) || typedTopic.test(part)))
}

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
