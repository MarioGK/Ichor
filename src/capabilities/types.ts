import type { Me } from "../auth.ts"
import type { OrderName } from "../rights.ts"
import type { ActionWhat } from "../status.ts"
import type { Project, Quest } from "../types.ts"

export type Source =
  | { kind: "setting"; place: "ichor" | "god"; tab: string; item: string }
  | { kind: "order"; name: OrderName; field?: string }
  | { kind: "move"; what: ActionWhat }
  | { kind: "control"; id: string }

export type Exclusion = { source: Source; kind: "internal" | "protected-ui"; reason: string }
export type Scope = "global" | "workspace" | "quest" | "server" | "personal" | "device"
export type Audience = "all" | "member" | "projectOwner" | "owner" | "own"
export type Risk = "read" | "low" | "consequential" | "protected"
export type Reversibility = "none" | "undo" | "manual"
export type Choice = { label: string; value: unknown }

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T
/** Server-resolved scope. Never serialize the context or accept it from a caller.
 * Snapshot contains only authorized, sanitized data for this turn. */
export type Context = {
  readonly me: Readonly<Me>
  readonly project?: Readonly<Project>
  readonly quest?: Readonly<Quest>
  readonly device?: string
  readonly audience: "private" | "shared"
  readonly now: number
  readonly snapshot: Immutable<Record<string, unknown>>
}

export type Observation = {
  current?: unknown
  effective?: unknown
  evidence: readonly string[]
  unknown?: string
  freshness: "fresh" | "stale" | "unknown"
  at?: number
}
export type Change = { id: string; target?: string; value: unknown }
export type Preview = {
  id: string
  target?: string
  before: Observation
  after: Observation
  consequences: readonly string[]
  conflicts: readonly string[]
  eligible: boolean
}
export type Validation = { ok: true } | { ok: false; reason: string }

/** Describes the future execution path only. The entry ID identifies the operation.
 * No caller-supplied route, arguments, credentials or executable function. */
export type Intent =
  | { kind: "inspect" }
  | { kind: "protected-ui" }
  | { kind: "workspace" }
  | { kind: "fleet" }
  | { kind: "work" }
  | { kind: "personal" }
  | { kind: "device" }
  | { kind: "move"; what: ActionWhat }

export type Adapter = {
  readonly intent: Intent
  validate(context: Context, change: Change): Validation
  inspect(context: Context, target?: string): Observation
  simulate(context: Context, change: Change): Preview
}

export type Capability = {
  id: string
  title: string
  description: string
  aliases: readonly string[]
  consequences: readonly string[]
  choices: readonly Choice[]
  link: string
  scope: Scope
  audience: Audience
  risk: Risk
  reversibility: Reversibility
  /** Eligibility alone grants no authority. Only an explicit true can qualify. */
  policyEligible: boolean
}
export type Entry = Capability & { sources: readonly Source[]; adapter: Adapter }
