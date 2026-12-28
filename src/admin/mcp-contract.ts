import type { AdminResult } from "../admin-protocol.ts"
import type { Change } from "../capabilities/types.ts"
import type { PolicyTerms } from "../policy-protocol.ts"

export type PolicyDraft = Omit<PolicyTerms, "project"> & { recoveryMs: number }
type Lookup = { id: string; target?: string }
export type IchorCall =
  | { name: "ichor_search"; arguments: { query: string } }
  | { name: "ichor_explain"; arguments: Lookup }
  | { name: "ichor_inspect"; arguments: Lookup }
  | { name: "ichor_preview"; arguments: { changes: readonly Change[]; compare?: readonly Change[] } }
  | { name: "ichor_execute"; arguments: { changes: readonly Change[]; undoOperationId?: never; policyDraft?: never } |
      { undoOperationId: string; changes?: never; policyDraft?: never } |
      { policyDraft: PolicyDraft; changes?: never; undoOperationId?: never } }

export type AdminAuthorize = (call: IchorCall) => boolean
export type IchorReply = { text: string; result?: AdminResult }
