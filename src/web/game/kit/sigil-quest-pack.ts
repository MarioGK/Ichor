/**
 * Lazy-loaded quest sigil pack (catalogue + quest SVG generator) kept out of first-load kit.tsx.
 */
import { ACT_CATALOGUE, chooseFor, subjectFor, SUBJECT_CATALOGUE } from "../sigil/catalogue.ts"
import {
  ACT_IDS,
  GROUND_IDS,
  questSigil,
  SUBJECT_IDS,
  type ActId,
  type GroundId,
  type QuestState as SigilQuestState,
  type SubjectId,
} from "../sigil/quest.ts"
import type { Tone } from "../types.ts"

export { questSigil }

export type QuestSigilSpec = {
  subject: SubjectId
  act: ActId
  ground: GroundId
  state: SigilQuestState
}

function hashStr(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export function toneToSigilState(tone?: Tone, stateText?: string): SigilQuestState {
  const low = (stateText ?? "").toLowerCase()
  if (tone === "done" || low === "live" || low.includes("delivered")) return "live"
  if (low.includes("angel") || low.includes("judge") || low.includes("trial") || low.includes("round")) return "judge"
  if (tone === "wait" || tone === "calm" || low.includes("plan") || low.includes("wait") || low.includes("queue")) {
    return "planned"
  }
  return "building"
}

// A title appears in chat and on the board. Cache only its artwork, never its live state.
const titleArt = new Map<string, Omit<QuestSigilSpec, "state">>()

/** Picks a fitting deterministic (subject, act, ground, state) for any quest from its title/gets/id. */
export function pickQuestSigil(q: {
  id?: string
  n?: number
  title?: string
  gets?: string
  tone?: Tone
  state?: string
  subject?: SubjectId
  act?: ActId
  ground?: GroundId
  /** What the Leader chose. It wins over what the title says. */
  sigil?: { subject: SubjectId; act: ActId; ground: GroundId }
  sigilState?: SigilQuestState
}): QuestSigilSpec {
  if (q.sigil && SUBJECT_IDS.includes(q.sigil.subject) && ACT_IDS.includes(q.sigil.act) && GROUND_IDS.includes(q.sigil.ground)) {
    return { ...q.sigil, state: q.sigilState ?? toneToSigilState(q.tone, q.state) }
  }
  const state = q.sigilState ?? toneToSigilState(q.tone, q.state)
  const title = !q.subject && !q.act && !q.ground ? q.title : undefined
  const cached = title && titleArt.get(title)
  if (cached) return { ...cached, state }
  // Else only the title counts: every page knows it, so a quest has the same picture everywhere.
  const auto = q.subject && q.act && q.ground ? "none" : chooseFor(q.title ?? "")
  const picked = auto !== "none" ? auto : undefined
  // Nearly every wish names the God, so that word says nothing about it.
  const hay = (q.title ?? "").toLowerCase().replace(/\bgod\b/g, "")
  const seed = hashStr(q.title || q.id || String(q.n ?? 0))

  let subject: SubjectId | undefined = q.subject ?? picked?.subject ?? subjectFor((q.title ?? "").replace(/\bgod\b/gi, ""))
  if (!subject) {
    let bestScore = 0
    for (const id of SUBJECT_IDS) {
      const entry = SUBJECT_CATALOGUE[id]
      let score = 0
      for (const word of entry.near) {
        if (hay.includes(word)) score += word.length
      }
      if (score > bestScore) {
        bestScore = score
        subject = id
      }
    }
    subject ??= SUBJECT_IDS[seed % SUBJECT_IDS.length]!
  }

  let act: ActId | undefined = q.act ?? picked?.act
  if (!act) {
    let bestScore = 0
    for (const id of ACT_IDS) {
      const entry = ACT_CATALOGUE[id]
      let score = 0
      for (const word of entry.near) {
        if (hay.includes(word)) score += word.length
      }
      if (score > bestScore) {
        bestScore = score
        act = id
      }
    }
    act ??= ACT_IDS[(seed >>> 5) % ACT_IDS.length]!
  }

  const ground: GroundId = q.ground ?? picked?.ground ?? GROUND_IDS[(seed >>> 9) % GROUND_IDS.length]!
  if (title) {
    if (titleArt.size >= 256) titleArt.delete(titleArt.keys().next().value!)
    titleArt.set(title, { subject, act, ground })
  }
  return { subject, act, ground, state }
}
