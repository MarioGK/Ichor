import { handleQuiet } from "./admin-quiet.ts"
import { quietRequest, type QuietReply, deviceRequest, deviceRevision, deviceValue, pushField, type DeviceReply, type DeviceRequest } from "../admin-device-protocol.ts"
import { parseSpeed, readDevice, readEffects } from "../device-preferences.ts"
import { isOwner } from "../rights.ts"
import { saveDevice } from "./device.ts"
import { deviceAsksLess, savePrefs } from "./effects/prefs.ts"
import { liveSnapshot } from "./live.ts"
import { existingPush, updatePrefs } from "./notify.tsx"

export { repeatedKeys } from "../admin-device-protocol.ts"

const used = new Map<string, number>()

/** Called only on the private socket. Never forward a storage record, endpoint or error. */
export async function handleAdminDevice(input: unknown, connected = () => true, actorId?: string): Promise<DeviceReply | QuietReply | undefined> {
  for (const [key, until] of used) if (until <= Date.now()) used.delete(key)
  if (quietRequest(input)) {
    if (used.has(input.challenge)) return
    used.set(input.challenge, input.expires)
    return handleQuiet(input, connected, actorId)
  }
  if (!deviceRequest(input)) return
  const { operation, challenge, field, expires, expectedRevision } = input
  const envelope = { operation, challenge, field, expires, expectedRevision }
  const unavailable: DeviceReply = { ...envelope, kind: "unavailable", value: null }
  const { me, hellos } = liveSnapshot()
  if (!me || !me.id || (actorId !== undefined && me.id !== actorId) || (field === "called" && isOwner(me))) return unavailable
  const active = () => {
    const s = liveSnapshot()
    return connected() && (typeof navigator === "undefined" || navigator.onLine !== false) &&
      s.state === "open" && s.hellos === hellos && s.me?.id === me.id && s.me.role === me.role && Date.now() < expires
  }
  if (!active() || used.has(challenge)) return
  used.set(challenge, expires)

  function matches(request: DeviceRequest, current: unknown) {
    return active() && deviceValue(field, current) && (request.expectedRevision === null ||
      request.expectedRevision === deviceRevision(field, current))
  }
  try {
    let value: unknown
    if (pushField(field)) {
      const prefs = await existingPush(me.id, active)
      if (!prefs || ((field === "from" || field === "to") && !prefs.quiet) || !matches(input, prefs[field])) return unavailable
      if (input.kind === "apply" && prefs[field] !== input.value) {
        const saved = await updatePrefs({ [field]: input.value }, isOwner(me), {
          user: me.id, expires, revision: JSON.stringify(prefs),
        })
        if (!saved.ok || !active()) return unavailable
        value = (await existingPush(me.id, active))?.[field]
      } else value = prefs[field]
    } else if (field === "speed") {
      const { setPlaybackSpeed, SPEED_STORAGE_KEY } = await import("./voice-message.tsx")
      const read = () => parseSpeed(localStorage.getItem(SPEED_STORAGE_KEY))
      if (!matches(input, read())) return unavailable
      if (input.kind === "apply" && read() !== input.value) setPlaybackSpeed(parseSpeed(input.value), true)
      value = read()
    } else if (field === "enter" || field === "read") {
      const read = () => readDevice(localStorage.getItem("device"))
      const before = read()
      if (!matches(input, before[field])) return unavailable
      if (input.kind === "apply" && before[field] !== input.value &&
        !saveDevice({ ...before, [field]: input.value }, true)) return unavailable
      value = read()[field]
    } else {
      const read = () => readEffects(localStorage.getItem("effects"))
      const before = read()
      if ((field === "volume" && !before.sound) || (field === "anyway" && !deviceAsksLess()) ||
        !matches(input, before[field])) return unavailable
      if (input.kind === "apply" && before[field] !== input.value &&
        !savePrefs({ ...before, [field]: input.value }, true)) return unavailable
      value = read()[field]
    }
    if (!active() || !deviceValue(field, value) || (input.kind === "apply" && value !== input.value)) return unavailable
    return { ...envelope, kind: input.kind === "apply" ? "ack" : "readback", value, revision: deviceRevision(field, value) }
  } catch {
    return unavailable
  }
}
