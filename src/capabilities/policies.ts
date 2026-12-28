import { partyQuota } from "../policies/quota.ts"
import type { PolicyCommand } from "../policy-protocol.ts"
import type { Context, Entry, Exclusion, Observation, Source } from "./types.ts"

const operations = {
  inspect: ["Inspect standing policies", "See saved terms, evidence, limits and private history.", "Inspection grants no authority."],
  draft: ["Draft a standing policy", "You or your God in private chat can propose exact workspace terms.", "A draft stays inactive until you review and authorize it in Settings."],
  edit: ["Edit a standing policy", "Only you can replace the terms in Settings.", "Editing ends authority and requires a new review."],
  review: ["Review a standing policy", "Check the exact conditions, actions, budget, cooldown and duration in Settings.", "Review alone enables nothing."],
  authorize: ["Authorize a standing policy", "Only you can authorize the reviewed revision in Settings.", "Eligible changes can run without another prompt until stopped or expired."],
  pause: ["Pause a standing policy", "Only you can pause the policy in Settings.", "Authority ends immediately. Previous changes remain."],
  revoke: ["Revoke a standing policy", "Only you can revoke the policy in Settings.", "Revocation ends authority permanently and preserves history."],
  undo: ["Undo a policy change", "Only you can request reversal of a recorded change in Settings.", "A newer change blocks reversal. Confirm when asked."],
} satisfies Record<PolicyCommand["action"], [string, string, string]>

function inspect(c: Context, target?: string): Observation {
  const state = c.me.owner && c.audience === "private" && c.project &&
    (target === undefined || target === c.project.id) && c.snapshot.policyState
  if (!state)
    return { freshness: "unknown", evidence: [], unknown: "Open private workspace Settings to check standing policies." }
  const view = state as Observation
  const reading = c.project && partyQuota(c.project.id)
  if (!reading?.exhausted || !Array.isArray(view.effective) || view.effective.length) return view
  return { ...view, evidence: [...view.evidence,
    "Party reported a quota limit at " + new Date(reading.at).toISOString() +
    ". Review allowed alternatives or Ask me in Models. No standing policy is active."] }
}

export const exclusions: Exclusion[] = []
export const entries: Entry[] = Object.entries(operations).map(([action, [title, description, effect]]): Entry => {
  const sources: Source[] = [{ kind: "control", id: "policy." + action }]
  if (action === "inspect") sources.push({ kind: "setting", place: "god", tab: "routines", item: "policies" })
  const reason = "Use the private policy controls in Settings."
  return {
    id: "control.policy." + action, sources, title, description, consequences: [effect],
    aliases: ["automation", "policies", action], choices: [{ label: title, value: action }],
    link: "#w/{project}/setup/routines/policies", scope: "workspace", audience: "owner",
    risk: action === "inspect" ? "read" : "protected", reversibility: "none", policyEligible: false,
    adapter: {
      intent: { kind: action === "inspect" ? "inspect" : "protected-ui" },
      inspect,
      validate: () => ({ ok: false, reason }),
      simulate(c, { id }) {
        const before = inspect(c)
        return { id, before, after: before, conflicts: [reason], consequences: [effect], eligible: false }
      },
    },
  }
})
