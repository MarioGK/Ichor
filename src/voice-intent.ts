import type { Media, Project } from "./types.ts"
import { voiceDeliveryFor } from "./voice-delivery.ts"

export type VoiceMedia = Media & { skipVoiceSTT?: boolean }

/** Composer attachments are addressed to the configured God until delivery resolves
 * the actual recipient. Only an unresolved route needs the conservative fallback. */
export function deferVoiceSTT(
  p?: Pick<Project, "voiceDelivery"> & { models?: Pick<Project["models"], "god"> },
  model = p?.models?.god,
): boolean {
  if (!p) return false
  const direct = (route: string) => voiceDeliveryFor(p, route) === "audio"
  const route = model?.trim()
  return route ? direct(route) : Object.keys(p.voiceDelivery ?? {}).some(direct)
}
