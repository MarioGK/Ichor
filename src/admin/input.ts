import { types } from "node:util"
import { looksSecret } from "../secret.ts"
import type { AdminRequest } from "../admin-protocol.ts"

export function requireAdmin(ok: unknown): asserts ok {
  if (!ok) throw Error("Administration request unavailable.")
}

export function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id) && !looksSecret(id)
}

// Copy before the first await. Never invoke an accessor, proxy trap or toJSON.
// Canonical object keys make retries independent of property insertion order.
export function copyAdminData(input: unknown, envelope = false): unknown {
  let nodes = 4096, remaining = 65536
  function copy(value: unknown, depth: number): unknown {
    requireAdmin(--nodes >= 0 && depth <= 12)
    if (typeof value === "string") {
      requireAdmin(value.length <= 8192 && (remaining -= value.length) >= 0 && !looksSecret(value))
      return value
    }
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return value
    requireAdmin(typeof value === "object" && !types.isProxy(value))
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value)
    requireAdmin(array ? proto === Array.prototype : proto === Object.prototype || proto === null)
    const keys = Reflect.ownKeys(value)
    requireAdmin(keys.length <= 257 && (!array || keys.length === value.length + 1))
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      if (array && key === "length") continue
      requireAdmin(typeof key === "string" && key.length <= 256 && (remaining -= key.length) >= 0 &&
        !/^(?:__proto__|constructor|prototype|order|orders|session|bearer|password|token|credential|apiKey|secret)$/i.test(key))
      if (array) requireAdmin(/^(0|[1-9]\d*)$/.test(key) && Number(key) < value.length)
      const field = Object.getOwnPropertyDescriptor(value, key)
      requireAdmin(field?.enumerable && "value" in field)
      // SDK listTools() sends an explicit undefined params property.
      if (envelope && !depth && key === "params" && field.value === undefined) continue
      out[key] = copy(field.value, depth + 1)
    }
    return Object.freeze(array ? Object.values(out) : Object.fromEntries(Object.keys(out).sort().map(k => [k, out[k]])))
  }
  return copy(input, 0)
}

export function copyAdminInput(input: unknown): unknown {
  return copyAdminData(input)
}

export function parseRequest(input: unknown): AdminRequest {
  const request = copyAdminInput(input) as AdminRequest
  requireAdmin(request && Object.keys(request).every(k => ["requestId", "changes", "previewId"].includes(k)) &&
    validId(request.requestId) && (request.previewId === undefined || validId(request.previewId)) &&
    Array.isArray(request.changes) && request.changes.length > 0 && request.changes.length <= 32)
  for (const x of request.changes) {
    requireAdmin(x && Object.hasOwn(x, "value") && Object.keys(x).every(k => ["id", "target", "value"].includes(k)) &&
      typeof x.id === "string" && (x.target === undefined || typeof x.target === "string"))
  }
  const reversed = [...request.changes].reverse()
  if (quietEndpoints(reversed)) return Object.freeze({ ...request, changes: Object.freeze(reversed) })
  return request
}

const start = "setting.ichor.notifications.from", end = "setting.ichor.notifications.to"
type Endpoint = { id: string; target?: string }
export function quietEndpoints(items: readonly Endpoint[]) {
  return items.length === 2 && items[0]?.id === start && items[1]?.id === end &&
    items.every(item => item.target === undefined)
}
