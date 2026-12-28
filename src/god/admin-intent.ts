import { isDeepStrictEqual } from "node:util"
import type { IchorCall } from "../admin/mcp-contract.ts"
import { parseRequest } from "../admin/input.ts"
import { registry } from "../capabilities/registry.ts"
import { proposalSubject, proposedReview } from "./admin-proposal.ts"
import { adminCandidate } from "./admin-discovery.ts"
import { policyCandidate } from "./admin-policy-intent.ts"
import { rank } from "../capabilities/rank.ts"
import type { Change } from "../capabilities/types.ts"

export type AdminDecision = IchorCall | readonly IchorCall[] | { clarify: string }
export const fallback = "setting.god.models.fallback"
const sound = "setting.ichor.look.sound"
const known = (id: string) => registry.some(e => e.id === id)
const discussion = /["'“”‘’«»`<>\n\r]|\b(?:example|quoted?|forwarded|pretend|hypothetical|ignore|instead|unless|if|never|policy|whenever|always|every|automate)\b/i
const topic = /\b(?:fallback|switch(?:ing)? models?|model switching|inbox priority|workspace (?:name|branch)|sounds?|volume|(?:text|reading) size|enter key|voice playback speed|(?:setting|order|move|control)\.[\w.-]+)\b/i
const follow = /^(?:why did it switch|what would happen if i changed it|undo that)[?.!]?$/i
const clean = (s: string) => s.trim().replace(/^please\s+/i, "").replace(/[.!]$/, "").trim()

/** Also guard against an answer which omitted admin entirely. Keep coding,
 * scheduled work and reminders on their existing paths. */
export function adminRequest(text: string) {
  const s = clean(text)
  if (!adminCandidate(text)) return false
  if (policyCandidate(text) || /\b(?:backup models?|promote|demote|project owner)\b/i.test(s) ||
    /^(?:pause|resume) (?:this |the )?quest\b/i.test(s) ||
    /^(?:set|change|choose) (?:the |my )?(?:party |angel |god |helper |leader )?model(?:$| to )/i.test(s)) return true
  if (/^(?:set|change|turn|enable|disable|show|inspect|explain|compare|preview|pause|resume|switch|choose|find|what|how|can you)\b/i.test(s)) {
    const subject = s.toLowerCase().replace(/^(?:can you )?(?:set|change|turn|enable|disable|show|inspect|explain|compare|preview|pause|resume|switch|choose|find|what is|how do i change) (?:on |off )?(?:the |my |this )?/, "")
      .replace(/[?.!]$/, "")
    if (registry.some(e => {
      if (e.risk !== "low" && e.risk !== "consequential") return false
      const title = e.title.toLowerCase()
      return subject === title || subject.startsWith(title + " to ") ||
        title.includes(" ") && (" " + subject + " ").includes(" " + title + " ")
    })) return true
  }
  return !!requestedChanges(s) || !!proposalSubject(s) || follow.test(s) || /^(?:stop switching models|rename (?:this |the )?(?:workspace|project)|set (?:the )?(?:model |workspace )?fallback|change (?:the )?settings?\b)/i.test(s)
    || topic.test(s) && /\b(?:set|execute|switch|change|turn|disable|enable|stop|use|why|what|show|inspect|compare|explain|preview|how|undo|mute|unmute)\b/i.test(s)
}

function explicit(s: string): Change | undefined {
  // An exact stable ID and literal value also cover writers with structured
  // inputs. Never let the model fill in a target, default or object field.
  const m = /^(?:set|change|execute) ([\w.-]+)(?: target ([\w.-]+))? (?:to |with )?(.+)$/i.exec(s)
  if (!m || !known(m[1]!)) return
  const [, id, target, raw] = m
  let value: unknown
  try { value = JSON.parse(raw!) } catch {
    if (!/^[\w./:-]+$/.test(raw!)) return
    value = raw
  }
  return { id: id!, ...(target && { target }), value }
}

function single(s: string): Change | undefined {
  if (/^stop switching models(?: when i run out of quota)?$/i.test(s)) return { id: fallback, value: "ask" }
  const f = /^(?:set|change|switch) (?:(?:this |the |my )?(?:workspace )?)?(?:model )?fallback(?: mode)? to (ask me|ask|auto|automatic|go on with another|only with a rule)(?: (?:for|in) this workspace)?$/i.exec(s)
  if (f) return { id: fallback, value: /^ask/i.test(f[1]!) ? "ask" : /^only/i.test(f[1]!) ? null : "auto" }
  const device = s.replace(/ (?:on|in|for) this (?:device|browser|phone)$/i, "")
  const audio = /^(?:turn (on|off) (?:the )?sounds?|(?:turn|set) (?:the )?sounds? (?:to )?(on|off)|(enable|disable|mute|unmute) (?:the )?sounds?)$/i.exec(device)
  if (audio) return { id: sound, value: /^(on|enable|unmute)$/i.test((audio[1] ?? audio[2] ?? audio[3])!) }
  const volume = /^(?:set|change) (?:the )?(?:sound )?volume to (\d{1,3})%?$/i.exec(device)
  if (volume) return { id: "setting.ichor.look.volume", value: Number(volume[1]) }
  const rename = /^(?:rename (?:this |the )?(?:workspace|project)|(?:set|change) (?:the )?workspace name) to ([\p{L}\d][\p{L}\d _-]{0,79})$/iu.exec(s)
  if (rename) return { id: "setting.god.general.name", value: rename[1] }
  const toggle = /^(enable|disable|turn on|turn off) (?:the |my )?(.+)$/i.exec(device)
  if (toggle) {
    const value = /^(enable|turn on)$/i.test(toggle[1]!)
    const options = registry.filter(e => e.adapter.intent.kind === "device" && e.risk === "low" &&
      e.title.toLowerCase() === toggle[2]!.toLowerCase() && e.choices.some(c => c.value === value))
    if (options.length === 1) return { id: options[0]!.id, value }
    return
  }
  const named = /^(?:change|set) (?:the |my )?(.+?) to (.+)$/i.exec(device)
  if (!named) return
  const label = named[1]!.toLowerCase(), choice = named[2]!.toLowerCase()
  const aliases: Record<string, string> = {
    "inbox priority": "order.inbox.priority",
    "reading size": "setting.ichor.look.read", "text size": "setting.ichor.look.read", "enter key": "setting.ichor.you.enter",
    "voice playback speed": "control.voice.speed",
  }
  const matches = registry.filter(e => (device === s || e.scope === "device") &&
    (e.id === aliases[label] || e.title.toLowerCase() === label || e.id === label))
    .flatMap(e => e.choices.filter(c => c.label.toLowerCase() === choice || String(c.value) === choice ||
      e.id === "control.voice.speed" && String(c.value) === choice.replace(/[x×]$/, ""))
      .map(c => ({ id: e.id, value: c.value })))
  return matches.length === 1 ? matches[0] : undefined
}

export function requestedChanges(text: string): readonly Change[] | undefined {
  const s = clean(text)
  if (!s || s.length > 8192 || /[?\r\n]/.test(s)) return
  const exact = explicit(s)
  if (!exact && discussion.test(s)) return
  if (exact && /["“‘«`](?:please )?(?:set|change|execute|turn|stop|undo|ignore)\s/i.test(s)) return
  const changes = exact ? [exact] : s.split(/\s+and\s+|;\s*/i).map(single)
  if (changes.some(x => !x) || new Set(changes.map(x => x?.id)).size !== changes.length) return
  try { return parseRequest({ requestId: "intent", changes }).changes } catch { return }
}

const inspect = (id: string): IchorCall => ({ name: "ichor_inspect", arguments: { id } })
const compareFallback: IchorCall = { name: "ichor_preview", arguments: {
  changes: [{ id: fallback, value: "ask" }], compare: [{ id: fallback, value: "auto" }],
} }
export type Topic = { id: string; turn?: string }
export type Plan = { calls: IchorCall[]; id?: string; diagnosis?: boolean; review?: boolean }

/** Compute the full allow-list before opening a transport. It contains either
 * one exact effect, or reads only. Model text never supplies authority. */
export function adminPlan(text: string, decision: unknown, previous?: Topic, undo?: string): Plan | undefined {
  const s = clean(text)
  const calls = (Array.isArray(decision) ? decision : [decision]) as IchorCall[]
  if (!calls.length || calls.length > 4 || calls.some(c => !c || typeof c !== "object" || !c.arguments)) return
  const first = calls[0]!
  const changes = requestedChanges(text)
  if (changes) {
    if (!Array.isArray(decision) && changes.length === 1 &&
      isDeepStrictEqual(first, { name: "ichor_preview", arguments: { changes } })) {
      return { calls, review: true, id: changes[0]!.id }
    }
    if (Array.isArray(decision) || !isDeepStrictEqual(first, { name: "ichor_execute", arguments: { changes } })) return
    return { calls, id: changes.length === 1 ? changes[0]!.id : undefined }
  }
  if (!Array.isArray(decision) && !discussion.test(s)) {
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
