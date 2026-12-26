import { splitModel } from "./model-words.ts"
import type { Project } from "./types.ts"

export const VOICE_DELIVERY_MODES = ["automatic", "transcript", "audio"] as const
export type VoiceDeliveryMode = typeof VOICE_DELIVERY_MODES[number]

/** The provider is part of the route. Thinking levels share one preference. */
export function voiceDeliveryFor(p: Pick<Project, "voiceDelivery">, model: string): VoiceDeliveryMode {
  const mode = p.voiceDelivery?.[splitModel(model).key]
  return mode === "transcript" || mode === "audio" ? mode : "automatic"
}
