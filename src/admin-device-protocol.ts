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

export type QuietPair = { from: string; to: string }
type QuietEnvelope = Omit<Envelope, "field"> & { field: "quietHours" }
export type QuietRequest = QuietEnvelope & (
  | { kind: "read" }
  | { kind: "apply"; expectedRevision: string; value: QuietPair }
)
export type QuietReply = QuietEnvelope & (
  | { kind: "readback" | "ack"; value: QuietPair; revision: string }
  | { kind: "unavailable"; value: null }
)

export function quietPair(x: unknown): x is QuietPair {
  if (!x || typeof x !== "object" || Array.isArray(x) || Object.keys(x).length !== 2 ||
    !Object.hasOwn(x, "from") || !Object.hasOwn(x, "to")) return false
  const { from, to } = x as QuietPair
  return deviceValue("from", from) && deviceValue("to", to)
}

export const quietRevision = ({ from, to }: QuietPair, subscription: string) =>
  JSON.stringify(["quietHours", from, to, subscription])

export function quietRevisionMatches(revision: unknown, value?: QuietPair): revision is string {
  if (typeof revision !== "string" || revision.length > 110) return false
  try {
    const [, from, to, token] = JSON.parse(revision)
    return quietPair({ from, to }) && typeof token === "string" && /^[a-f0-9]{64}$/.test(token) &&
      revision === quietRevision(value ?? { from, to }, token)
  } catch { return false }
}

export function quietRequest(x: unknown): x is QuietRequest {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false
  const r = x as QuietRequest
  const id = (s: unknown) => typeof s === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s)
  const keys = ["operation", "challenge", "field", "expires", "expectedRevision", "kind"]
  if (r.kind === "apply") keys.push("value")
  if (Object.keys(x).length !== keys.length || !keys.every(k => Object.hasOwn(x, k)) ||
    !id(r.operation) || !id(r.challenge) || r.operation === r.challenge || r.field !== "quietHours" ||
    !Number.isSafeInteger(r.expires) || r.expires <= Date.now()) return false
  return r.kind === "read" ? r.expectedRevision === null || quietRevisionMatches(r.expectedRevision) :
    r.kind === "apply" && quietRevisionMatches(r.expectedRevision) && quietPair(r.value)
}

// JSON.parse silently keeps the last occurrence of a repeated key. Count member
// separators outside strings before and after parsing, including nested objects.
export function repeatedKeys(raw: string, parsed: object) {
  const members = (json: string) => json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length
  return members(raw) !== members(JSON.stringify(parsed))
}
