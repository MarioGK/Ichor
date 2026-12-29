/**
 * One wish, one quest. This reads only the message's own words and the quest
 * numbers around a reply or addition note. It never reads or writes the store
 * and never relies on wording a model proposed.
 *
 * - target: a clear update/addition for one known quest, with the requirement
 *   stripped of routing words so callers can compare it.
 * - ask: a refinement with unresolved or conflicting targets (or missing words).
 * - new: leave ordinary handling intact for independent work, explicit separate
 *   quests, incidental numbers, status questions, decisions and unrelated talk.
 */

const NUM = String.raw`\d+`
const REF_Q = String.raw`\bq\s*#?\s*${NUM}(?:\s*(?:,|&|/|\band\b|\bor\b)\s*(?:q\s*#?\s*|#)?\s*${NUM})*`
const REF_QUEST = String.raw`\bquests?\s*(?:#|no\.?|number)?\s*${NUM}(?:\s*(?:,|&|/|\band\b|\bor\b)\s*(?:#|no\.?|number)?\s*${NUM})*`
// A comparison or a noun qualified by a quest number belongs in the requirement.
// Use the same boundary for finding targets and removing routing words.
const REF = String.raw`(?<!\b(?:similar to|like|compared to|compared with|different from|same as) )(?:${REF_Q}|${REF_QUEST})\b(?!['’]s\b|\s+(?:results?|reports?|logs?|metrics|output|data|history)\b)`

const IMPLICIT_LONG = String.raw`(?:the\s+current\s+quest|the\s+same\s+quest|this\s+quest|that\s+quest|the\s+quest|same\s+quest|current\s+quest|this\s+one|that\s+one)`
const IMPLICIT_TRAIL = `(?:${IMPLICIT_LONG}|it)`

const REQUEST_PREFIX = /^(?:(?:please|kindly|just|also|and\s+also|and|plus|additionally|furthermore|moreover|in\s+addition|on\s+top\s+of\s+that|as\s+well|too|one\s+more\s+thing|while\s+you'?re\s+at\s+it|can\s+you|could\s+you|would\s+you|will\s+you|can\s+we|let'?s)\b[\s,;:–—-]*)/i

const UPDATE_VERB = String.raw`(?:update|change|amend|revise|refine|modify|adjust|extend|expand|improve|enhance|redesign|rework)`
const ACTION_VERB = String.raw`(?:add|adjust|allow|amend|apply|avoid|build|cap|carry|change|check|clarify|clean|close|complete|convert|copy|cover|create|decrease|define|disable|display|document|drop|enable|enhance|ensure|expand|extend|export|filter|fix|focus|format|generate|guard|handle|hide|highlight|honor|honour|ignore|import|improve|include|increase|keep|label|limit|load|localize|log|lower|maintain|make|match|merge|move|offer|open|optimize|organize|preserve|prevent|protect|provide|raise|record|refine|remove|render|rename|replace|report|require|resize|respect|restore|return|revise|save|scroll|search|send|set|show|simplify|sort|split|store|style|support|switch|sync|test|translate|trim|turn|update|use|validate|verify|wait|work|write)`
const MODAL = String.raw`(?:should|must|needs?\s+to|has\s+to|ought\s+to|can|could|will|would)`

// Bare demonstratives can stand for a quest, but “this button” names its own object.
const DEMONSTRATIVE = String.raw`(?:this|that)(?=$|[,;:.!?]|\s+(?:${MODAL}|to|also|${ACTION_VERB})\b)`
const IMPLICIT_START = `(?:${IMPLICIT_LONG}|it|${DEMONSTRATIVE})`

const UI_AFTER = String.raw`(?!\s+(?:button|card|list|page|filter|search|view|panel|tab|name|number|title|workflow|ui|screen|log|history|badge|icon|board|link|menu|item|row|section|field|form|dialog|modal|popup|count|indicator|status|label))`

const STATUS_START = /^(?:status|state|progress|show|list|tell\s+me|what|what's|whats|how|how's|hows|why|when|where|who|which|is|are|was|were|does|did|do|has|have|should)\b/i
const CONTROL_START = /^(?:stop|pause|resume|unpause|push|go|approve|reject|deny|decline|revert|rollback|roll\s+back|retry|restart|cancel|drop|delete|archive|join|merge|split|apart|take\s+apart|prioritize|prioritise|deprioritize|deprioritise|first|mark|rename|answer|decide|release|deploy|ship|continue|keep\s+going|proceed)\b/i
const CONTROL_OBJECT = /^(?:it|this(?:\s+quest)?|that(?:\s+quest)?|them|the\s+quest|q\s*#?\s*\d+|quests?\b|#?\d+\b|ahead|now|live|done|first|please|all|everything)\b/i
const CONTROL_WORK = /\b(?:cover|support|add|include|show|hide|keep|make|change|update|fix|work|handle)\b/i

function withoutRequestPrefix(text: string): string {
  let out = text.trim()
  for (;;) {
    const next = out.replace(REQUEST_PREFIX, "").replace(/^[\s,;:–—-]+/, "").trim()
    if (next === out) return out
    out = next
  }
}

function questionOrStatus(clause: string): boolean {
  if (STATUS_START.test(clause)) return true
  return /\?$/.test(clause) && /^(?:can|could|would|will|may|might)\s+(?!you\b|we\b|i\b)/i.test(clause)
}

function controlRequest(clause: string): boolean {
  const m = clause.match(CONTROL_START)
  if (!m) return false
  const after = clause.slice(m[0].length).trim().replace(/^[\s,;:–—-]+/, "")
  if (!after) return true
  if (CONTROL_OBJECT.test(after)) return true
  // A short command with no refinement action is a decision, not an edit.
  return after.split(/\s+/).length <= 3 && !CONTROL_WORK.test(after) && !/\w+ing\b/i.test(after)
}

// Remove only a complete routing instruction. Keep constraints such as
// “don't create a new quest button” or “don't create a new quest on retry”.
const NEGATION = String.raw`(?:do not|don['’]?t|never)`
const CREATE = String.raw`(?:make|create|start|open|post|file|begin)`
const ROUTING_START = String.raw`(?:^|[,;.!?]\s*(?:(?:and|but)\s+)?|\s+(?:and|but)\s+)(?:please\s+)?`
const NEW_WORK = String.raw`(?:me\s+)?(?:an?\s+)?(?:(?:brand[- ]new|new|separate|another|different|second|independent)\s+)*(?:quest|wish|request|ticket)`
const NO_CREATION = new RegExp(String.raw`${ROUTING_START}${NEGATION}\s+(?:${CREATE}|add|track|log)\s+${NEW_WORK}(?=$|[,;.!?])`, "gi")

export function separateRequest(raw: string): boolean {
  return [
    // The numbered quests in a repair request describe where the bug occurred.
    new RegExp(String.raw`(?<!\b${NEGATION} )\b${CREATE}\s+(?:a\s+)?(?:(?:new|separate|focused|dedicated|single)\s+)*(?:self[- ]?)?repair\s+quest\b${UI_AFTER}`, "i"),
    new RegExp(String.raw`(?<!\b${NEGATION} )\b(?:${CREATE}|add|track|log)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:(?:brand[- ])?new|separate|another|different|second|independent|own|its\s+own)\s+(?:separate\s+|new\s+)?(?:quest|wish|request|ticket)\b${UI_AFTER}`, "i"),
    new RegExp(String.raw`(?:^|[.!?]\s*)(?:new|separate|another|different|second)\s+(?:quest|wish|request)\b${UI_AFTER}`, "i"),
    new RegExp(String.raw`(?<!\b${NEGATION} )\b${CREATE}\s+(?:me\s+)?(?:a\s+|an\s+)?(?:quest|wish|request)\b${UI_AFTER}`, "i"),
    new RegExp(String.raw`\b(?:as|in|into|on)\s+(?:a\s+|an\s+)?(?:separate|new|another|different)\s+(?:quest|wish|request)\b${UI_AFTER}`, "i"),
    /\b(?:its|a)\s+own\s+(?:quest|wish)\b/i,
    /\bindependent\s+(?:work|quest|wish|task|request)\b/i,
    /\b(?:track|handle|keep|do|put|treat|log)\s+(?:it|this|that|the\s+work|the\s+task)?\s*(?:separately|separate)\b/i,
    /\b(?:cover|build|add|do|make|create|start|open|post|file|handle|track|keep)\b[^.!?]{0,80}\bseparately\b/i,
    /\bseparately\s+from\s+(?:q\s*#?\s*\d+|quests?\s*#?\s*\d+)\b/i,
    /\bnot\s+(?:in|on|part\s+of)\s+(?:q\s*#?\s*\d+|quests?\s*#?\s*\d+)\b/i,
    new RegExp(String.raw`\b${NEGATION}\s+(?:${UPDATE_VERB}|touch)\s+(?:${REF}|${IMPLICIT_START})\b`, "i"),
  ].some(p => p.test(raw))
}

function unrelatedReply(raw: string): boolean {
  return /^(?:yes|yeah|yep|no|nope|ok|okay|sure|thanks|thank\s+you|thx|great|good|cool|nice|fine|done|continue|proceed|go\s+ahead|sounds\s+good|looks\s+good|got\s+it|hi|hello|hey|alright|all\s+right)\b[\s!.,]*(?:,?\s*(?:thanks|please|done))?[\s!.,]*$/i.test(raw.trim())
}

type RefHit = { numbers: number[] }

export function explicitRefs(raw: string): RefHit[] {
  const hits: RefHit[] = []
  for (const m of raw.matchAll(new RegExp(REF, "gi"))) {
    const numbers = [...new Set([...m[0].matchAll(/\d+/g)].map(x => Number(x[0])).filter(n => Number.isInteger(n) && n > 0))]
    if (numbers.length) hits.push({ numbers })
  }
  return hits
}

function stripRefsAndEdges(text: string): string {
  let out = text
  out = out.replace(new RegExp(String.raw`^\s*(?:for|on|in|to|of|about)\s+${REF}\s*[,;:–—-]?\s*`, "i"), " ")
  out = out.replace(new RegExp(String.raw`\s+(?:to|for|on|in|into|of|about)\s+${REF}`, "gi"), " ")
  out = out.replace(new RegExp(REF, "gi"), " ")
  return withoutRequestPrefix(out.replace(/\s+/g, " ").trim())
}

function refinementFrame(frame: string): boolean {
  const s = frame.trim()
  if (!s) return false
  if (new RegExp(`^${ACTION_VERB}\\b`, "i").test(s)) return true
  if (new RegExp(`^${MODAL}\\b`, "i").test(s)) return true
  return new RegExp(String.raw`^${IMPLICIT_START}\b[\s\S]*\b${MODAL}\b`, "i").test(s)
}

function startsStrongUpdate(clause: string): boolean {
  return new RegExp(`^${UPDATE_VERB}\\b`, "i").test(clause)
}

function hasAdditive(raw: string, clause: string): boolean {
  if (/^(?:please\s+|kindly\s+|just\s+|can\s+you\s+|could\s+you\s+|would\s+you\s+|will\s+you\s+|can\s+we\s+)*(?:and\b|also|plus|additionally|furthermore|moreover|in\s+addition|as\s+well|on\s+top\s+of\s+that|one\s+more\s+thing|while\s+you'?re\s+at\s+it)\b/i.test(raw)) return true
  return /\b(?:also|too|as\s+well|plus|additionally|furthermore|moreover|in\s+addition)\b/i.test(clause)
}

function implicitQuestReference(clause: string): boolean {
  if (new RegExp(String.raw`^(?:${UPDATE_VERB}|add|include|cover|support|make|ensure|have|let|help)\s+${IMPLICIT_START}\b`, "i").test(clause)) return true
  if (new RegExp(String.raw`^${IMPLICIT_START}\b`, "i").test(clause)) return true
  return new RegExp(String.raw`\b(?:to|for|on|in|into|of|about)\s+${IMPLICIT_TRAIL}\b`, "i").test(clause)
}

function stripLeadingRouting(text: string): string {
  return withoutRequestPrefix(text)
}

function stripConnector(tail: string): string {
  let s = tail.trim()
  for (;;) {
    const before = s
    s = s.replace(/^[\s,;:–—-]+/, "").trim()
    s = s.replace(new RegExp(String.raw`^so\s+(?:(?:it|that\s+it)\s+)?(?:also\s+)?`, "i"), "").trim()
    s = s.replace(/^and\s+(?:also\s+)?/i, "").trim()
    s = s.replace(/^(?:to|with|for|on|in|into|about)\s+(?:also\s+)?/i, "").trim()
    s = s.replace(/^also\b[\s,;:–—-]*/i, "").trim()
    if (s === before) return s
  }
}

function requirementText(raw: string): string {
  let s = raw.replace(/\s+/g, " ").trim()
  s = stripLeadingRouting(s)

  let m: RegExpMatchArray | null
  if ((m = s.match(new RegExp(String.raw`^${UPDATE_VERB}\s+(?:the\s+)?(${REF})(.*)$`, "i")))) {
    s = stripConnector(m[2] ?? "")
  } else if ((m = s.match(new RegExp(String.raw`^(?:also\s+)?(?:make|ensure|have|help|let)\s+(?:the\s+)?(${REF})(.*)$`, "i")))) {
    s = stripConnector(m[2] ?? "")
  } else if ((m = s.match(new RegExp(String.raw`^(?:also\s+)?(?:add|include)\s+(?:to|in|on)\s+(${REF})(.*)$`, "i")))) {
    s = stripConnector(m[2] ?? "")
  } else if ((m = s.match(new RegExp(String.raw`^(?:also\s+)?(?:for|on|in|to)\s+(${REF})(.*)$`, "i")))) {
    s = stripConnector(m[2] ?? "")
  } else if ((m = s.match(new RegExp(String.raw`^(?:also\s+)?(${REF})\s+also\s+(?:needs?|should|must|has\s+to|ought\s+to|will|can)\s+(?:to\s+)?(.*)$`, "i")))) {
    s = stripConnector(m[2] ?? "")
  } else if ((m = s.match(new RegExp(String.raw`^(?:also\s+)?(${REF})\s+${MODAL}\s+(?:also\s+)?(.*)$`, "i")))) {
    s = stripConnector(m[2] ?? "")
  } else if ((m = s.match(new RegExp(String.raw`^(?:also\s+)?(${REF})\s+(?:needs?|wants?)\s+(.*)$`, "i")))) {
    s = stripConnector(m[2] ?? "")
  } else if ((m = s.match(new RegExp(String.raw`^(?:also\s+)?(${REF})\s*(?:[:,;–—-]\s*)?(?:also\s+)?(.*)$`, "i")))) {
    s = stripConnector(m[2] ?? "")
  }

  // A target at the end or middle still leaves the requirement.
  s = s.replace(new RegExp(String.raw`\s*,?\s*(?:to|for|on|in|into|of|about)\s+${REF}`, "gi"), "")
  s = s.replace(new RegExp(REF, "gi"), "")

  if ((m = s.match(new RegExp(String.raw`^${UPDATE_VERB}\s+${IMPLICIT_START}\b(.*)$`, "i")))) {
    s = stripConnector(m[1] ?? "")
  } else if ((m = s.match(new RegExp(String.raw`^(?:make|ensure|have|help|let|add|include)\s+${IMPLICIT_START}\b(.*)$`, "i")))) {
    s = stripConnector(m[1] ?? "")
  } else if ((m = s.match(new RegExp(String.raw`^${IMPLICIT_START}\s+(?:${MODAL}\s+)?(?:also\s+)?(.*)$`, "i")))) {
    s = m[1] ?? ""
  } else {
    // An update may name an ordinary subject in the requirement; keep it.
    s = s.replace(new RegExp(String.raw`^${UPDATE_VERB}\s+`, "i"), "")
  }

  s = s.replace(new RegExp(String.raw`\s*,?\s*(?:to|for|on|in|into|of|about)\s+${IMPLICIT_TRAIL}\b`, "gi"), "")

  s = stripLeadingRouting(s).trim()
  s = s.replace(/^[\s,;:–—-]+/, "").trim()
  s = s.replace(/(?:,\s*|\s+)(?:too|as\s+well|also)\s*([.!?;:]*)$/i, "$1").trim()
  s = s.replace(/[\s.!?;:]+$/g, "").trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim()
  s = s.replace(/\s+([,.;:!?])/g, "$1").replace(/\s+/g, " ").trim()
  return s
}

// These short Portuguese edits omit the object. A named object (“deixe o botão azul”) is independent work.
const VISUAL_EDIT = /^(?:por favor,?\s+)?(?:deix[ae]|torn[ae])\s+(?:(?:el[ea]s?|isso)\s+)?(?:mais\s+|menos\s+)?(?:azul|azuis|verdes?|vermelh[oa]s?|pret[oa]s?|branc[oa]s?|amarel[oa]s?|clar[oa]s?|escur[oa]s?|leg[ií]ve(?:l|is)|maior(?:es)?|menor(?:es)?|larg[oa]s?|alt[oa]s?|fortes?|grandes?)\s*[.!]?$/iu

// A named subject needs an actual change request. A description of a problem or progress alone is ambiguous.
function subjectThenChange(clause: string) {
  if (!/^(?:the|these|those|our|my|o|a|os|as|esses?|essas?|estes?|estas?)\s+\p{L}/iu.test(clause)) return false
  if (/\bby now\b/i.test(clause)) return false
  // “Should have shipped” reports progress. “Should have more padding” requests a change.
  if (/\b(?:needs?|(?:should|must) have)\s+(?:more|less|extra|wider|larger)\s+(?:space|spacing|room|padding|contrast|margins?|width|height|text|buttons?)\b/i.test(clause)
    || /\b(?:should|must|needs? to)\s+(?:be (?:more|less|easier|larger|smaller|wider|darker|brighter)|show|use|display|include)\b/i.test(clause)
    || /\b(?:precisam? de|devem? ter)\s+(?:mais|menos)\s+\p{L}/iu.test(clause)) return true
  return clause.split(/[,;:.!–—]+/).slice(1).some(part => {
    const edit = withoutRequestPrefix(part.replace(/^\s*por favor\s*/i, ""))
    // “Give it a try” and “give it a minute” ask for no visual change.
    if (/^give (?:it|them)\s/i.test(edit)) return /\b(?:space|spacing|room|padding|contrast|margins?|width|height)\b/i.test(edit)
    return /^(?:make (?:it|them)|add|adjust|increase|decrease|reduce|move|resize|change|fix|aument[ae]|diminu[ai]|ajust[ae]|reduz[ae]|adicion[ae]|mud[ae]|troc[ae])\s+\S/i.test(edit)
      || VISUAL_EDIT.test(edit)
  })
}

/** True when a message by itself asks for work on something it names, so that “it” in the next one can mean that. */
export function startsWork(text: string): boolean {
  const clause = withoutRequestPrefix(text.replace(/\s+/g, " ").trim())
  if (/\?|^no\b|\b(?:not|never|n[aã]o|nunca|jamais|[a-z]+n['’]t|dont|cant|wont|shouldnt)\b/iu.test(clause)
    || /^(?:check|report|give me)\b.*\b(?:status|progress|update|state)\b/i.test(clause)) return false
  return !!clause && !unrelatedReply(text) && !questionOrStatus(clause) && !controlRequest(clause)
    && !explicitRefs(text).length && !implicitQuestReference(clause) && !separateRequest(text)
    && (new RegExp(String.raw`^${ACTION_VERB}\s+\S`, "i").test(clause) || subjectThenChange(clause))
}

export function refinement(text: string, context: readonly number[]): { kind: "new" } | { kind: "ask" } | { kind: "target"; n: number; requirement: string } {
  const raw = text.replace(/\s+/g, " ").trim().replace(NO_CREATION, "").replace(/^[,;.!?]\s*/, "").trim()
  if (!raw) return { kind: "new" }
  const targets = [...new Set(context.filter(n => Number.isInteger(n) && n > 0))]

  if (separateRequest(raw)) return { kind: "new" }
  if (unrelatedReply(raw)) return { kind: "new" }

  const clause = withoutRequestPrefix(raw)
  if (!clause) return { kind: "new" }
  if (questionOrStatus(clause)) return { kind: "new" }
  if (controlRequest(clause)) return { kind: "new" }

  const refs = explicitRefs(raw)
  if (refs.length) {
    // In “Add XLSX and pause quest 2”, only the pause command names a quest.
    const named = raw.split(/\s+and\s+|[,;.!?]\s+/i).filter(part => explicitRefs(part).length)
    if (named.length && named.every(part => controlRequest(withoutRequestPrefix(part)))) return { kind: "new" }
    const numbers = [...new Set(refs.flatMap(r => r.numbers))]
    const frame = stripRefsAndEdges(clause)
    if (!refinementFrame(frame)) return { kind: "new" }
    if (numbers.length > 1) return { kind: "ask" }
    const n = numbers[0]
    if (n === undefined) return { kind: "new" }
    const requirement = requirementText(raw)
    if (!requirement) return { kind: "ask" }
    return { kind: "target", n, requirement }
  }

  if (VISUAL_EDIT.test(clause)) return targets.length === 1
    ? { kind: "target", n: targets[0]!, requirement: raw }
    : { kind: "ask" }

  const additive = hasAdditive(raw, clause)
  const reference = implicitQuestReference(clause)
  if (!refinementFrame(clause) || !(additive || reference || startsStrongUpdate(clause))) return { kind: "new" }

  if (!targets.length) return reference ? { kind: "ask" } : { kind: "new" }
  if (targets.length > 1) return { kind: "ask" }
  const n = targets[0]!
  const requirement = requirementText(raw)
  if (!requirement) return { kind: "ask" }
  return { kind: "target", n, requirement }
}
