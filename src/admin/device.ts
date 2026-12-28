import { quietReply } from "./quiet.ts"
import type { QuietReply } from "../admin-device-protocol.ts"
import { deviceRevision, deviceValue, pushField, type DeviceField, type DeviceReply, type DeviceRequest, type DeviceValue } from "../admin-device-protocol.ts"
import { authorized, preferenceOrigin } from "../capabilities/access.ts"
import { bindVerifiedPreferences, deviceIntent, entries, preferenceField } from "../capabilities/personal.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { privateTable } from "../private-store.ts"
import type { Writer } from "./contracts.ts"

type Answer = Extract<DeviceReply, { revision: string }>
class LostReply extends Error {}
const waiting = new Map<string, (socket: object, reply: DeviceReply) => boolean>()
const unavailable = () => new Error("Check this setting on the originating device in a private conversation.")

/** The socket is supplied by the authenticated transport, never by the payload. */
export function handleDeviceReply(socket: object, input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false
  if ((input as QuietReply).field === "quietHours") return quietReply(socket, input as QuietReply)
  const reply = input as DeviceReply
  return typeof reply.challenge === "string" && (waiting.get(reply.challenge)?.(socket, reply) ?? false)
}

function channel(c: Context, change: Change, guard: () => void) {
  const origin = preferenceOrigin(c)
  const entry = entries.find(e => e.id === change.id)
  const field = preferenceField(change.id)
  if (!entry || !field || change.target !== undefined || (field === "called" && c.me.owner)) throw unavailable()
  const operation = crypto.randomUUID()
  function check() {
    guard()
    const current = preferenceOrigin(c)
    if (current.socket !== origin.socket || current.turn !== origin.turn || current.project !== origin.project ||
      current.revision !== origin.revision || !entry || !authorized(c, entry, undefined, "change")) throw unavailable()
  }
  function exchange(request: DeviceRequest) {
    return new Promise<Answer>((resolve, reject) => {
      const finish = (reply?: Answer, error?: Error) => {
        clearTimeout(timer)
        waiting.delete(request.challenge)
        if (reply) resolve(reply)
        else reject(error ?? unavailable())
      }
      const timer = setTimeout(() => finish(undefined, new LostReply()), Math.max(0, request.expires - Date.now()))
      waiting.set(request.challenge, (socket, reply) => {
        if (socket !== origin.socket || reply.operation !== operation || reply.field !== field ||
          reply.expires !== request.expires || reply.expectedRevision !== request.expectedRevision ||
          Date.now() >= request.expires) return false
        try { check() } catch { finish(); return false }
        if (reply.kind === "unavailable") {
          if (reply.value !== null || Object.keys(reply).length !== 7) return false
          finish()
          return true
        }
        if (reply.kind !== (request.kind === "apply" ? "ack" : "readback") ||
          Object.keys(reply).length !== 8 || !deviceValue(request.field, reply.value) ||
          reply.revision !== deviceRevision(request.field, reply.value) ||
          (request.kind === "apply" ? request.value !== reply.value :
            request.expectedRevision !== null && request.expectedRevision !== reply.revision)) return false
        finish(reply)
        return true
      })
      try {
        check()
        const socket = origin.socket as { send(data: string): unknown }
        if (socket.send(JSON.stringify({ adminDevice: request, actorId: c.me.id })) === 0) finish()
      } catch { finish() }
    })
  }
  const envelope = () => ({ operation, field, challenge: crypto.randomUUID(), expires: Date.now() + 12_000 })
  return {
    field,
    read: (expectedRevision: string | null = null) => exchange({ ...envelope(), kind: "read", expectedRevision }),
    apply: (expectedRevision: string, value: DeviceValue) => exchange({ ...envelope(), kind: "apply", expectedRevision, value }),
  }
}

function bind(c: Context, field: DeviceField, value: DeviceValue) {
  const raw = JSON.stringify({ [field]: value })
  bindVerifiedPreferences(c, pushField(field) ? { subscribed: true, push: { [field]: value } } :
    field === "speed" ? { speed: String(value) } :
    field === "enter" || field === "read" ? { deviceStorage: raw } : { effects: raw })
}

// Keep comparison evidence out of JSON. A copied preview or an unsolicited
// snapshot cannot arm an apply, even with a correctly guessed revision.
const observations = new WeakMap<Context, Map<string, Answer>>()
function writer(id: string, field: DeviceField): Writer {
  return {
    ids: [id],
    async read(c, x) {
      if (x.id !== id) throw unavailable()
      const result = await channel(c, x, () => {}).read()
      bind(c, field, result.value)
      const known = observations.get(c) ?? new Map<string, Answer>()
      known.set(id, result)
      observations.set(c, known)
      return {
        value: result.value, revision: result.revision,
        resource: { ns: "admin_device", id: c.device + "." + field },
        evidence: ["Read from the originating device."],
      }
    },
    async apply(c, x, guard) {
      if (x.id !== id) throw unavailable()
      const before = observations.get(c)?.get(id)
      observations.get(c)?.delete(id)
      if (!before) throw unavailable()
      const connection = channel(c, x, () => {
        const live = guard.recheck()
        if (live.device !== c.device || live.me.id !== c.me.id || live.me.session !== c.me.session ||
          live.project?.id !== c.project?.id || live.audience !== "private") throw unavailable()
      })
      bind(c, field, before.value)
      const intent = deviceIntent(c, x)
      if (!intent || intent.field !== field) throw unavailable()
      const expected = deviceRevision(field, intent.value)
      // A lost receipt never triggers another write. Only a fresh read of
      // the requested value can settle an ambiguous delivery.
      if (before.value !== intent.value) {
        try { await connection.apply(before.revision, intent.value) }
        catch (error) {
          if (!(error instanceof LostReply)) throw unavailable()
        }
      }
      const verified = await connection.read()
      if (verified.revision !== expected) throw unavailable()
      // The journal can track a private receipt revision. This marker is
      // never a substitute for reading the browser on the next operation.
      privateTable("admin_device").set(c.device + "." + field, { operation: verified.operation, at: Date.now() })
    },
    inverse(before) { return { id, value: before.value } },
    verify(before, after, x) {
      return x.id === id && deviceValue(field, x.value) && after.value === x.value &&
        after.revision === deviceRevision(field, x.value) && deviceValue(field, before.value) &&
        before.revision === deviceRevision(field, before.value)
    },
  }
}

export const deviceWriters: readonly Writer[] = entries.flatMap(entry => {
  const field = preferenceField(entry.id)
  return field ? [writer(entry.id, field)] : []
})
