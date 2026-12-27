import { localNumber } from "../conversation-target.ts"
import { decisionActor } from "../engine/decision-actor.ts"
import { canRejectQuest } from "../reject-quest.ts"
import { settlesAsk } from "../needs.ts"
import { decisionAuthor } from "../owner-action.ts"
import type { QuestDecision } from "../quest-decision.ts"
import { all, get } from "../store.ts"
import type { Message, Quest, QuestPriority, TurnDone } from "../types.ts"
import { refinement } from "./refinement.ts"

type Control = "go" | "push" | "change" | "stop" | "again" | "anyway" | "pause" | "resume" | "add" | "first" | "priority" | "reject"

const commands = {
  go: /^(?:go|go ahead(?: with)?|approve(?: (?:the )?plan)?|approve (?:the )?plan for)$/i,
  push: /^(?:push|release|ship|go live|approve (?:the )?release(?: of| for)?|publish)$/i,
  stop: /^stop$/i,
  reject: /^reject(?: (?:the )?plan(?: for)?)?$/i,
  first: /^(?:put |move )?first$/i,
  again: /^(?:retry|try again|restart)$/i,
  anyway: /^start anyway$/i,
  pause: /^pause$/i,
  resume: /^resume$/i,
}

// Match the whole instruction. Model summaries, quoted history and citations
// never supply a verb or a missing quest number.
function directs(q: Quest, action: Control, raw: string, contextual: boolean, level?: QuestPriority) {
  const text = raw.trim().replace(/^please[ ,]+/i, "").replace(/[.!]$/, "").replace(/ now$/i, "").trim()
  if (/["'“”‘’`?？;\r\n]|\b(?:if|unless|maybe|perhaps|or|not|never|example|suppose|imagine|later)\b/i.test(text)) return false
  const refs = [...text.matchAll(/(?:\b(?:quest\s*#?|q)|#)\s*(\d+)\b/gi)]
  if (refs.length > 1 || (refs.length ? Number(refs[0]![1]) !== q.n : !contextual)) return false
  const command = text.replace(/(?:\b(?:quest\s*#?|q)|#)\s*\d+\b/i, " ").replace(/^[,:\s]+|[,:\s]+$/g, "").replace(/\s+/g, " ")
  if (action === "priority") {
    const requested = /^(?:(?:set|change|make|raise|lower|mark) )?(?:(?:the )?priority(?: of| for)?[ :]+)?(?:(?:to|as) )?(critical|high|normal|low)(?: priority)?$/i.exec(command)
    return !!level && requested?.[1]?.toLowerCase() === level
  }
  if (action === "change") return /^(?:change|revise|update|amend|request changes to)\b[,:\s]+(?:the plan[,:\s]+)?\S.+/i.test(command)
  if (action === "add") {
    if (contextual && /^(?:implement|apply|add|change|update|make|fix|replace|remove|increase|reduce|rename)\s+\S/i.test(command)) return true
    const request = refinement(text, contextual ? [q.n] : [])
    return request.kind === "target" && request.n === q.n
  }
  return commands[action].test(command)
}

export function chatDecision(q: Quest, action: Control, notes: Message[], done: TurnDone, turnIds: string[], level?: QuestPriority) {
  const source = notes[0]
  if (!source || notes.length !== 1 || !turnIds.includes(source.id)) return
  const p = get("project", q.project), m = get("message", source.id)
  const fresh = p?.fresh?.at(-1)?.at ?? 0
  if (!p || p.archived || !m || m.project !== p.id || m.note !== "open" || m.became || m.projectAnswerTo
    || m.text !== source.text || m.by !== source.by || m.retrySeq !== source.retrySeq || m.at < Math.max(fresh, q.at)
    || m.cites?.length || m.quest || m.question || m.state === "failed" || m.questChat && action !== "add"
    || localNumber(p.id, q.n) !== q || q.joined || q.help?.state === "asked" && action === "add") return
  const by = decisionAuthor(m)
  if (!by || turnIds.some(id => {
    const other = get("message", id)
    return !other || other.project !== p.id || other.by !== by || (other.id !== m.id && decisionAuthor(other) !== by)
  })) return
  if ([done, m.done].some(d => d?.steers?.some(s => s.notes.includes(m.id))
    || d?.answers?.some(a => a.note === m.id) || d?.quests?.some(x => x.notes.includes(m.id)))) return
  const parent = m.re?.message ? get("message", m.re.message) : undefined
  if (m.re?.message && (!parent || parent.project !== p.id || parent.at > m.at || parent.at < fresh
    || parent.question || parent.notice || parent.other || parent.to || parent.about)) return
  const contextual = [m.questChat, m.about, m.re?.quest, parent?.quest].includes(q.id)
  if (parent?.asks) {
    if (parent.from !== "god" || parent.at < Math.max(q.at, q.events?.at(-1)?.at ?? 0)) return
    const messages = all("message").filter(x => x.project === p.id)
    const index = new Map(messages.map(x => [x.id, x]))
    if (messages.some(x => x.id !== m.id && x.from === "you" && settlesAsk(x, parent, index))) return
  }
  let instruction = m.text
  let bound = contextual
  if (parent?.asks && /^(?:yes|confirm|confirmed)[.!]?$/i.test(m.text.trim())) {
    if (action === "add" || action === "change" || !/\?$/.test(parent.text)) return
    instruction = parent.text.replace(/^(?:shall I|should I|do you want me to)\s+/i, "").slice(0, -1)
    bound = false
  }
  const accepted = action === "stop" && canRejectQuest(q) && directs(q, "reject", instruction, bound) ? "reject" : action
  if (!directs(q, accepted, instruction, bound, level)) return
  const actor = decisionActor(p.id, by)
  if (!actor || (actor.role !== "global" && !(actor.role === "project" && action === "first")
    && !["pause", "resume", "add"].includes(action))) return
  const decision: QuestDecision = { actor, action: accepted === "add" ? "say" : accepted }
  return { by, decision }
}
