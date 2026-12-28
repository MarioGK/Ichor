import type { PolicyCommand, PolicyReply } from "../policy-protocol.ts"
/** Private live frames never enter the document cache, order queue or reconnect replay. */
import type { Change } from "../capabilities/types.ts"
import type { AdminResult } from "../admin-protocol.ts"

export type AdminCommand = { project: string; requestId: string } & (
  | { kind: "preview"; changes: readonly Change[] }
  | { kind: "confirm" | "cancel"; previewId: string }
  | { kind: "undo"; operationId: string }
  | { kind: "history" }
  | { kind: "policy"; command: PolicyCommand }
)
export type AdminEvent = { actorId?: string } & (
  | { kind: "clear" }
  | { kind: "progress"; project: string; requestId: string; stage: "processing" | "clarification" | "completed"; message?: string }
  | { kind: "policy"; project: string; requestId: string; reply: PolicyReply }
  | { kind: "result"; project: string; requestId: string; result: AdminResult }
  | { kind: "history"; project: string; requestId: string; history: readonly (AdminResult & { at: number })[]; pending: readonly AdminResult[] }
  | { kind: "error"; project: string; requestId: string }
)
const listeners = new Set<(event: AdminEvent) => void>()
let current: WebSocket | undefined
let generation = 0

export function watchAdminFrames(listener: (event: AdminEvent) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function publish(event: AdminEvent) {
  if (event.kind === "clear") generation++
  for (const listener of listeners) try { listener(event) } catch { /* never log private data */ }
}
export function adminConnected(socket: WebSocket) {
  if (current !== socket) {
    current = socket
    publish({ kind: "clear" })
  }
}
export function adminDisconnected(socket: WebSocket) {
  if (current !== socket) return
  current = undefined
  publish({ kind: "clear" })
}
function send(command: unknown) {
  if (current?.readyState !== 1) return false
  try {
    current.send(JSON.stringify({ admin: command }))
    return true
  } catch { return false }
}
export function sendAdminFrame(command: AdminCommand) { return send(command) }

export function receiveAdmin(socket: WebSocket, data: unknown) {
  if (typeof data !== "string" || !data.startsWith('{"admin":') && !data.startsWith('{"adminDevice":')) return false
  if (socket !== current) return true
  try {
    const frame = JSON.parse(data)
    const { admin, adminDevice, actorId } = frame
    if (adminDevice) {
      if (typeof actorId !== "string" || !actorId) return true
      const epoch = generation
      const active = () => current === socket && epoch === generation && socket.readyState === 1
      void import("./admin-device.ts").then(async ({ handleAdminDevice, repeatedKeys }) => {
        if (!active() || (adminDevice.field === "quietHours" &&
          (Object.keys(frame).length !== 2 || repeatedKeys(data, frame)))) return
        const reply = await handleAdminDevice(adminDevice, active, actorId)
        if (active() && reply) send({ kind: "device", reply })
      }).catch(() => {})
    } else publish(admin)
  } catch { publish({ kind: "clear" }) }
  return true
}
