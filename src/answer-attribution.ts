import { createHash } from "node:crypto"
import type { AnswerAttribution } from "./types.ts"

type Evidence = {
  id: string
  actor: string
  action: string
  revision: string
  value_hash: string
  target_id: string
  at: number
}

export type AnswerSnapshot = Omit<AnswerAttribution, "at"> & {
  account: string
  revision: number
}

export function displayName(name: unknown): name is string {
  return typeof name === "string" && !!name && name === name.trim() && name.length <= 80
    && !/[\x00-\x1f\x7f]/.test(name)
}

export function acceptanceHash(r: Evidence, s: AnswerSnapshot, source: string, previous?: string) {
  return createHash("sha256").update(JSON.stringify([
    r.id, r.actor, r.action, r.revision, r.value_hash, r.target_id, r.at,
    s.account, s.name, s.role, s.action, s.revision, source, previous,
  ])).digest("hex")
}
