import { MAX_FILES } from "./files.ts"
import { flashMediaCompatible } from "./flash-work.ts"
import { isFlash } from "./model-list.ts"
import type { Wait } from "./models.ts"
import { tooLarge } from "./processing-limit.ts"
import { get } from "./store.ts"
import type { Project, Quest, Task } from "./types.ts"
import { voiceDeliveryFor } from "./voice-delivery.ts"

/** A spoken wish can be text work. Every source must already have complete
 * words in this workspace. Never infer a transcript from the task summary. */
export function readyVoiceNotes(p: Project, ids: string[] | undefined, model: string): boolean {
  if (!ids?.length || ids.length > MAX_FILES || voiceDeliveryFor(p, model) === "audio") return false
  return ids.every(id => {
    const m = get("media", id)
    if (!m || m.project !== p.id || m.ownerOnly || !m.voice || m.kind !== "sound" || !m.type.startsWith("audio/") ||
        m.hearing !== undefined || m.hearingParts || tooLarge(m.size)) return false
    return !!(m.words?.trim() || (typeof m.voice === "object" && m.voice.text?.trim()))
  })
}

/** Only the task classifier sees this view. The quest and actual transport
 * retain the attachment IDs so every transcript must reach the worker. */
export function flashScope(p: Project, q: Partial<Quest>, model: string): Partial<Quest> {
  return q.project === p.id && readyVoiceNotes(p, q.media, model)
    ? { title: q.title, goal: q.goal, files: q.files }
    : q
}

/** Check the actual recipient, including an explicit override or a quota stand-in. */
export function flashMediaWait(p: Project, t: Partial<Task>, q: Partial<Quest>, model: string): Wait | undefined {
  if (!isFlash(model) || flashMediaCompatible(t, flashScope(p, q, model))) return
  return { wait: "Flash needs text-only work. Choose a Party model that supports this media or remove the media.", owner: true, cause: "owner" }
}
