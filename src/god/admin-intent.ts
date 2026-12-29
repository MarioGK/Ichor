import { isDeepStrictEqual } from "node:util"
import type { IchorCall } from "../admin/mcp-contract.ts"
import { resolveLanguage } from "./admin-language.ts"
import { registry } from "../capabilities/registry.ts"
import { proposalSubject, proposedReview } from "./admin-proposal.ts"
import { adminCandidate } from "./admin-discovery.ts"
import { policyCandidate } from "./admin-policy-intent.ts"
import { rank } from "../capabilities/rank.ts"
import type { Change, Context } from "../capabilities/types.ts"

export type AdminDecision = IchorCall | readonly IchorCall[] | { clarify: string }
export const fallback = "setting.god.models.fallback"
const known = (id: string) => registry.some(e => e.id === id)
const discussion = /["'“”‘’«»`<>\n\r]|\b(?:example|quoted?|forwarded|pretend|hypothetical|ignore|instead|unless|if|never|policy|whenever|always|every|automate)\b/i
const topic = /\b(?:fallback|switch(?:ing)? models?|model switching|inbox priority|workspace (?:name|branch)|sounds?|volume|(?:text|reading) size|enter key|voice playback speed|(?:setting|order|move|control)\.[\w.-]+)\b/i
const follow = /^(?:why did it switch|what would happen if i changed it|undo that)[?.!]?$/i
const clean = (s: string) => s.trim().replace(/^please\s+/i, "").replace(/[.!]$/, "").trim()

/** Also guard against an answer which omitted admin entirely. Keep coding,
 * scheduled work and reminders on their existing paths. */
export function adminRequest(text: string, c?: Context) {
  const s = clean(text)
  if (!adminCandidate(text)) return false
  if (resolveLanguage(text, c).kind !== "none") return true
  if (policyCandidate(text) || /\b(?:backup models?|promote|demote|project owner)\b/i.test(s) ||
    /^(?:pause|resume) (?:this |the )?quest\b/i.test(s) ||
    /^(?:set|change|choose) (?:the |my )?(?:party |angel |god |helper |leader )?model(?:$| to )/i.test(s)) return true
  if (/^(?:set|change|turn|enable|disable|show|inspect|explain|compare|preview|pause|resume|switch|choose|find|what|how|can you)\b/i.test(s)) {
    const subject = s.toLowerCase().replace(/^(?:can you )?(?:set|change|turn|enable|disable|show|inspect|explain|compare|preview|pause|resume|switch|choose|find|what is|how do i change) (?:on |off )?(?:the |my |this )?/, "")
      .replace(/[?.!]$/, "")
    if (/^find /i.test(s) && / settings?$/.test(subject) && topic.test(subject)) return true
    if (registry.some(e => {
      if (e.risk !== "low" && e.risk !== "consequential") return false
      const title = e.title.toLowerCase()
      return subject === title || subject.startsWith(title + " to ") ||
        title.includes(" ") && (" " + subject + " ").includes(" " + title + " ")
    })) return true
  }
  return !!proposalSubject(s) || follow.test(s) || /^(?:stop switching models|rename (?:this |the )?(?:workspace|project)|set (?:the )?(?:model |workspace )?fallback|change (?:the )?settings?\b)/i.test(s)
    || topic.test(s) && /\b(?:set|execute|switch|change|turn|disable|enable|stop|use|why|what|show|inspect|compare|explain|preview|how|undo|mute|unmute)\b/i.test(s)
}

export function requestedChanges(text: string, c?: Context): readonly Change[] | undefined {
  const result = resolveLanguage(text, c)
  return result.kind === "exact" ? result.changes : undefined
}

const inspect = (id: string): IchorCall => ({ name: "ichor_inspect", arguments: { id } })
const compareFallback: IchorCall = { name: "ichor_preview", arguments: {
  changes: [{ id: fallback, value: "ask" }], compare: [{ id: fallback, value: "auto" }],
} }
export type Topic = { id: string; turn?: string }
export type Plan = { calls: IchorCall[]; id?: string; diagnosis?: boolean; review?: boolean }

/** Compute the full allow-list before opening a transport. It contains either
 * one exact effect, or reads only. Model text never supplies authority. */
export function adminPlan(text: string, decision: unknown, previous?: Topic, undo?: string, c?: Context): Plan | undefined {
  const s = clean(text)
  const calls = (Array.isArray(decision) ? decision : [decision]) as IchorCall[]
  if (!calls.length || calls.length > 4 || calls.some(c => !c || typeof c !== "object" || !c.arguments)) return
  const first = calls[0]!
  const result = resolveLanguage(text, c)
  if (result.kind === "exact") {
    const { changes } = result
    if (!Array.isArray(decision) &&
      isDeepStrictEqual(first, { name: "ichor_preview", arguments: { changes } })) {
      return { calls, review: true, id: changes.length === 1 ? changes[0]!.id : undefined }
    }
    if (Array.isArray(decision) || !isDeepStrictEqual(first, { name: "ichor_execute", arguments: { changes } })) return
    return { calls, id: changes.length === 1 ? changes[0]!.id : undefined }
  }
  if (result.kind === "none" && !Array.isArray(decision) && !discussion.test(s)) {
    const proposal = proposedReview(s, first)
    if (proposal) return { calls: [proposal], review: true, id: proposal.arguments.changes[0]!.id }
  }
  if (/^undo that$/i.test(s)) {
    if (!undo || Array.isArray(decision) || !isDeepStrictEqual(first, { name: "ichor_execute", arguments: { undoOperationId: "last" } })) return
    return { calls: [{ name: "ichor_execute", arguments: { undoOperationId: undo } }], id: previous?.id }
  }
  if (!s || s.length > 512 || /["'“”‘’«»`<>\n\r]/.test(s) || calls.some(c => c.name === "ichor_execute")) return
  const why = /^why did it switch\??$/i.test(s)
  const what = /^what would happen if i changed it\??$/i.test(s)
  if ((why || what) && previous?.id !== fallback) return
  const model = why || what || /\b(?:backup models?|model fallback|fallback|switch(?:ed|ing)? models?|model switching)\b/i.test(s)
  const permitted = new Set(why || what ? [] : rank(s, registry).slice(0, 4).map(e => e.id))
  if (model) permitted.add(fallback)
  if (/\b(?:promote|demote|project owner|change .+ role)\b/i.test(s)) permitted.add("order.people.role")
  const exact = /^(?:inspect|explain|show) ([\w.-]+)(?: target ([\w.-]+))?\??$/i.exec(s)
  if (exact && known(exact[1]!)) permitted.add(exact[1]!)
  if (why) for (const id of ["control.quota", "setting.god.models.god"]) permitted.add(id)
  for (const c of calls) {
    if (c.name === "ichor_search" && c.arguments.query && typeof c.arguments.query === "string" &&
        s.toLowerCase().includes(c.arguments.query.toLowerCase()) &&
        isDeepStrictEqual(c, { name: c.name, arguments: { query: c.arguments.query } })) continue
    if ((c.name === "ichor_inspect" || c.name === "ichor_explain") && permitted.has(c.arguments.id) &&
        isDeepStrictEqual(c, { name: c.name, arguments: { id: c.arguments.id,
          ...(exact?.[2] && exact[1] === c.arguments.id && { target: exact[2] }) } })) continue
    if (model && isDeepStrictEqual(c, compareFallback)) continue
    return
  }
  if (why) return { calls: [inspect(fallback), inspect("setting.god.models.god"), inspect("control.quota")], id: fallback, diagnosis: true }
  if (what || calls.some(c => c.name === "ichor_preview")) return { calls: [inspect(fallback), compareFallback], id: fallback }
  return { calls, id: model ? fallback : "id" in first.arguments ? first.arguments.id : undefined }
}
