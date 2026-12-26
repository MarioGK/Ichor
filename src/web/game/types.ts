/** What every page of Ichor can say at a glance. Made in one place (glance.ts) from real data, drawn by the parts in kit.tsx. */

import type { ActId, GroundId, SubjectId } from "./sigil/quest.ts"

export type Tone = "run" | "you" | "wait" | "done" | "bad" | "calm"

/** A button. `say` is what it does in one or two words, `tip` one plain sentence about what happens then. */
export type Move = { id: string; say: string; tip: string; main?: boolean; asksFirst?: boolean; target?: { kind: "quest"; href: string } }

/** Minutes until it is live. Missing when nobody can know; never an invented number. `mid` is omitted when only an "at most" (`high`) is reliable. */
export type Eta = { low: number; high: number; mid?: number; at: number; why?: string }

/** Somebody at work right now. */
export type Doing = { key: string; who: string; sigil?: number; wearer?: string; level?: number; kind: "leader" | "builder" | "checker" | "judge" | "ichor"; does: string; since: number; model?: string; server?: string; /** Why it works on that server, with the one it came from. */ here?: string }

/** One line that is still to do, or was done. */
export type Line = { key: string; text: string; state: "now" | "next" | "done" | "repair"; ms?: number; proof?: string }

/** A number for somebody who builds: short name, value, and what it means as a tooltip. */
export type Stat = { key: string; name: string; value: string; tip: string; tone?: Tone }

export type QuestGlance = {
  id: string; n: number; title: string
  /** What the owner gets, one sentence without any word of a programmer. */
  gets: string
  /** The picture that the Leader chose for it. Without one the title decides. */
  sigil?: { subject: SubjectId; act: ActId; ground: GroundId }
  tone: Tone
  /** The state in two or three words: "Being built", "Angel, round 2", "Live". */
  state: string
  eta?: Eta
  now: Doing[]
  /** At most five lines. */
  left: Line[]
  done: Line[]
  /** Set only when work stands still until the owner acts. */
  you?: { text: string; moves: Move[] }
  /** Why it takes longer than usual, or why it waits. One sentence. */
  why?: string
  /** 0 to 1, from finished parts and steps, never from time alone. */
  progress: number
  stats: Stat[]
}

export type GodGlance = {
  id: string; name: string; tone: Tone
  /** One sentence for the whole God: "3 quests are being built, 1 needs you." */
  line: string
  you: QuestGlance[]; running: QuestGlance[]; waiting: QuestGlance[]; lately: QuestGlance[]
  stats: Stat[]
}

export type LeaderGlance = {
  id: string; name: string; field: string; sigil: number; tone: Tone
  /** Short state word: "Planning", "Leading", "Resting", "Archived". */
  state: string
  /** Plain sentence about what this Leader is doing now. */
  now: string
  /** Active quest when this Leader is on one. */
  quest?: { id: string; n: number; title: string }
  /** Quests this Leader finished, latest first. */
  did: Line[]
  /** Level, XP, deliveries, skills and remembered notes. */
  stats: Stat[]
}

export type ServerGlance = {
  id: string; tone: Tone
  /** Short state word: "Busy", "Free", "Full", "Paused", "Away", "Measuring", "Asleep", "Starting", "Leaving". */
  state: string
  /** Plain sentence about what this machine is doing now. */
  now: string
  rented: boolean
  /** Agents currently running on this machine. */
  running: Doing[]
  /** Recent finished work on this machine, latest first. */
  did: Line[]
  /** Agents, processor load, memory, disk and host type. */
  stats: Stat[]
}
