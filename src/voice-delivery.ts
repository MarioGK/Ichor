import { splitModel } from "./model-words.ts"
import type { Project } from "./types.ts"

/** Audio is reserved for direct delivery. A thinking level never changes the route. */
export function voiceDeliveryFor(p: Pick<Project, "voiceDelivery">, model: string): "automatic" | "transcript" | "audio" {
  const mode = p.voiceDelivery?.[splitModel(model).key]
  return mode === "transcript" || mode === "audio" ? mode : "automatic"
}
