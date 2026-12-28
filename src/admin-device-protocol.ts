import type { DeviceIntent } from "./capabilities/personal.ts"
import { savedPush, SPEEDS, strengths, type PushPrefs } from "./device-preferences.ts"

export type DeviceField = DeviceIntent["field"]
export type DeviceValue = DeviceIntent["value"]
type Envelope = {
  operation: string
  challenge: string
  field: DeviceField
  expires: number
  expectedRevision: string | null
}
export type DeviceRequest = Envelope & (
  | { kind: "read" }
  | { kind: "apply"; expectedRevision: string; value: DeviceValue }
)
export type DeviceReply = Envelope & (
  | { kind: "readback" | "ack"; value: DeviceValue; revision: string }
  | { kind: "unavailable"; value: null }
)

export const pushField = (field: DeviceField): field is keyof PushPrefs =>
  ["needs", "live", "called", "quiet", "from", "to"].includes(field)

const choices: Record<DeviceField, readonly unknown[]> = {
  enter: ["send", "line"], read: ["usual", "large", "largest"], strength: strengths,
  sound: [true, false], anyway: [true, false], speed: SPEEDS, volume: [],
  needs: [true, false], live: [true, false], called: [true, false], quiet: [true, false], from: [], to: [],
}
export function deviceValue(field: DeviceField, value: unknown): value is DeviceValue {
  if (field === "volume") return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100
  if (field === "from" || field === "to") return typeof value === "string" && savedPush({ [field]: value })[field] === value
  return Object.hasOwn(choices, field) && choices[field].includes(value)
}

// Content revision for one enabled field. Sibling preferences never cross the socket.
export const deviceRevision = (field: DeviceField, value: DeviceValue) => JSON.stringify([field, value])
export function deviceRequest(x: unknown): x is DeviceRequest {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false
  const r = x as DeviceRequest
  const id = (s: unknown) => typeof s === "string" && /^[a-f0-9-]{36}$/.test(s)
  if (!id(r.operation) || !id(r.challenge) || typeof r.field !== "string" || !Object.hasOwn(choices, r.field) ||
    !Number.isSafeInteger(r.expires) || r.expires <= Date.now()) return false
  const revision = typeof r.expectedRevision === "string" && r.expectedRevision.length <= 64
  return r.kind === "read" ? (revision || r.expectedRevision === null) && Object.keys(x).length === 6 :
    r.kind === "apply" && revision && deviceValue(r.field, r.value) && Object.keys(x).length === 7
}
