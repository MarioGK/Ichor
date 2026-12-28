import type { IchorCall } from "../admin/mcp-contract.ts"

export const policyHelp = "Please fill in each bracket. Draft a policy for this workspace, when Party quota is exhausted for [time], [set fallback to Ask me or switch Party to MODEL if available], duration [time], cooldown [time], recovery [time], max [N] actions, [N] changes, no spending. Use minutes, hours or days. Review and authorize only in Settings."

export function policyCandidate(text: string): boolean {
  return /^(?:please +)?(?:draft|create|propose|save|inspect|list|show|explain|review|authorize|enable|pause|edit|revoke|undo|can|could|would|what|how|which)\b[^\n]*\b(?:standing polic(?:y|ies)|policy for this workspace|policy draft)\b/i.test(text.trim()) ||
    /^(?:please )?(?:show|inspect|list) (?:me )?(?:(?:my|the) )?policies(?: (?:in|for) this workspace)?[.!?]?$/i.test(text.trim()) ||
    /^(?:please +)?(?:draft|create|propose|save) (?:a |an )?(?:inactive )?policy\b/i.test(text.trim())
}

const interval = "([1-9][0-9]{0,6} (?:minutes?|hours?|days?))"
const draft = new RegExp("^(?:please )?(?:draft|create|propose|save) (?:a |an )?(?:inactive )?(?:standing )?policy for this workspace" +
  "[,:] (?:when|after) Party quota (?:is exhausted for|exhaustion lasts) " + interval +
  ", (?:switch Party to ([a-z0-9_.-]+/[a-z0-9_./:\\[\\]-]+) if available|set (?:workspace )?fallback to Ask me)" +
  ", (?:duration|for) " + interval + ", cooldown " + interval + ", recovery " + interval +
  ", (?:max |at most )?([1-9][0-9]{0,3}) actions?, ([1-9][0-9]{0,3}) changes?, (?:no spending|zero spending|\\$0)[.!]?$", "i")

function milliseconds(value: string) {
  const n = parseInt(value, 10)
  return n * (/day/i.test(value) ? 1440 : /hour/i.test(value) ? 60 : 1) * 60_000
}

// The host reconstructs every field. A model cannot supply missing values,
// choose another workspace or turn a discussion into a saved proposal.
export function policyCall(text: string): IchorCall | undefined {
  if (text.length > 640 || /[\r\n]/.test(text)) return
  const s = text.trim()
  if (/^(?:please )?(?:show|inspect|list) (?:me )?(?:(?:my|the) )?(?:standing )?policies(?: (?:in|for) this workspace)?[.!?]?$/i.test(s))
    return { name: "ichor_inspect", arguments: { id: "control.policy.inspect" } }
  const m = draft.exec(s)
  if (!m) return
  const model = m[2]
  const policyDraft = {
    conditions: [{ kind: "partyQuotaExhausted" as const, sustainedMs: milliseconds(m[1]!) },
      ...(model ? [{ kind: "replacementAvailable" as const }] : [])],
    actions: [model ? { id: "setting.god.models.party", value: model }
      : { id: "setting.god.models.fallback", value: "ask" }],
    durationMs: milliseconds(m[3]!), cooldownMs: milliseconds(m[4]!), recoveryMs: milliseconds(m[5]!),
    maxActions: Number(m[6]), budget: { changes: Number(m[7]), usdCents: 0 as const },
  }
  return { name: "ichor_execute", arguments: { policyDraft } }
}

export function policyPrompt(text: string): string {
  if (!policyCandidate(text)) return ""
  const admin = policyCall(text) ?? { clarify: policyHelp }
  return "\nPrivate standing policies. Return only " + JSON.stringify({ admin }) +
    " in the JSON block. No other actions. A draft is inactive. Only the owner can review and authorize in Settings.\n"
}
