import type { ActId, GroundId, SubjectId } from "./sigil/quest.ts"

export type Tone = "run" | "you" | "wait" | "done" | "bad" | "calm"

export type Move = { id: string; say: string; tip: string; main?: boolean; asksFirst?: boolean; target?: { kind: "quest"; href: string } }

export type Eta = { low: number; high: number; mid?: number; at: number; why?: string }

export type Doing = { key: string; who: string; sigil?: number; wearer?: string; level?: number; kind: "leader" | "builder" | "checker" | "judge" | "ichor"; does: string; since: number; model?: string; server?: string;  here?: string }

export type Line = { key: string; text: string; state: "now" | "next" | "done" | "repair"; ms?: number; proof?: string }

export type Stat = { key: string; name: string; value: string; tip: string; tone?: Tone }

export type QuestGlance = {
  id: string; n: number; title: string
  gets: string
  sigil?: { subject: SubjectId; act: ActId; ground: GroundId }
  tone: Tone
  state: string
  eta?: Eta
  now: Doing[]
  left: Line[]
  done: Line[]
  you?: { text: string; moves: Move[] }
  why?: string
  progress: number
  stats: Stat[]
}

export type GodGlance = {
  id: string; name: string; tone: Tone
  line: string
  you: QuestGlance[]; running: QuestGlance[]; waiting: QuestGlance[]; lately: QuestGlance[]
  stats: Stat[]
}

export type LeaderGlance = {
  id: string; name: string; field: string; sigil: number; tone: Tone
  state: string
  now: string
  quest?: { id: string; n: number; title: string }
  did: Line[]
  stats: Stat[]
}

export type ServerGlance = {
  id: string; tone: Tone
  state: string
  now: string
  rented: boolean
  running: Doing[]
  did: Line[]
  stats: Stat[]
}
