import type { Media, Project } from "./types.ts"
import { voiceDeliveryFor } from "./voice-delivery.ts"

export type VoiceMedia = Media & { skipVoiceSTT?: boolean }

/** Uploads can precede route selection. Only delivery knows which model finally receives the file. */
export function deferVoiceSTT(p?: Pick<Project, "voiceDelivery">, model?: string): boolean {
  if (!p) return false
  const direct = (route: string) => voiceDeliveryFor(p, route) === "audio"
  return model ? direct(model) : Object.keys(p.voiceDelivery ?? {}).some(direct)
}
