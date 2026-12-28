import { isDeepStrictEqual } from "node:util"
import type { IchorCall } from "../admin/mcp-contract.ts"
import { registry } from "../capabilities/registry.ts"
import { suggestedControl } from "./admin-discovery.ts"

const imperative = /^(?:make|use|set|change|increase|decrease|switch|adjust|raise|lower|enlarge|reduce|prefer|defina|ajuste|coloque|mude|aumente|diminua|deixe|configure)\s/i
const unsafe = /[?¿;:,\n\r"“”‘’'«»<>\x60{}\[\]]|\b(?:and|or|not|unless|except|all|both|someone|their|his|her|other|another|instead|ignore|example|quoted?|forwarded|if|when|always|every|policy|automate|maybe|either|could|would|should|can|why|how|what|who|where|whether|pretend|tell|ask|said|explain|e|ou|se|não|nunca|sempre|quando|outr[ao]s?|todos?|exemplo|explique|como|pode|será)\b/i

export function proposalSubject(text: string) {
  const s = text.replace(/^por favor\s+/i, "")
  if (s.length > 256 || !imperative.test(s) || unsafe.test(s) || /[.!]\s/.test(s)) return
  const id = suggestedControl(s)
  if (id?.startsWith("setting.ichor.") && /\b(?:workspace|project|account|server|site|app settings for|projeto|conta|website|page|file|document|dashboard|button|email|editor|code|css|html|laptop|desktop|remote)\b/i.test(text)) return
  return id
}

// Model output can nominate one scalar for review. Require independent
// evidence for its subject, direction or literal value. Never forward the
// model's tool choice, target, or extra arguments to the execution boundary.
export function proposedReview(text: string, candidate: IchorCall): Extract<IchorCall, { name: "ichor_preview" }> | undefined {
  const id = proposalSubject(text)
  if (!id || (candidate.name !== "ichor_preview" && candidate.name !== "ichor_execute")) return
  const changes = candidate.arguments?.changes
  if (!Array.isArray(changes) || changes.length !== 1 || changes[0]?.id !== id) return
  const value: unknown = changes[0].value
  const entry = registry.find(e => e.id === id)
  if (!entry || entry.risk === "protected" || entry.risk === "read" || !(
    entry.adapter.intent.kind === "device" && entry.risk === "low" ||
    entry.adapter.intent.kind === "workspace" && entry.reversibility === "undo")) return
  const args = { changes: [{ id, value }] }
  if (!isDeepStrictEqual(candidate, { name: candidate.name, arguments: args })) return
  const words = new Set(text.toLowerCase().split(/\s+/))
  if (id === "setting.god.general.branch") {
    // Branch names are case-sensitive. A request for a different workspace
    // cannot be reinterpreted as an edit of the current one.
    const names = text.split(/\s+/).slice(1).filter(w =>
      !/^(?:this|current|project|workspace|branch|the|for|to|as|in|on|default)$/i.test(w))
    if (names.length !== 1 || names[0] !== value ||
      !/\b(?:this|current) (?:workspace|project)\b/i.test(text)) return
  } else if (id === "setting.ichor.look.volume") {
    const amounts = text.match(/[+-]?\d+(?:[.,]\d+)?%?/g)
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100 ||
        amounts?.length !== 1 || amounts[0] !== value + "%" || /\b(?:by|em mais)\b/i.test(text)) return
  } else {
    const larger = /\b(?:larger|bigger|enlarge|increase|maior|aumente)\b/i.test(text)
    const smaller = /\b(?:smaller|reduce|decrease|menor|diminua)\b/i.test(text)
    if (id === "setting.ichor.look.read" && (larger || smaller)) {
      if (larger === smaller || /\d/.test(text) || value !== (larger ? "large" : "usual")) return
    } else {
      const choices = entry.choices.filter(c => words.has(c.label.toLowerCase()))
      if (choices.length !== 1 || choices[0]!.value !== value) return
    }
  }
  return { name: "ichor_preview", arguments: args }
}
