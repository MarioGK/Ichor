import { deviceRevision, quietPair, quietRequest, quietRevision, quietRevisionMatches, type QuietPair, type QuietReply, type QuietRequest } from "../admin-device-protocol.ts"
import { authorized, preferenceOrigin } from "../capabilities/access.ts"
import { bindVerifiedPreferences, deviceIntent, entries } from "../capabilities/personal.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { quietEndpoints, requireAdmin } from "./input.ts"

const pending = new Map<string, (socket: object, reply: QuietReply) => boolean>()
export function quietReply(socket: object, reply: QuietReply) {
  return pending.get(reply.challenge)?.(socket, reply) ?? false
}

export function quietChannel(c: Context, changes: readonly Change[], guard: () => void) {
  const proposed = { from: changes[0]?.value, to: changes[1]?.value }
  requireAdmin(quietEndpoints(changes) && quietPair(proposed))
  const origin = preferenceOrigin(c), operation = crypto.randomUUID()
  function check() {
    guard()
    const live = preferenceOrigin(c)
    requireAdmin(live.socket === origin.socket && live.turn === origin.turn && live.project === origin.project &&
      live.revision === origin.revision && changes.every(x => {
        const entry = entries.find(e => e.id === x.id)
        return entry && authorized(c, entry, undefined, "change") && authorized(c, entry, undefined, "inspect")
      }))
  }
  function exchange(request: QuietRequest) {
    requireAdmin(quietRequest(request))
    return new Promise<{ value: QuietPair; revision: string }>((resolve, reject) => {
      function finish(value?: QuietPair, revision?: string) {
        clearTimeout(timer)
        pending.delete(request.challenge)
        if (value && revision) resolve({ value: { from: value.from, to: value.to }, revision })
        else reject(Error("Check quiet hours on the originating device."))
      }
      const timer = setTimeout(finish, Math.max(0, request.expires - Date.now()))
      pending.set(request.challenge, (socket, reply) => {
        if (socket !== origin.socket || reply.operation !== operation || reply.field !== request.field ||
          reply.expires !== request.expires || reply.expectedRevision !== request.expectedRevision ||
          Date.now() >= request.expires) return false
        try { check() } catch { finish(); return false }
        if (reply.kind === "unavailable" && reply.value === null && Object.keys(reply).length === 7) {
          finish()
          return true
        }
        if (reply.kind !== (request.kind === "apply" ? "ack" : "readback") ||
          Object.keys(reply).length !== 8 || !quietPair(reply.value) || !quietRevisionMatches(reply.revision, reply.value) ||
          (request.kind === "apply" ? reply.value.from !== request.value.from || reply.value.to !== request.value.to :
            request.expectedRevision !== null && request.expectedRevision !== reply.revision)) return false
        finish(reply.value, reply.revision)
        return true
      })
      try {
        check()
        const socket = origin.socket as { send(data: string): unknown }
        if (socket.send(JSON.stringify({ adminDevice: request, actorId: c.me.id })) === 0) finish()
      } catch { finish() }
    })
  }
  const envelope = () => ({ operation, field: "quietHours" as const, challenge: crypto.randomUUID(), expires: Date.now() + 12_000 })
  let baseline: string | undefined
  return {
    get revision() { return baseline },
    async read(expectedRevision: string | null = null) {
      const { value, revision } = await exchange({ ...envelope(), kind: "read", expectedRevision })
      check()
      baseline = revision
      bindVerifiedPreferences(c, { subscribed: true, push: value })
      return (["from", "to"] as const).map(field => ({
        value: value[field], revision: deviceRevision(field, value[field]), evidence: ["Read from the originating device."],
      }))
    },
    async save() {
      const before = baseline
      baseline = undefined
      requireAdmin(before && quietPair(proposed) && changes.every(x => deviceIntent(c, x)))
      const ack = await exchange({ ...envelope(), kind: "apply", expectedRevision: before, value: proposed })
      requireAdmin(ack.revision !== quietRevision(proposed, JSON.parse(before)[3]))
      // A separate challenge on the same operation is mandatory even after a valid acknowledgement.
      return this.read(ack.revision)
    },
  }
}
