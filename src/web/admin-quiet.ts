import { quietPair, quietRevision, quietRevisionMatches, type QuietReply, type QuietRequest } from "../admin-device-protocol.ts"
import { isOwner } from "../rights.ts"
import { liveSnapshot } from "./live.ts"
import { observePush, updatePrefs } from "./notify.tsx"

// Keep the original socket generation check, even if apply uses a new operation.
const observations = new Map<string, { active: () => boolean; endpoint: string; seq: number }>()

export async function handleQuiet(input: QuietRequest, connected: () => boolean, actorId?: string): Promise<QuietReply> {
  const { operation, challenge, field, expires, expectedRevision } = input
  const envelope = { operation, challenge, field, expires, expectedRevision }
  const unavailable: QuietReply = { ...envelope, kind: "unavailable", value: null }
  const { me, hellos } = liveSnapshot()
  if (!me?.id || actorId !== me.id) return unavailable
  const active = () => {
    const s = liveSnapshot()
    return connected() && navigator.onLine !== false && s.state === "open" && s.hellos === hellos &&
      s.me?.id === me.id && s.me.role === me.role && Date.now() < expires
  }
  try {
    for (const [key, observation] of observations) if (!observation.active()) observations.delete(key)
    if (!active()) return unavailable
    const before = expectedRevision && observations.get(expectedRevision)
    if (input.kind === "apply") {
      if (!before) return unavailable
      observations.delete(input.expectedRevision)
    }
    const observed = await observePush(me.id, active)
    if (!observed?.prefs.quiet || !observed.revision || !observed.current()) return unavailable
    const { from, to } = observed.prefs
    const value = { from, to }
    const revision = quietRevision(value, observed.revision)
    if (!quietPair(value) || !quietRevisionMatches(revision) ||
      (expectedRevision !== null && expectedRevision !== revision)) return unavailable
    if (input.kind === "read") {
      observations.set(revision, { active, endpoint: observed.endpoint, seq: observed.seq })
      return { ...envelope, kind: "readback", value, revision }
    }
    if (!before || before.endpoint !== observed.endpoint || before.seq !== observed.seq ||
      !before.active() || !observed.current()) return unavailable
    const saved = await updatePrefs({ from: input.value.from, to: input.value.to }, isOwner(me), {
      field, user: me.id, expires, revision,
    })
    if (!saved.ok || !saved.output || !active()) return unavailable
    const after = await observePush(me.id, active)
    if (!after?.prefs.quiet || !after.current() || after.endpoint !== observed.endpoint || after.seq !== observed.seq + 1 ||
      after.revision !== saved.output || after.revision === observed.revision ||
      after.prefs.from !== input.value.from || after.prefs.to !== input.value.to) return unavailable
    const verified = { from: after.prefs.from, to: after.prefs.to }
    const next = quietRevision(verified, after.revision)
    if (!quietRevisionMatches(next)) return unavailable
    return { ...envelope, kind: "ack", value: verified, revision: next }
  } catch {
    return unavailable
  }
}
